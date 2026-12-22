#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
mode="${1:-read}"
case "$mode" in
  read) csv_file=apps/web/tests/fixtures/s15-controlled.csv; report_file=apps/web/tests/fixtures/s15-engine-report.json; seed=scripts/comparison-native/seed.sql; flag='NUXT_PUBLIC_ROLLOUT_COMPARISONS_READ_ONLY=true'; apiflag='HTP_ROLLOUT_COMPARISONS_READ_ONLY=true'; check=scripts/comparison-native/check.mjs ;;
  full) csv_file=apps/web/tests/fixtures/comparison-s4/controlled.csv; report_file=apps/web/tests/fixtures/comparison-s4/unicode.json; seed=scripts/comparison-native/seed-full.sql; flag='NUXT_PUBLIC_ROLLOUT_COMPARISONS=true'; apiflag='HTP_ROLLOUT_COMPARISONS=true'; check=scripts/comparison-native/check-full.mjs ;;
  *) echo "usage: $0 [read|full]" >&2; exit 2 ;;
esac
source scripts/platform/dashboard.sh
tmp=$(mktemp -d "$PWD/.comparison-native.XXXXXXXX"); export TMPDIR="$tmp"
export HTP_STACK="comparison-native-$$"
cleanup() { local rc=$?; trap - EXIT; dashboard_stop; [[ -z "${apipid:-}" ]] || { kill "$apipid" 2>/dev/null || :; wait "$apipid" 2>/dev/null || :; }; scripts/platform/stack.sh down || rc=1; rm -rf "$tmp" || rc=1; exit "$rc"; }
trap cleanup EXIT
[[ -x target/debug/htp-api ]] || { echo "build first: cargo build -p htp-api" >&2; exit 1; }
# Stock PostgreSQL 17, PostgREST and the gateway, with the platform baseline and the whole migration ledger in order.
export HTP_STACK_PG_PORT=$(scripts/platform/stack.sh free-port) HTP_STACK_PORT=$(scripts/platform/stack.sh free-port) API_PORT=$(scripts/platform/stack.sh free-port)
scripts/platform/stack.sh up
eval "$(scripts/platform/stack.sh env)"; export STACK_STATE FIXTURE_REST="$STACK_URL"
# Owner and nonowner accounts, known to the stack's stand-in identity provider.
scripts/platform/stack.sh person 00000000-0000-0000-0000-000000000001 404960000000000001 >/dev/null
scripts/platform/stack.sh person 00000000-0000-0000-0000-000000000002 404960000000000002 >/dev/null
podman exec -i "$STACK_DB" psql -U postgres -X -v ON_ERROR_STOP=1 -q -v csv="$(base64 -w0 "$csv_file")" -v report="$(cat "$report_file")" < "$seed"
# The API (comparison routes on) and the static dashboard built for this run's addresses.
env $(scripts/platform/stack.sh api-env) "$apiflag" HTP_DASHBOARD_CORS_ORIGIN="$DASHBOARD_ORIGIN" BIND_ADDR="127.0.0.1:$API_PORT" target/debug/htp-api >"$tmp/api.log" 2>&1 & apipid=$!
dashboard_start "http://127.0.0.1:$API_PORT" "$tmp" "$flag"
export WEB_ORIGIN="$DASHBOARD_ORIGIN"
ready=false; for i in {1..30}; do if curl -fsS "http://127.0.0.1:$API_PORT/" >/dev/null 2>&1; then ready=true; break; fi; sleep 1; done; [[ "$ready" == true ]] || { cat "$tmp/api.log" >&2; exit 1; }
node "$check" || { cat "$tmp/"{api,web}.log >&2; exit 1; }
