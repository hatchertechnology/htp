#!/usr/bin/env bash
# Wire-2 local end to end, in one command. See README.md.
#
#   scripts/s14-wire2-e2e/run.sh [--out DIR] [--seosmith CHECKOUT] [--real]
#
# Provisions a dedicated local stack (scripts/platform/stack.sh: stock PostgreSQL 17,
# PostgREST, gateway), the HTP API with S14 admission on, and, when a SEOsmith
# checkout is given, a network-free fixture producer. Runs the receiver and
# delivery checks, writes every measurement under DIR, and removes what it started.
#
#   --seosmith CHECKOUT  a SEOsmith checkout with wire-2 and the `local-e2e` and
#                        `local-cli-fixtures` features (or set SEOSMITH_BIN to a
#                        `seosmith` built that way plus SEOSMITH_POLICY to its
#                        fixtures/policies/production-default.json). Without it the
#                        crawl, delivery and probe steps are reported as SKIP.
#   --real               also crawl https://www.kerryhatcher.com/ (public traffic,
#                        one request per second, three crawls). Off by default.
#   --out DIR            default: .local/s14-wire2-e2e/<UTC timestamp> (not tracked)
#
# Exit status: 0 when no step failed; 1 when a step failed; 3 when nothing failed
# but a step was skipped because something was missing.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
stack="$root/scripts/platform/stack.sh"
out=""; seo="${SEOSMITH_CHECKOUT:-}"; real=0
while [[ $# -gt 0 ]]; do case "$1" in
  --out) out="$2"; shift 2 ;; --seosmith) seo="$2"; shift 2 ;; --real) real=1; shift ;;
  -h|--help) sed -n '2,21p' "$0"; exit 0 ;;
  *) echo "unknown option $1" >&2; exit 2 ;; esac; done
out="${out:-$root/.local/s14-wire2-e2e/$(date -u +%Y%m%dT%H%M%SZ)}"
mkdir -p "$out"; out=$(cd "$out" && pwd)

# Dedicated names and ports. preflight.py refuses anything else.
export HTP_STACK=htp-w1c8e HTP_STACK_PG_PORT=56322 HTP_STACK_PORT=56321
DB_CONTAINER="$HTP_STACK-db"
API_PORT=3967; GATE_OFF_PORT=3969; FIXTURE_PORT=8967; REAL_PORT=8968
API="http://127.0.0.1:$API_PORT"; INGEST="$API/integrations/seosmith/policy-audits"
OWNER_ID=33333333-3333-4333-8333-333333333333
REAL_WEBSITE_ID=11111111-1111-4111-8111-111111111111
FIXTURE_WEBSITE_ID=22222222-2222-4222-8222-222222222222
REVISION='s14-wire-2/full-population-1/evidence-v1/families-v1'
TSV="$out/results.tsv"; : >"$TSV"
work=""; pids=(); started_stack=0; failed=0; skipped=0

