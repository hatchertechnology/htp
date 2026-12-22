#!/usr/bin/env bash
# Disposable local stack (stock PostgreSQL 17, PostgREST, gateway: scripts/platform/stack.sh)
# plus the API, for the bounded Search dataset read.
# Synthetic identities and synthetic saved snapshots only; no hosted service.
set -euo pipefail
cd "$(dirname "$0")/../.."
tmp=$(mktemp -d "$PWD/.search-bounded-native.XXXXXXXX"); export FIXTURE_DIR="$tmp" TMPDIR="$tmp"
export HTP_STACK="search-bounded-$$"
cleanup() {
  local rc=$?
  trap - EXIT
  for pid in ${apipid:-}; do
    kill "$pid" 2>/dev/null || :
    wait "$pid" 2>/dev/null || :
  done
  scripts/platform/stack.sh down || rc=1
  rm -rf "$tmp"
  exit "$rc"
}
trap cleanup EXIT
export HTP_STACK_PG_PORT=$(scripts/platform/stack.sh free-port) HTP_STACK_PORT=$(scripts/platform/stack.sh free-port) API_PORT=$(scripts/platform/stack.sh free-port)
# The baseline and the full additive chain; this fixture exercises the real ordered migrations.
scripts/platform/stack.sh up
eval "$(scripts/platform/stack.sh env)"
psqlc() { podman exec -i "$STACK_DB" psql -U postgres -d postgres -X -v ON_ERROR_STOP=1 -q "$@"; }
# Two people known to the stand-in identity provider; the API accepts their provider tokens.
scripts/platform/stack.sh person 00000000-0000-0000-0000-000000000001 404960000000000001 >"$tmp/owner.token"
scripts/platform/stack.sh person 00000000-0000-0000-0000-000000000002 404960000000000002 >"$tmp/other.token"
psqlc <<'SQL'
insert into public.websites(id,owner_id,fqdn,ga4_property_id) values
  ('00000000-0000-0000-0000-000000000003','00000000-0000-0000-0000-000000000001','www.example.com','123');
insert into public.google_connections(owner_id,encrypted_grant,scopes,status) values
  ('00000000-0000-0000-0000-000000000001','fixture','{}','disconnected');
insert into public.google_report_jobs(id,website_id,fqdn,kind,property_id,start_date,end_date) values
  ('00000000-0000-0000-0000-000000000010','00000000-0000-0000-0000-000000000003','www.example.com','search','sc-domain:www.example.com','2026-10-01','2026-10-03'),
  ('00000000-0000-0000-0000-000000000011','00000000-0000-0000-0000-000000000003','www.example.com','conversions','123','2026-10-01','2026-10-03'),
  ('00000000-0000-0000-0000-000000000012','00000000-0000-0000-0000-000000000003','www.example.com','search','sc-domain:www.example.com','2026-09-01','2026-09-03');
insert into public.google_report_snapshots(job_id,data,fetched_at) values
  ('00000000-0000-0000-0000-000000000010', '{
    "site_url":"sc-domain:www.example.com","start_date":"2026-10-01","end_date":"2026-10-03",
    "queries":{"rows":[{"keys":["alpha"],"clicks":1,"impressions":10,"ctr":0.1,"position":1},
      {"keys":["beta"],"clicks":2,"impressions":20,"ctr":0.1,"position":2},
      {"keys":["gamma"],"clicks":3,"impressions":30,"ctr":0.1,"position":3}],
      "collection":{"dimensions":["query"],"returned_rows":3,"truncated":false,"anonymized_queries":"excluded","data_state":"final"}},
    "pages":{"rows":[{"keys":["https://www.example.com/"],"clicks":6,"impressions":60,"ctr":0.1,"position":2}],"collection":{"truncated":false}},
    "query_page_segments":{"rows":[
      {"keys":["alpha","https://www.example.com/","MOBILE","usa"],"clicks":1,"impressions":10,"ctr":0.1,"position":1},
      {"keys":["malformed"]},
      {"keys":["alpha","https://www.example.com/","MOBILE","usa"],"clicks":2,"impressions":20,"ctr":0.1,"position":2},
      {"keys":["alpha","https://www.example.com/","DESKTOP","usa"],"clicks":20,"impressions":200,"ctr":0.1,"position":20},
      {"foo":1},
      {"keys":["alpha","https://www.example.com/","MOBILE","can"],"clicks":30,"impressions":300,"ctr":0.1,"position":30},
      {"keys":["alpha","https://www.example.com/","MOBILE","usa"],"clicks":3,"impressions":30,"ctr":0.1,"position":3},
      {"keys":["alpha","https://www.example.com/","MOBILE","usa"],"clicks":4,"impressions":40,"ctr":0.1,"position":4},
      {"keys":["alpha","https://www.example.com/","MOBILE","usa"],"clicks":5,"impressions":50,"ctr":0.1,"position":5}],
      "collection":{"truncated":true,"anonymized_queries":"excluded"}},
    "analysis":{"candidates":[{"kind":"low_ctr_review","page":"https://www.example.com/","source":"search.pages","evidence":[{"keys":["https://www.example.com/"],"clicks":6},{"keys":["https://www.example.com/other"],"clicks":1}],"interpretation":"review"}],
      "comparison":{"available":true,"reason":null},"coverage":{"scope":"retained_observations_only"},"policy":{"min_impressions":100},
      "landing_outcomes":{"available":true,"reason":null,"rows":[{"landing_page":"/sibling-a"},{"landing_page":"/sibling-b"}]}},
    "measurement":{"version":1,"source":"google_search_console","provider_completeness":"not_guaranteed","anonymized_queries":"excluded_from_query_dimensions"},
    "daily":{"rows":[{"keys":["2026-10-01"],"clicks":1,"impressions":10},{"keys":["2026-10-02"],"clicks":2,"impressions":20}]}
  }', now()),
  ('00000000-0000-0000-0000-000000000011', '{
    "analysis":{"landing_outcomes":{"available":true,"reason":null,"coverage":"bounded_provider_rows",
      "attribution":"All collected channels; no attribution to individual search queries.",
      "collection":{"row_count":2,"returned_rows":2,"truncated":false},
      "rows":[{"landing_page":"/a","metrics":{"sessions":1,"keyEvents":0,"totalRevenue":0,"sessionKeyEventRate":0},"evidence":{"dimensionValues":[{"value":"/a"}]}},
        {"landing_page":"/b","metrics":{"sessions":2,"keyEvents":1,"totalRevenue":5,"sessionKeyEventRate":0.5},"evidence":{"dimensionValues":[{"value":"/b"}]}}]}},
    "pages":{"metadata":{"currencyCode":"USD"}},
    "measurement":{"version":1,"provider_completeness":"not_guaranteed"}
  }', now()),
  ('00000000-0000-0000-0000-000000000012', '{"queries":{"rows":[{"keys":["legacy"],"clicks":1}]},"query_page_segments":{"unavailable":true,"reason":"segment_collection_unavailable","rows":[]}}', now());
SQL
env $(scripts/platform/stack.sh api-env) HTP_ROLLOUT_SEARCH_EVIDENCE=true BIND_ADDR="127.0.0.1:$API_PORT" target/debug/htp-api >"$tmp/api.log" 2>&1 & apipid=$!
ready=false; for i in {1..30}; do if curl -fsS "http://127.0.0.1:$API_PORT/" >/dev/null 2>&1; then ready=true; break; fi; sleep 1; done; $ready || { cat "$tmp/api.log" >&2; exit 1; }
node scripts/search-bounded-native/check.mjs || { cat "$tmp/api.log" >&2; exit 1; }
