#!/usr/bin/env bash
# Local qualification harness for the S14 native receipt/proof + read prototype.
#
# Provisions a throwaway network-disabled PostgreSQL 17 container, loads only
# scripts/s14-native-receipts/schema.sql, and runs the fixture workflows as the
# synthetic principals. No hosted database, credential, network path, existing
# runtime, migration or grant is touched. The container is always removed.
set -euo pipefail
cd "$(dirname "$0")/../.."

here="scripts/s14-native-receipts"
pg="s14-native-$$"
tmp="$(mktemp -d "$PWD/.s14-native.XXXXXXXX")"
holder_pid=""
cleanup() {
  local rc=$?
  trap - EXIT
  if [[ -n "$holder_pid" ]]; then kill "$holder_pid" 2>/dev/null || :; wait "$holder_pid" 2>/dev/null || :; fi
  podman rm -f "$pg" >/dev/null 2>&1 || rc=1
  rm -rf "$tmp" || rc=1
  exit "$rc"
}
trap cleanup EXIT

# Fixed synthetic identifiers. The bearer token is a test-only value; only its
# digest is stored.
WEBSITE_ID="00000000-0000-4000-8000-000000000002"
OWNER_ID="00000000-0000-4000-8000-0000000000aa"
NONOWNER_ID="00000000-0000-4000-8000-0000000000bb"
DELIVERY_ID="00000000-0000-4000-8000-0000000000d1"
TOKEN="worker-token-0000000000000000000000000001"

RAW="$(cat "$here/fixtures/report-complete.json")"
RAW_SHA="$(sha256sum "$here/fixtures/report-complete.json" | cut -d' ' -f1)"
CONFLICT="$(cat "$here/fixtures/report-conflict.json")"
CONFLICT_SHA="$(sha256sum "$here/fixtures/report-conflict.json" | cut -d' ' -f1)"
# Receiver canonical summary-v5 bytes, copied byte-for-byte from the pinned
# w1-s14-semantic-reconstruction fixture. The digest is over the exact bytes.
SUMMARY_FILE="$here/fixtures/saved-summary-v5.json"
SUMMARY="$(cat "$SUMMARY_FILE")"
SUMMARY_SHA="$(sha256sum "$SUMMARY_FILE" | cut -d' ' -f1)"
SUMMARY_PIN="f55ee1b3390b05a33e2001dd7b3f5891e099698d331942b9e56bf0e68c9c5b27"
[[ "$SUMMARY_SHA" == "$SUMMARY_PIN" ]] || { echo "canonical summary pin mismatch: $SUMMARY_SHA" >&2; exit 1; }

PG_IMAGE="public.ecr.aws/supabase/postgres:17.11.0.004"

echo "== starting disposable network-none PG17 ($PG_IMAGE)"
podman run --pull=never -d --name "$pg" --network none \
  -e POSTGRES_PASSWORD=fixture-only "$PG_IMAGE" postgres -D /var/lib/postgresql/data >/dev/null
# The Supabase image starts a temporary init server, stops it, then starts the
# real server. Wait for the transition line before trusting pg_isready.
init_done=false
for _ in $(seq 1 90); do
  if podman logs "$pg" 2>&1 | grep -q 'PostgreSQL init process complete'; then init_done=true; break; fi
  sleep 1
done
[[ "$init_done" == true ]] || { echo "postgres init never completed" >&2; podman logs "$pg" >&2; exit 1; }
ready=false
for _ in $(seq 1 60); do
  if podman exec "$pg" pg_isready -U supabase_admin -d postgres >/dev/null 2>&1; then ready=true; break; fi
  sleep 1
done
[[ "$ready" == true ]] || { echo "postgres did not become ready" >&2; podman logs "$pg" >&2; exit 1; }
# Confirm the final server answers before loading anything into it.
for _ in $(seq 1 30); do
  if podman exec "$pg" psql -U supabase_admin -d postgres -tAc 'select 1' >/dev/null 2>&1; then break; fi
  sleep 1
done

psql_base=(podman exec -i "$pg" psql -U supabase_admin -d postgres -X -q -v ON_ERROR_STOP=1)
psql_vars=(
  -v "website_id=$WEBSITE_ID" -v "owner_id=$OWNER_ID" -v "nonowner_id=$NONOWNER_ID"
  -v "delivery_id=$DELIVERY_ID" -v "token=$TOKEN"
  -v "raw=$RAW" -v "raw_sha=$RAW_SHA" -v "conflict=$CONFLICT" -v "conflict_sha=$CONFLICT_SHA"
  -v "summary=$SUMMARY" -v "summary_sha=$SUMMARY_SHA"
)

echo "== loading prototype schema"
"${psql_base[@]}" "${psql_vars[@]}" < "$here/schema.sql"
"${psql_base[@]}" "${psql_vars[@]}" < "$here/tests_helpers.sql"
"${psql_base[@]}" "${psql_vars[@]}" < "$here/seed.sql"

# --- Two-session session-slot contention (real pinned sessions) --------------
echo "== session slot contention"
"${psql_base[@]}" "${psql_vars[@]}" >"$tmp/holder.log" 2>&1 <<'SQL' &
select htp_s14_private.acquire_worker_slot_preflight(:'token', :'delivery_id');
select pg_sleep(6);
SQL
holder_pid=$!
sleep 2
"${psql_base[@]}" "${psql_vars[@]}" < "$here/tests/07_slot_contention.sql"
wait "$holder_pid" || true
holder_pid=""

# --- Ordered fixture workflows ----------------------------------------------
for f in "$here"/tests/[0-9][0-9]_*.sql; do
  base="$(basename "$f")"
  [[ "$base" == 07_* || "$base" == 09_* ]] && continue
  echo "== $base"
  "${psql_base[@]}" "${psql_vars[@]}" < "$f"
done

# The realistic non-superuser login path is exercised over its own connection.
if [[ -f "$here/tests/09_authenticator_boundary.sql" ]]; then
  echo "== 09_authenticator_boundary.sql (as authenticator)"
  podman exec -i "$pg" psql -U authenticator -d postgres -X -q -v ON_ERROR_STOP=1 \
    "${psql_vars[@]}" < "$here/tests/09_authenticator_boundary.sql"
fi

echo "S14-NATIVE-RECEIPTS: PASS"
