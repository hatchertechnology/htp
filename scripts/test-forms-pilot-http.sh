#!/usr/bin/env bash
# Synthetic, disposable loopback-only PG17/PostgREST/API/browser integration.
# Stock PostgreSQL and PostgREST (the images pinned in scripts/platform/stack.sh) with the platform
# baseline; PostgREST is configured as the platform stack configures it and trusts a throwaway RS256 key.
set -euo pipefail
cd "$(dirname "$0")/.."
pg="forms-pilot-fixture-pg-$$-${RANDOM}"
rest="forms-pilot-fixture-rest-$$-${RANDOM}"
pg_created=false
rest_created=false
tmpdir=$(mktemp -d "${TMPDIR:-/tmp}/forms-pilot-ci.XXXXXXXX")
cleanup() {
  local result=$? name
  trap - EXIT
  if ! docker info >/dev/null 2>&1; then echo 'cannot verify fixture container cleanup' >&2; result=1; fi
  for name in "$rest" "$pg"; do
    if docker inspect "$name" >/dev/null 2>&1; then
      if [[ "$name" == "$pg" && "$pg_created" != true ]] || [[ "$name" == "$rest" && "$rest_created" != true ]]; then
        echo "cannot verify ownership of container: $name" >&2; result=1; continue
      fi
      if ! docker rm -f "$name" >/dev/null; then echo "fixture cleanup failed: $name" >&2; result=1; fi
      if docker inspect "$name" >/dev/null 2>&1; then echo "fixture remains: $name" >&2; result=1; fi
    fi
  done
  if ! rm -rf -- "$tmpdir"; then echo 'fixture temporary directory cleanup failed' >&2; result=1; fi
  if (( result == 0 )); then echo 'PASS: fixture containers and temporary files removed'; fi
  exit "$result"
}
trap cleanup EXIT
pg_image=$(scripts/platform/stack.sh image pg); rest_image=$(scripts/platform/stack.sh image rest)
mkdir "$tmpdir/keys"; node scripts/platform/keys.mjs "$tmpdir/keys" forms-pilot-fixture

docker run -d --name "$pg" -e POSTGRES_PASSWORD=fixture-only -p 127.0.0.1::3000 "$pg_image" >/dev/null
pg_created=true
ready=false
for attempt in {1..60}; do
  docker logs "$pg" > "$tmpdir/postgres.log" 2>&1
  if grep -Fq 'PostgreSQL init process complete' "$tmpdir/postgres.log" && docker exec "$pg" pg_isready -U postgres >/dev/null 2>&1; then ready=true; break; fi
  if [[ "$(docker inspect -f '{{.State.Running}}' "$pg")" != true ]]; then docker logs "$pg" >&2; exit 1; fi
  sleep 1
done
if [[ "$ready" != true ]]; then echo 'fixture PostgreSQL did not start' >&2; exit 1; fi

sleep 1
docker exec -i "$pg" psql -U postgres -d postgres -X -v ON_ERROR_STOP=1 -q < supabase/platform/baseline.sql
docker exec -i "$pg" psql -U postgres -d postgres -X -v ON_ERROR_STOP=1 -q -v jwks="$(cat "$tmpdir/keys/jwks.json")" <<'SQL'
alter role authenticator password 'fixture-only';
insert into platform.signing_keys (kid, jwk)
  select k->>'kid', k from jsonb_array_elements(:'jwks'::jsonb->'keys') k where k->>'kid' = 'local-htp';
-- The seed names its two synthetic owners by id only.
alter table auth.users alter issuer set default 'htp-fixture', alter subject set default gen_random_uuid()::text;
SQL
for file in \
  20261028142440_create_websites.sql \
  20261122000000_website_forms.sql \
  20261122000100_forms_acceptance.sql \
  20261122000200_forms_host_verification.sql \
  20261122000300_forms_management.sql \
  20261122000400_forms_notifications.sql \
  20261122000500_forms_response_deletion.sql \
  20261122000600_forms_rename_safety.sql \
  20261122000700_forms_ingress_gate.sql \
  20261122000800_forms_uncertain_retry.sql \
  20261122000900_forms_client_admission.sql \
  20261128000000_forms_host_challenge_quota.sql \
  20261201000000_forms_pilot_scope.sql; do
  docker exec -i "$pg" psql -U postgres -v ON_ERROR_STOP=1 -q < "supabase/migrations/$file"
