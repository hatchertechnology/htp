#!/usr/bin/env bash
# Cooperative S14 end-to-end native receipt integration fixture.
#
# Pairs the bona fide retained schema-4 report with the canonical summary the
# pinned receiver derives from that same report, then exercises the existing
# native receipt/proof/read prototype against those genuine bytes in a
# throwaway, network-disabled PostgreSQL 17 container.
#
# Nothing here is a production migration, hosted operation, grant, endpoint,
# receiver change or admission activation. The receiver crate is read from the
# adjacent published worktree; the SQL prototype under review is reused by path
# and is not modified. The container and temp state are always removed.
set -euo pipefail
cd "$(dirname "$0")/../.."
root="$PWD"
here="scripts/s14-receipt-e2e"
native="${S14_NATIVE_RECEIPTS_DIR:-$root/scripts/s14-native-receipts}"

# --- Pins (must match the published artifacts) -------------------------------
RECEIVER_COMMIT="4561cfda4aafc6a56d428dbdb8cc1916e8d91ed4"   # HTP PR84
# Native SQL inputs are pinned by content digest, not by a self-referential
# commit hash. The checks below fail closed on a substituted or edited prototype.
NATIVE_SCHEMA_SHA="ef73e5352eb7e66f3f4fd8ebbe5c0005bbeaa3ac113a80c28517a5342a7e00ea"
NATIVE_SEED_SHA="6f5dc98710bc33f63974641fe08cdd5769372ed13e4fa52bc5cf0d2c129321f4"
NATIVE_HELPERS_SHA="07a5ce4fb1ed823893d6087f1626c254f44ab71b226382be4297a328630c0fa2"
RECEIVER_WORKTREE="${S14_RECEIVER_WORKTREE:-$root/../w1-s14-receiver-foundation}"
GENUINE_SOURCE_REL="crates/s14-receiver/tests/fixtures/v4-candidate-complete.json"
GENUINE_SOURCE_SHA="2c59c8eff03997d98f7ad1c49d513a030faf6bd37fa3edbee52e76d8606e25a1"
GENUINE_SOURCE_BYTES="45958"
SUMMARY_SHA="f55ee1b3390b05a33e2001dd7b3f5891e099698d331942b9e56bf0e68c9c5b27"
SUMMARY_BYTES="7711"
RECEIVER_TARGET="${S14_RECEIVER_TARGET:-/var/tmp/s14-receipt-e2e-target}"

# --- Genuine retained-report identity (from the fixture's request object) -----
# The report's request_id is the delivery UUID the commit path binds against.
DELIVERY_ID="00000000-0000-4000-8000-000000000001"
WEBSITE_ID="00000000-0000-4000-8000-000000000002"
OWNER_ID="00000000-0000-4000-8000-0000000000aa"
NONOWNER_ID="00000000-0000-4000-8000-0000000000bb"
TOKEN="worker-token-0000000000000000000000000001"

PG_IMAGE="public.ecr.aws/supabase/postgres:17.11.0.004"

pg="s14-receipt-e2e-$$"
tmp="$(mktemp -d "$PWD/.s14-receipt-e2e.XXXXXXXX")"
cleanup() {
  local rc=$?
  trap - EXIT
  podman rm -f "$pg" >/dev/null 2>&1 || rc=1
  rm -rf "$tmp" || rc=1
  exit "$rc"
}
trap cleanup EXIT

# --- 0. Verify the pinned receiver worktree and derive the canonical summary --
[[ -d "$RECEIVER_WORKTREE/.git" || -f "$RECEIVER_WORKTREE/.git" ]] \
  || { echo "receiver worktree not found: $RECEIVER_WORKTREE" >&2; exit 1; }
receiver_head="$(git -C "$RECEIVER_WORKTREE" rev-parse HEAD)"
[[ "$receiver_head" == "$RECEIVER_COMMIT" ]] \
  || { echo "receiver worktree not at $RECEIVER_COMMIT (got $receiver_head)" >&2; exit 1; }
source_path="$RECEIVER_WORKTREE/$GENUINE_SOURCE_REL"
[[ -f "$source_path" ]] || { echo "genuine source fixture missing: $source_path" >&2; exit 1; }

echo "== deriving canonical summary from the genuine retained report (receiver $RECEIVER_COMMIT)"
(
  cd "$RECEIVER_WORKTREE"
  TMPDIR=/var/tmp CARGO_TARGET_DIR="$RECEIVER_TARGET" \
    cargo run --offline --locked -p htp-s14-receiver --example saved_summary -j1 -- \
      "$GENUINE_SOURCE_REL"
) >"$tmp/summary-v5.json" 2>"$tmp/saved_summary.err"
cat "$tmp/saved_summary.err"

