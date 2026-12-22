# Sourced by browser harnesses: builds the static dashboard against a local
# stack and serves it. The dashboard reads its settings (NUXT_PUBLIC_*) when it
# is built, not when it starts, so each run builds it for this run's addresses.
#
#   source scripts/platform/dashboard.sh
#   dashboard_start <api-url> <log-dir> [NUXT_PUBLIC_FLAG=value ...]   sets DASHBOARD_ORIGIN
#   dashboard_stop
#
# Needs HTP_STACK and its ports exported (stack.sh web-env is read), `npm ci`
# done in apps/web, and loopback port 8788 free (apps/web's static:serve).
# The build replaces apps/web/.output.
DASHBOARD_ORIGIN="http://127.0.0.1:8788"
dashboard_pid=""
dashboard_start() {
  local api="$1" logs="$2" root; shift 2
  root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
  [[ -d "$root/apps/web/node_modules" ]] || { echo "install first: (cd apps/web && npm ci)" >&2; return 1; }
  if curl -s -o /dev/null "$DASHBOARD_ORIGIN/"; then echo "port 8788 is already in use" >&2; return 1; fi
  # shellcheck disable=SC2046
  ( cd "$root/apps/web" && env $("$root/scripts/platform/stack.sh" web-env) NUXT_PUBLIC_API_BASE_URL="$api" "$@" npm run build:static ) >"$logs/web-build.log" 2>&1 \
    || { tail -20 "$logs/web-build.log" >&2; return 1; }
  # Its own process group, so the preview server's children stop with it.
  ( cd "$root/apps/web" && exec setsid npm run static:serve ) >"$logs/web.log" 2>&1 &
  dashboard_pid=$!
  for _ in $(seq 90); do curl -fsS -o /dev/null "$DASHBOARD_ORIGIN/" 2>/dev/null && return 0; kill -0 "$dashboard_pid" 2>/dev/null || break; sleep 1; done
  tail -20 "$logs/web.log" >&2; return 1
}
dashboard_stop() {
  [[ -n "$dashboard_pid" ]] || return 0
  kill -- "-$dashboard_pid" 2>/dev/null || kill "$dashboard_pid" 2>/dev/null || :
  wait "$dashboard_pid" 2>/dev/null || :
  dashboard_pid=""
}