done
approvals=$(docker exec "$pg" psql -U postgres -At -v ON_ERROR_STOP=1 -c 'select count(*) from public.forms_pilot_approved_sites')
[[ "$approvals" == 0 ]] || { echo 'pilot migration did not start with an empty approval table' >&2; exit 1; }
# Seed is local-only; remove its synthetic approval to verify default denial.
{ printf "select set_config('forms.pilot_fixture','disposable',false);\n"; cat supabase/tests/fixtures/forms-pilot-scope/seed.sql; } | docker exec -i "$pg" psql -U postgres -d postgres -v ON_ERROR_STOP=1 -q
docker exec "$pg" psql -U postgres -v ON_ERROR_STOP=1 -q -c "delete from public.forms_pilot_approved_sites where website_id='00000000-0000-0000-0000-000000000003'"
docker run -d --name "$rest" --network "container:$pg" \
  -e PGRST_DB_URI=postgres://authenticator:fixture-only@127.0.0.1:5432/postgres \
  -e PGRST_DB_SCHEMAS=public -e PGRST_DB_ANON_ROLE=anon \
  -e PGRST_DB_PRE_CONFIG=platform.pre_config -e PGRST_DB_PRE_REQUEST=auth.pre_request \
  -e PGRST_JWT_ROLE_CLAIM_KEY='$.htp_role' -e PGRST_JWT_AUD=forms-pilot-fixture \
  "$rest_image" >/dev/null
rest_created=true
port=$(docker port "$pg" 3000/tcp | sed -n 's/^127\.0\.0\.1:\([0-9][0-9]*\)$/\1/p')
if [[ ! "$port" =~ ^[0-9]+$ ]] || (( port < 1024 )); then echo 'expected loopback PostgREST port' >&2; exit 1; fi
export PILOT_FIXTURE=disposable PILOT_FIXTURE_URL="http://127.0.0.1:$port/" PILOT_FIXTURE_STATE="$tmpdir/keys"
ready=false
for attempt in {1..30}; do
  if curl -fsS "$PILOT_FIXTURE_URL" >/dev/null; then ready=true; break; fi
  if [[ "$(docker inspect -f '{{.State.Running}}' "$rest")" != true ]]; then docker logs "$rest" >&2; exit 1; fi
  sleep 1
done
if [[ "$ready" != true ]]; then echo 'fixture PostgREST did not start' >&2; exit 1; fi
PILOT_FIXTURE_PHASE=held8 node supabase/tests/fixtures/forms-pilot-scope/postgrest-check.mjs
PILOT_FIXTURE_PHASE=service_acl node supabase/tests/fixtures/forms-pilot-scope/postgrest-check.mjs
export FORMS_TEST_DB="http://127.0.0.1:$port"
FORMS_TEST_SERVICE_JWT=$(node scripts/platform/token.mjs "$tmpdir/keys" service)
export FORMS_TEST_SERVICE_JWT
run_browser() {
  local mode=$1
  FORMS_PILOT_BROWSER_MODE="$mode" cargo test --locked -p htp-api --lib form_ingress::tests::disposable_pilot_postgrest_browser_cors -- --ignored --exact --nocapture | tee "$tmpdir/$mode.log"
  grep -Fq '1 passed; 0 failed' "$tmpdir/$mode.log" || { echo 'pilot browser test did not execute' >&2; return 1; }
  grep -Fq "PASS: pilot-scoped API browser $mode" "$tmpdir/$mode.log" || { echo 'pilot browser evidence missing' >&2; return 1; }
}
run_browser denied
docker exec "$pg" psql -U postgres -v ON_ERROR_STOP=1 -q -c "insert into public.forms_pilot_approved_sites values ('00000000-0000-0000-0000-000000000003','00000000-0000-0000-0000-000000000001')"
run_browser approved
docker exec "$pg" psql -U postgres -v ON_ERROR_STOP=1 -q -c "delete from public.forms_pilot_approved_sites where website_id='00000000-0000-0000-0000-000000000003'"
run_browser denied
# Verify the accepted row persists and the revoked same-ID request never wrote twice.
rows=$(docker exec "$pg" psql -U postgres -At -v ON_ERROR_STOP=1 -c "select count(*) from public.website_form_responses where submission_id='00000000-0000-0000-0000-000000000022'")
[[ "$rows" == 1 ]] || { echo 'unexpected persisted response count' >&2; exit 1; }
echo 'PASS: disposable PG17/PostgREST/API/browser pilot gate'