raw_sha="$(sha256sum "$source_path" | cut -d' ' -f1)"
raw_bytes="$(wc -c < "$source_path" | tr -d ' ')"
summary_sha="$(sha256sum "$tmp/summary-v5.json" | cut -d' ' -f1)"
summary_bytes="$(wc -c < "$tmp/summary-v5.json" | tr -d ' ')"
[[ "$raw_sha" == "$GENUINE_SOURCE_SHA" ]] \
  || { echo "genuine source digest mismatch: $raw_sha" >&2; exit 1; }
[[ "$raw_bytes" == "$GENUINE_SOURCE_BYTES" ]] \
  || { echo "genuine source length mismatch: $raw_bytes" >&2; exit 1; }
[[ "$summary_sha" == "$SUMMARY_SHA" ]] \
  || { echo "derived summary digest mismatch: $summary_sha" >&2; exit 1; }
[[ "$summary_bytes" == "$SUMMARY_BYTES" ]] \
  || { echo "derived summary length mismatch: $summary_bytes" >&2; exit 1; }
grep -q "sha256=sha256:$SUMMARY_SHA bytes=$SUMMARY_BYTES source_sha256=sha256:$GENUINE_SOURCE_SHA source_bytes=$GENUINE_SOURCE_BYTES" \
  "$tmp/saved_summary.err" \
  || { echo "receiver did not report the pinned source/summary pairing" >&2; exit 1; }

# Cross-check the receiver's own byte-pinned manifest for the same case.
manifest="$RECEIVER_WORKTREE/crates/s14-receiver/tests/fixtures/s14-saved-summary-v1/manifest.json"
if command -v jq >/dev/null 2>&1 && [[ -f "$manifest" ]]; then
  jq -e --arg s "$GENUINE_SOURCE_SHA" --arg ss "$SUMMARY_SHA" \
    '.entries[] | select(.case=="v4-candidate-complete")
       | select(.source_sha256==$s and .summary_sha256==$ss)' "$manifest" >/dev/null \
    || { echo "receiver manifest does not pin the genuine pairing" >&2; exit 1; }
fi

RAW="$(cat "$source_path")"
SUMMARY="$(cat "$tmp/summary-v5.json")"

# --- 1. Disposable network-none PG17 ----------------------------------------
echo "== starting disposable network-none PG17 ($PG_IMAGE)"
podman run --pull=never -d --name "$pg" --network none \
  -e POSTGRES_PASSWORD=fixture-only "$PG_IMAGE" postgres -D /var/lib/postgresql/data >/dev/null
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
for _ in $(seq 1 30); do
  if podman exec "$pg" psql -U supabase_admin -d postgres -tAc 'select 1' >/dev/null 2>&1; then break; fi
  sleep 1
done

# --- 2. Reuse the prototype schema/seed/helpers, then run the genuine pairing --
[[ -f "$native/schema.sql" && -f "$native/seed.sql" && -f "$native/tests_helpers.sql" ]] \
  || { echo "native receipts prototype not found at $native" >&2; exit 1; }
check_native_input() {
  local file="$1" expected="$2" actual
  actual="$(sha256sum "$native/$file" | cut -d' ' -f1)"
  [[ "$actual" == "$expected" ]] \
    || { echo "native input digest mismatch: $file expected=$expected actual=$actual" >&2; exit 1; }
}
check_native_input schema.sql "$NATIVE_SCHEMA_SHA"
check_native_input seed.sql "$NATIVE_SEED_SHA"
check_native_input tests_helpers.sql "$NATIVE_HELPERS_SHA"

psql_base=(podman exec -i "$pg" psql -U supabase_admin -d postgres -X -q -v ON_ERROR_STOP=1)
psql_vars=(
  -v "website_id=$WEBSITE_ID" -v "owner_id=$OWNER_ID" -v "nonowner_id=$NONOWNER_ID"
  -v "delivery_id=$DELIVERY_ID" -v "token=$TOKEN"
  -v "raw=$RAW" -v "raw_sha=$raw_sha"
  -v "summary=$SUMMARY" -v "summary_sha=$summary_sha"
)

echo "== loading prototype schema (reused, unmodified)"
"${psql_base[@]}" "${psql_vars[@]}" < "$native/schema.sql"
"${psql_base[@]}" "${psql_vars[@]}" < "$native/tests_helpers.sql"
"${psql_base[@]}" "${psql_vars[@]}" < "$native/seed.sql"

echo "== genuine end-to-end receipt/proof/read pairing"
"${psql_base[@]}" "${psql_vars[@]}" < "$here/e2e.sql"

echo "S14-RECEIPT-E2E: PASS"
