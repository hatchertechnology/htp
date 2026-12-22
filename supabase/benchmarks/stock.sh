# Sourced by the benchmarks: stock PostgreSQL and PostgREST images (the ones
# scripts/platform/stack.sh pins), configured as that stack configures them.
# No Supabase image or service is involved.
STOCK_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
STOCK_PG_IMAGE="$("$STOCK_ROOT/scripts/platform/stack.sh" image pg)"
STOCK_REST_IMAGE="$("$STOCK_ROOT/scripts/platform/stack.sh" image rest)"
STOCK_AUDIENCE="htp-fixture-audience"

# stock_keys <state-dir> <psql command...>
# Writes the local signing keys and installs HTP's own public key, which is the
# only key PostgREST then trusts (it reads the set through platform.pre_config).
stock_keys() {
  local state="$1"; shift
  mkdir -p "$state"; chmod 700 "$state"
  node "$STOCK_ROOT/scripts/platform/keys.mjs" "$state" "$STOCK_AUDIENCE"
  "$@" -v jwks="$(cat "$state/jwks.json")" <<'SQL'
insert into platform.signing_keys (kid, jwk)
  select k->>'kid', k from jsonb_array_elements(:'jwks'::jsonb->'keys') k where k->>'kid' = 'local-htp'
  on conflict (kid) do update set jwk = excluded.jwk;
SQL
}

# PostgREST settings that replace the HS256 secret: keys from the database, the
# role from HTP's own `htp_role` claim, and the platform's pre-request check.
STOCK_REST_ENV=(-e PGRST_DB_PRE_CONFIG=platform.pre_config -e PGRST_DB_PRE_REQUEST=auth.pre_request
  -e "PGRST_JWT_ROLE_CLAIM_KEY=.htp_role" -e "PGRST_JWT_AUD=$STOCK_AUDIENCE")

# stock_token <state-dir> user <uuid>   an RS256 token signed by HTP's local key
stock_token() { node "$STOCK_ROOT/scripts/platform/token.mjs" "$@"; }