rec() { # rec PASS|FAIL|SKIP|INFO <step> <detail>
  printf '%s\t%s\t%s\n' "$1" "$2" "$3" >>"$TSV"; printf '[%s] %s: %s\n' "$1" "$2" "$3"
  case "$1" in FAIL) failed=1 ;; SKIP) skipped=1 ;; esac
}
report() {
  {
    echo "# Wire-2 local end-to-end results"
    echo; echo "HTP head \`$(git -C "$root" rev-parse --short HEAD 2>/dev/null)\`$([[ -n "$seo" ]] && echo ", SEOsmith head \`$(git -C "$seo" rev-parse --short HEAD 2>/dev/null)\`"), run $(date -u +%FT%TZ)."
    echo; echo "| Result | Step | Detail |"; echo "|---|---|---|"
    awk -F'\t' '{gsub(/\|/,"\\|",$3); printf "| %s | %s | %s |\n",$1,$2,$3}' "$TSV"
  } >"$out/results.md"
}
cleanup() {
  local rc=$?; trap - EXIT
  for p in "${pids[@]:-}"; do [[ -n "$p" ]] && kill "$p" 2>/dev/null; done
  for p in "${pids[@]:-}"; do [[ -n "$p" ]] && wait "$p" 2>/dev/null; done
  [[ $started_stack == 1 ]] && "$stack" down
  [[ -n "$work" ]] && rm -rf "$work"
  report
  echo "results: $out/results.md"
  exit "$rc"
}
trap cleanup EXIT
finish() { if [[ $failed == 1 ]]; then exit 1; elif [[ $skipped == 1 ]]; then exit 3; else exit 0; fi; }
stop() { rec FAIL "$1" "$2"; exit 1; } # a failure nothing later can run without
wait_for() { local n="$1"; shift; for _ in $(seq 1 "$n"); do "$@" >/dev/null 2>&1 && return 0; sleep 1; done; return 1; }
psql_() { podman --remote=false exec -i "$DB_CONTAINER" psql -h /var/run/postgresql -p 5432 -U postgres -d postgres -X -q -tA -v ON_ERROR_STOP=1 "$@"; }
random_token() { head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'; }

# --- 0. tools, and nothing else using the dedicated names and ports -------------------------------
missing=(); for tool in podman node python3 jq curl ss cargo sha256sum; do command -v "$tool" >/dev/null || missing+=("$tool"); done
[[ ${#missing[@]} -eq 0 ]] || stop tools "not installed: ${missing[*]}"
podman pod exists "$HTP_STACK" && stop provision "pod $HTP_STACK already exists: another run is active, or remove it with HTP_STACK=$HTP_STACK scripts/platform/stack.sh down"
for port in "$HTP_STACK_PG_PORT" "$HTP_STACK_PORT" "$API_PORT" "$GATE_OFF_PORT" "$FIXTURE_PORT" "$REAL_PORT"; do
  [[ -z "$(ss -H -ltn "sport = :$port")" ]] || stop provision "port $port is already in use"
done
work=$(mktemp -d "${TMPDIR:-/var/tmp}/w1c8e.XXXXXXXX")

# --- 1. the harness's own checks (no network, no services) ----------------------------------------
if ( cd "$here" && python3 -m unittest test_local_url test_measure ) >"$out/selftest.log" 2>&1; then
  rec PASS selftest "$(tail -3 "$out/selftest.log" | head -1)"
else rec FAIL selftest "see selftest.log"; fi

# --- 2. builds ------------------------------------------------------------------------------------
( cd "$root" && cargo build --locked -p htp-api && cargo build --locked -p htp-s14-receiver --example admit ) >"$out/build-htp.log" 2>&1 \
  || stop build "HTP API or receiver example did not build; see build-htp.log"
APIBIN="$root/target/debug/htp-api"; ADMIT="$root/target/debug/examples/admit"
SEOBIN="${SEOSMITH_BIN:-}"; POLICY="${SEOSMITH_POLICY:-}"; producer_missing=""
if [[ -n "$seo" ]]; then
  seo=$(cd "$seo" 2>/dev/null && pwd) || stop build "SEOsmith checkout not found"
  POLICY="${POLICY:-$seo/fixtures/policies/production-default.json}"
  if ! grep -q '^local-e2e' "$seo/Cargo.toml" || ! grep -q '^local-cli-fixtures' "$seo/Cargo.toml" || ! grep -q SEOSMITH_POLICY_WIRE_V2 "$seo/src/main.rs"; then
    producer_missing="the SEOsmith checkout has no wire-2 producer with the local-e2e and local-cli-fixtures features (SEOSMITH_POLICY_WIRE_V2 not found)"
  elif [[ -z "$SEOBIN" ]]; then
    # Built outside the checkout, which is only read.
    seo_target="${SEO_TARGET_DIR:-$root/target/w1c8e-seosmith}"
    if ( cd "$seo" && CARGO_TARGET_DIR="$seo_target" ${SEOSMITH_CARGO:-cargo} build --locked --features local-cli-fixtures,local-e2e --bin seosmith ) >"$out/build-seosmith.log" 2>&1; then
      SEOBIN="$seo_target/debug/seosmith"
    else producer_missing="the SEOsmith producer did not build (build-seosmith.log)"; fi
  fi
elif [[ -z "$SEOBIN" ]]; then
  producer_missing="no SEOsmith producer: pass --seosmith CHECKOUT (a checkout with wire-2 and the local-e2e and local-cli-fixtures features), or set SEOSMITH_BIN and SEOSMITH_POLICY"
fi
if [[ -z "$producer_missing" ]]; then
  [[ -x "$SEOBIN" ]] || producer_missing="SEOSMITH_BIN is not an executable file"
  [[ -f "$POLICY" ]] || producer_missing="advisory policy file not found (SEOSMITH_POLICY)"
  [[ "$(basename "$SEOBIN")" == seosmith ]] || producer_missing="the producer binary must be named seosmith (preflight checks the listener's name)"
fi
rec PASS build "htp-api and receiver example admit built$([[ -z "$producer_missing" ]] && echo '; SEOsmith producer ready')"

# --- 3. the dedicated stack, the owner and the two bindings -----------------------------------------
started_stack=1
"$stack" up >"$out/stack.log" 2>&1 || stop provision "stack did not start; see stack.log"
nmig=$(ls "$root/supabase/migrations"/*.sql | wc -l); applied=$(psql_ -c 'select count(*) from platform.migrations')
[[ "$nmig" == "$applied" ]] || stop provision "migrations: files=$nmig applied=$applied"
owner_token=$("$stack" person "$OWNER_ID" 404960000000015900) || stop provision "could not add the owner account"
REAL_TOKEN=$(random_token); FIXTURE_TOKEN=$(random_token)
OWNER_ID="$OWNER_ID" REAL_TOKEN_SHA256=$(printf '%s' "$REAL_TOKEN" | sha256sum | cut -d' ' -f1) FIXTURE_TOKEN_SHA256=$(printf '%s' "$FIXTURE_TOKEN" | sha256sum | cut -d' ' -f1) \
  "$here/seed.sh" >"$out/seed.log" 2>&1 || stop provision "seed failed; see seed.log"
[[ "$(psql_ -c "select count(*) from public.seosmith_s14_validators where enabled and revision='$REVISION'")" == 1 ]] || stop provision "the wire-2 validator row is not enabled"
rec PASS provision "stock stack $HTP_STACK up, $applied/$nmig migrations, owner, two bindings, validator $REVISION enabled"

# --- 4. the API, with admission on; and a second one with it off -----------------------------------
service_token=$(cat "$root/.local/platform/$HTP_STACK/service-token.txt")
start_api() { # start_api <port> <log> [extra env...]
  local port="$1" log="$2"; shift 2
  # shellcheck disable=SC2046
  env -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY -u http_proxy -u https_proxy -u all_proxy \
    $("$stack" api-env) BIND_ADDR="127.0.0.1:$port" SUPABASE_SERVICE_ROLE_KEY="$service_token" "$@" "$APIBIN" >"$log" 2>&1 &
  pids+=($!)
  wait_for 30 curl --disable --noproxy '*' -fsS "http://127.0.0.1:$port/integrations/seosmith/capabilities"
}
start_api "$API_PORT" "$out/api.log" HTP_S14_ADMISSION=true || { tail -5 "$out/api.log" >&2; stop api "the API did not start; see api.log"; }
curl --disable --noproxy '*' -fsS "$API/integrations/seosmith/capabilities" >"$out/capabilities.json"
if jq -e '.schema_versions | index(4)' "$out/capabilities.json" >/dev/null; then rec PASS api "admission on; capabilities $(jq -c . "$out/capabilities.json" | cut -c1-300)"
else rec FAIL api "capabilities do not list schema 4: $(cut -c1-300 "$out/capabilities.json")"; fi
# The owner's token is the stand-in identity provider's, as the dashboard sends it.
code=$(curl --disable --noproxy '*' -s -o "$out/owner-websites.json" -w '%{http_code}' "$API/websites" -H "authorization: Bearer $owner_token")
if [[ "$code" == 200 ]] && jq -e --arg id "$FIXTURE_WEBSITE_ID" 'tostring | contains($id)' "$out/owner-websites.json" >/dev/null; then rec PASS owner-read "the owner lists both seeded websites through the API"
else rec FAIL owner-read "GET /websites answered $code"; fi
if start_api "$GATE_OFF_PORT" "$out/api-gate-off.log"; then
  code=$(curl --disable --noproxy '*' -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$GATE_OFF_PORT/integrations/seosmith/policy-audits" -H "authorization: Bearer $FIXTURE_TOKEN" -H 'content-type: application/json' -d '{}')
  if [[ "$code" == 503 ]]; then rec PASS gate-off "an API without HTP_S14_ADMISSION answers 503 on policy-audits"; else rec FAIL gate-off "expected 503, got $code"; fi
else rec FAIL gate-off "the second API did not start; see api-gate-off.log"; fi

# --- 5. fixture crawls through the producer (network-free), then the receiver probes ---------------
start_producer() { # start_producer <name> <port> <binding token> [extra env...]
  local name="$1" port="$2" token="$3"; shift 3
  env -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY -u http_proxy -u https_proxy -u all_proxy \
    SEOSMITH_DB="$work/$name.sqlite" SEOSMITH_BIND="127.0.0.1:$port" SEOSMITH_API_TOKEN="$SEOSMITH_API_TOKEN" \
    SEOSMITH_POLICY_WIRE_V1=true SEOSMITH_POLICY_WIRE_V2=true SEOSMITH_ADVISORY_POLICY="$POLICY" \
    HTP_INGEST_URL="$INGEST" HTP_INGEST_TOKEN="$token" RUST_LOG=info "$@" "$SEOBIN" serve >"$out/producer-$name.log" 2>&1 &
  pids+=($!)
  wait_for 30 curl --disable --noproxy '*' -fsS "http://127.0.0.1:$port/health/ready"
}
crawl() { # crawl <label> <producer url> <website id> <seed url> <resource bound>
  local dir="$out/$1" t0=$SECONDS rc=0
  SEO_URL="$2" WEBSITE_ID="$3" SEOSMITH_API_TOKEN="$SEOSMITH_API_TOKEN" ADMIT="$ADMIT" DB_CONTAINER="$DB_CONTAINER" \
    "$here/crawl.sh" "$4" "$5" "$dir" >"$out/$1.log" 2>&1 || rc=$?
  echo $((SECONDS - t0)) >"$dir/crawl-seconds.txt" 2>/dev/null
  local detail="${5} resources, $((SECONDS - t0)) s"
  [[ -s "$dir/report.json" ]] && detail+=", report $(wc -c <"$dir/report.json") B"
  [[ -s "$dir/measure.json" ]] && detail+=", gates $(jq -c '.gates // empty' "$dir/measure.json" 2>/dev/null | cut -c1-200)"
  if [[ $rc == 0 ]]; then rec PASS "crawl $1" "$detail"; else rec FAIL "crawl $1" "$detail; $(tail -1 "$out/$1.log" | cut -c1-200)"; fi
}
probe() { # probe <label> <report> -> status in $probe_status, delivery id in $probe_id
  HTP_INGEST_TOKEN="$FIXTURE_TOKEN" python3 "$here/probe.py" "$INGEST" "$2" >"$out/probe-$1.json" 2>"$out/probe-$1.log" || return 1
  probe_status=$(jq -r .status "$out/probe-$1.json"); probe_id=$(jq -r .delivery_id "$out/probe-$1.json")
}
rows() { psql_ -c "select count(*) from public.seosmith_audits where delivery_id='$1'"; }

if [[ -n "$producer_missing" ]]; then
  for step in "crawl fixture-400" "crawl fixture-250" "crawl fixture-128" probe-disabled-validator probe-restored-validator; do rec SKIP "$step" "$producer_missing"; done
  [[ $real == 1 ]] && rec SKIP "real crawls" "$producer_missing"
  finish
fi
SEOSMITH_API_TOKEN=$(random_token)
python3 "$here/generate_fixture.py" "$work/fixture.json" 400 || stop fixture "could not write the fixture map"
if start_producer fixture "$FIXTURE_PORT" "$FIXTURE_TOKEN" SEOSMITH_LOCAL_FIXTURES="$work/fixture.json"; then
  for n in 400 250 128; do crawl "fixture-$n" "http://127.0.0.1:$FIXTURE_PORT" "$FIXTURE_WEBSITE_ID" https://fixture.example/ "$n"; done
else
  for n in 400 250 128; do rec FAIL "crawl fixture-$n" "the fixture producer did not start; see producer-fixture.log"; done
fi

# Disabled-validator probe and its restore (the rollback drill), with a report a crawl just delivered.
retained=""; for n in 128 250 400; do [[ -s "$out/fixture-$n/receipt.txt" ]] && { retained="$out/fixture-$n/report.json"; break; }; done
if [[ -z "$retained" ]]; then
  rec SKIP probe-disabled-validator "no fixture crawl was delivered, so there is no retained report to send"
  rec SKIP probe-restored-validator "no fixture crawl was delivered, so there is no retained report to send"
else
  psql_ -c "update public.seosmith_s14_validators set enabled=false where revision='$REVISION'"
  if probe disabled-validator "$retained"; then
    n=$(rows "$probe_id")
    if [[ ! "$probe_status" =~ ^2 && "$n" == 0 ]]; then rec PASS probe-disabled-validator "validator off: HTTP $probe_status, no row stored"
    else rec FAIL probe-disabled-validator "validator off: HTTP $probe_status, rows=$n"; fi
  else rec FAIL probe-disabled-validator "probe did not run; see probe-disabled-validator.log"; fi
  psql_ -c "update public.seosmith_s14_validators set enabled=true where revision='$REVISION'"
  if probe restored-validator "$retained"; then
    n=$(rows "$probe_id")
    if [[ "$probe_status" =~ ^2 && "$n" == 1 ]]; then rec PASS probe-restored-validator "validator back on: HTTP $probe_status, one row stored"
    else rec FAIL probe-restored-validator "validator back on: HTTP $probe_status, rows=$n"; fi
  else rec FAIL probe-restored-validator "probe did not run; see probe-restored-validator.log"; fi
fi

# --- 6. optional real crawls: never overlapping, each with the producer's >= 1000 ms delay ---------
if [[ $real == 1 ]]; then
  if start_producer real "$REAL_PORT" "$REAL_TOKEN"; then
    for n in 400 250 128; do crawl "real-$n" "http://127.0.0.1:$REAL_PORT" "$REAL_WEBSITE_ID" https://www.kerryhatcher.com/ "$n"; done
  else rec FAIL "real crawls" "the producer did not start; see producer-real.log"; fi
else rec INFO "real crawls" "not requested (--real)"; fi
finish
