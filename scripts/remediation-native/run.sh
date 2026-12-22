#!/usr/bin/env bash
# Disposable local stack (stock PostgreSQL 17, PostgREST, gateway: scripts/platform/stack.sh), the API
# signing people in through the stack's stand-in identity provider, and the static dashboard built for it.
set -euo pipefail
cd "$(dirname "$0")/../.."
source scripts/platform/dashboard.sh
tmp=$(mktemp -d "$PWD/.remediation-native.XXXXXXXX"); export FIXTURE_DIR="$tmp" TMPDIR="$tmp"
export HTP_STACK="remediation-native-$$"
cleanup() {
  local rc=$?
  trap - EXIT
  dashboard_stop
  for pid in ${apipid:-}; do
    kill "$pid" 2>/dev/null || :
    wait "$pid" 2>/dev/null || :
  done
  scripts/platform/stack.sh down || rc=1
  rm -rf "$tmp"
  exit "$rc"
}
trap cleanup EXIT
[[ -x target/debug/htp-api ]] || { echo "build first: cargo build -p htp-api" >&2; exit 1; }
export HTP_STACK_PG_PORT=$(scripts/platform/stack.sh free-port) HTP_STACK_PORT=$(scripts/platform/stack.sh free-port) API_PORT=$(scripts/platform/stack.sh free-port)
# The platform baseline and every migration, in order.
scripts/platform/stack.sh up
eval "$(scripts/platform/stack.sh env)"; export STACK_STATE
psqlc() { podman exec -i "$STACK_DB" psql -U postgres -d postgres -X -v ON_ERROR_STOP=1 -q "$@"; }
# Owner and nonowner accounts; the tokens are the stand-in provider's, as the API and dashboard receive them.
scripts/platform/stack.sh person 00000000-0000-0000-0000-000000000001 404960000000000001 >"$tmp/owner.token"
scripts/platform/stack.sh person 00000000-0000-0000-0000-000000000002 404960000000000002 >"$tmp/other.token"
psqlc < scripts/remediation-native/seed.sql
env $(scripts/platform/stack.sh api-env) HTP_ROLLOUT_REMEDIATION=true HTP_DASHBOARD_CORS_ORIGIN="$DASHBOARD_ORIGIN" BIND_ADDR="127.0.0.1:$API_PORT" target/debug/htp-api >"$tmp/api.log" 2>&1 & apipid=$!
dashboard_start "http://127.0.0.1:$API_PORT" "$tmp" NUXT_PUBLIC_ROLLOUT_REMEDIATION=true
export WEB_ORIGIN="$DASHBOARD_ORIGIN"
ready=false; for i in {1..30}; do if curl -fsS "http://127.0.0.1:$API_PORT/" >/dev/null 2>&1; then ready=true; break; fi; sleep 1; done; $ready || { cat "$tmp/api.log" >&2; exit 1; }
node scripts/remediation-native/check.mjs || { cat "$tmp/"{api,web}.log >&2; exit 1; }
