#!/usr/bin/env bash
# Local HTP data platform on stock images: PostgreSQL 17, PostgREST and a small
# gateway. No Supabase service or image is involved.
#
#   scripts/platform/stack.sh up      start, apply baseline + migrations, load keys
#   scripts/platform/stack.sh check       run the platform checks against a running stack
#   scripts/platform/stack.sh check-api   start the API (target/debug/htp-api) and run its sign-in checks
#   scripts/platform/stack.sh test        up, check, check-api when the API is built, down
#   scripts/platform/stack.sh down    remove the containers and generated keys
#
# Environment: HTP_STACK (pod name, default htp-platform), HTP_STACK_PG_PORT
# (default 54320), HTP_STACK_PORT (gateway, default 54321).
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
pod="${HTP_STACK:-htp-platform}"
pg_port="${HTP_STACK_PG_PORT:-54320}"
gw_port="${HTP_STACK_PORT:-54321}"
state="$root/.local/platform/$pod"
# Pinned by digest. PostgREST's pre-request role switch is not documented
# behaviour, so an upgrade must pass `check` before the digest changes.
pg_image="docker.io/library/postgres@sha256:1b1eb5b6a5814539681da4115da7c68dba070af277f94e0a771b05d3b2ff4b3a"
rest_image="docker.io/postgrest/postgrest@sha256:ffef8afee67c1496cf617f21720073295ea5cf8809e8b9b9c1adbb58853f68fe" # v16.8
gw_image="docker.io/library/caddy:2.10"
fn_image="docker.io/denoland/deno:2.9.7"
# name:port, matching scripts/platform/Caddyfile
functions="google-sync:9001 bing-sync:9002 form-notifications:9003 form-verify:9004 form-confirm-recipient:9005"
audience="htp-fixture-audience"

down() {
  podman pod rm -f "$pod" >/dev/null 2>&1 || true
  rm -rf "$state"
}

up() {
  down
  mkdir -p "$state"; chmod 700 "$state"
  # Two signers: HTP's own service key, and a stand-in identity provider.
  node "$root/scripts/platform/keys.mjs" "$state" "$audience"
  podman pod create --name "$pod" -p "127.0.0.1:$pg_port:5432" -p "127.0.0.1:$gw_port:8000" >/dev/null
  podman run -d --pod "$pod" --name "$pod-db" -e POSTGRES_PASSWORD=local-only "$pg_image" >/dev/null
  for _ in $(seq 60); do
    podman exec "$pod-db" pg_isready -q -h 127.0.0.1 -U postgres 2>/dev/null && break; sleep 1
  done
  sleep 1
  PSQL="podman exec -i $pod-db psql -U postgres" "$root/scripts/platform/migrate.sh"
  podman exec -i "$pod-db" psql -U postgres -X -q -v ON_ERROR_STOP=1 -v jwks="$(cat "$state/jwks.json")" <<'SQL'
alter role authenticator password 'local-only';
-- HTP's own key is installed by an administrator. The provider's keys are
-- copied in by the scheduler container, as in a deployment.
insert into platform.signing_keys (kid, jwk)
  select k->>'kid', k from jsonb_array_elements(:'jwks'::jsonb->'keys') k where k->>'kid' = 'local-htp'
  on conflict (kid) do update set jwk = excluded.jwk;
SQL
  podman run -d --pod "$pod" --name "$pod-rest" \
    -e PGRST_DB_URI="postgres://authenticator:local-only@127.0.0.1:5432/postgres" \
    -e PGRST_DB_SCHEMAS=public -e PGRST_DB_ANON_ROLE=anon \
    -e PGRST_DB_PRE_CONFIG=platform.pre_config -e PGRST_DB_PRE_REQUEST=auth.pre_request \
    -e PGRST_JWT_ROLE_CLAIM_KEY='$.htp_role' -e PGRST_JWT_AUD="$audience" \
    -e PGRST_DB_POOL=5 "$rest_image" >/dev/null
  # Each function is the same Deno code Supabase's edge runtime ran, started as
  # a plain process. It reaches the database only through the gateway.
  for entry in $functions; do
    podman run -d --pod "$pod" --name "$pod-fn-${entry%%:*}" \
      -v "$root/supabase/functions:/functions:ro,Z" -w /functions \
      -e DENO_SERVE_ADDRESS="tcp:127.0.0.1:${entry##*:}" \
      -e SUPABASE_URL="http://127.0.0.1:8000" -e SUPABASE_ANON_KEY=unused \
      -e SUPABASE_SERVICE_ROLE_KEY="$(cat "$state/service-token.txt")" \
      -e GOOGLE_SYNC_SECRET=local-google-sync -e BING_SYNC_SECRET=local-bing-sync \
      -e FORMS_NOTIFICATION_SECRET=local-forms-notify \
      -e BING_GRANT_KEY="$(head -c 32 /dev/zero | base64)" -e BING_CLIENT_ID=local -e BING_CLIENT_SECRET=local \
      "$fn_image" run --no-check --allow-net --allow-env "${entry%%:*}/index.ts" >/dev/null
  done
  podman run -d --pod "$pod" --name "$pod-gw" \
    -v "$root/scripts/platform/Caddyfile:/etc/caddy/Caddyfile:ro,Z" \
    -v "$state/idp-jwks.json:/srv/fixture/jwks.json:ro,Z" "$gw_image" >/dev/null
  # The scheduler copies the stand-in provider's keys to the data API. The
  # function schedule is left off here; the checks call the functions directly.
  podman run -d --pod "$pod" --name "$pod-scheduler" \
    -v "$root/supabase/functions:/functions:ro,Z" -w /functions \
    -e SUPABASE_URL="http://127.0.0.1:8000" -e SUPABASE_SERVICE_ROLE_KEY="$(cat "$state/service-token.txt")" \
    -e HTP_IDENTITY_JWKS_URL="http://127.0.0.1:8000/fixture-idp/keys" \
    "$fn_image" run --no-check --allow-net --allow-env _platform/scheduler.ts >/dev/null
  for _ in $(seq 60); do
    if podman exec "$pod-db" psql -U postgres -At -c "select kid from platform.identity_keys" 2>/dev/null | grep -q local-idp \
      && curl -fsS "http://127.0.0.1:$gw_port/rest/v1/" >/dev/null 2>&1; then
      sleep 1; echo "stack up: http://127.0.0.1:$gw_port"; return 0
    fi
    sleep 1
  done
  podman logs "$pod-scheduler" >&2 || true
  podman logs "$pod-rest" >&2 || true
  echo "stack did not become ready" >&2; return 1
}

check() {
  HTP_STACK_STATE="$state" HTP_STACK_URL="http://127.0.0.1:$gw_port" \
    HTP_STACK_PSQL="podman exec -i $pod-db psql -U postgres" \
    node --test "$root/scripts/platform/check.test.mjs"
}

# Starts the API from this checkout against the stack and runs the sign-in checks.
check_api() {
  local api_port="${HTP_STACK_API_PORT:-54322}" bin="$root/target/debug/htp-api"
  [[ -x "$bin" ]] || { echo "build first: cargo build -p htp-api" >&2; return 1; }
  env BIND_ADDR="127.0.0.1:$api_port" \
    HTP_IDENTITY_ISSUER="https://idp.fixture.test" \
    HTP_IDENTITY_JWKS_URL="http://127.0.0.1:$gw_port/fixture-idp/keys" \
    HTP_IDENTITY_ROLE_CLAIM="urn:fixture:project:roles" HTP_IDENTITY_ROLE=user \
    HTP_IDENTITY_AUDIENCE="$audience" HTP_DATA_URL="http://127.0.0.1:$gw_port" \
    HTP_SERVICE_TOKEN="$(cat "$state/service-token.txt")" \
    SUPABASE_URL="http://127.0.0.1:$gw_port" SUPABASE_PUBLISHABLE_KEY=unused \
    MCP_RESOURCE_URL="http://127.0.0.1:$api_port/mcp/secured" \
    "$bin" >"$state/api.log" 2>&1 &
  local api_pid=$! rc=0
  for _ in $(seq 30); do curl -fsS "http://127.0.0.1:$api_port/" >/dev/null 2>&1 && break; sleep 0.5; done
  podman exec -i "$pod-db" psql -U postgres -X -q -v ON_ERROR_STOP=1 <<'SQL'
insert into auth.identity_requirements (issuer, role_claim, role)
  values ('https://idp.fixture.test', 'urn:fixture:project:roles', 'user')
  on conflict (issuer) do update set role_claim = excluded.role_claim, role = excluded.role;
SQL
  HTP_STACK_STATE="$state" HTP_STACK_URL="http://127.0.0.1:$gw_port" HTP_STACK_API="http://127.0.0.1:$api_port" \
    HTP_STACK_PSQL="podman exec -i $pod-db psql -U postgres" \
    node --test "$root/scripts/platform/api.test.mjs" || rc=$?
  kill "$api_pid" 2>/dev/null || true; wait "$api_pid" 2>/dev/null || true
  [[ $rc -eq 0 ]] || tail -20 "$state/api.log" >&2
  return "$rc"
}

case "${1:-}" in
  up) up ;;
  down) down ;;
  check) check ;;
  check-api) check_api ;;
  test) up; rc=0; check || rc=$?; if [[ $rc -eq 0 && -x "$root/target/debug/htp-api" ]]; then check_api || rc=$?; fi; down; exit "$rc" ;;
  *) sed -n '2,12p' "$0" >&2; exit 2 ;;
esac
