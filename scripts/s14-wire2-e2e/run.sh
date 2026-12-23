#!/usr/bin/env bash
# Wire-2 local end to end, in one command. See README.md.
#
#   scripts/s14-wire2-e2e/run.sh [--out DIR] [--seosmith CHECKOUT] [--real]
#
# Provisions a dedicated local stack (scripts/platform/stack.sh: stock PostgreSQL 17,
# PostgREST, gateway), the HTP API with S14 admission on, and, when a SEOsmith
# checkout is given, a network-free fixture producer. Runs the receiver and
# delivery checks, then the scan queue with a producer that asks HTP for work, writes every measurement under DIR, and removes what it started.
#
#   --seosmith CHECKOUT  a SEOsmith checkout with wire-2 and the `local-e2e` and
#                        `local-cli-fixtures` features (or set SEOSMITH_BIN to a
#                        `seosmith` built that way plus SEOSMITH_POLICY to its
#                        fixtures/policies/production-default.json). Without it the
#                        crawl, delivery, probe and queue steps are reported as SKIP.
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
API_PORT=3967; GATE_OFF_PORT=3969; FIXTURE_PORT=8967; REAL_PORT=8968; QUEUE_PORT=8969
API="http://127.0.0.1:$API_PORT"; INGEST="$API/integrations/seosmith/policy-audits"; SCANS="$API/integrations/seosmith/scans"
OWNER_ID=33333333-3333-4333-8333-333333333333
REAL_WEBSITE_ID=11111111-1111-4111-8111-111111111111
FIXTURE_WEBSITE_ID=22222222-2222-4222-8222-222222222222
RESTART_WEBSITE_ID=44444444-4444-4444-8444-444444444444 # its worker is killed during the scan
STOP_WEBSITE_ID=55555555-5555-4555-8555-555555555555    # its worker is disabled during the scan
UNASKED_WEBSITE_ID=66666666-6666-4666-8666-666666666666 # nobody asks for its scan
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
  # A worker frozen by queue_restart takes the signal only once it runs again.
  for p in "${pids[@]:-}"; do [[ -n "$p" ]] && kill -CONT "$p" 2>/dev/null; done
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
new_id() { cat /proc/sys/kernel/random/uuid; }
random_token() { head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'; }

# --- 0. tools, and nothing else using the dedicated names and ports -------------------------------
missing=(); for tool in podman node python3 jq curl ss cargo sha256sum; do command -v "$tool" >/dev/null || missing+=("$tool"); done
[[ ${#missing[@]} -eq 0 ]] || stop tools "not installed: ${missing[*]}"
podman pod exists "$HTP_STACK" && stop provision "pod $HTP_STACK already exists: another run is active, or remove it with HTP_STACK=$HTP_STACK scripts/platform/stack.sh down"
for port in "$HTP_STACK_PG_PORT" "$HTP_STACK_PORT" "$API_PORT" "$GATE_OFF_PORT" "$FIXTURE_PORT" "$REAL_PORT" "$QUEUE_PORT"; do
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
  elif ! grep -q HTP_SCANS_URL "$seo/src/main.rs"; then
    producer_missing="the SEOsmith checkout does not take scans from HTP (HTP_SCANS_URL not found)"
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

# --- 3. the dedicated stack, the owner, the websites and the worker ---------------------------------
started_stack=1
"$stack" up >"$out/stack.log" 2>&1 || stop provision "stack did not start; see stack.log"
nmig=$(ls "$root/supabase/migrations"/*.sql | wc -l); applied=$(psql_ -c 'select count(*) from platform.migrations')
[[ "$nmig" == "$applied" ]] || stop provision "migrations: files=$nmig applied=$applied"
owner_token=$("$stack" person "$OWNER_ID" 404960000000015900) || stop provision "could not add the owner account"
WORKER_TOKEN=$(random_token)
OWNER_ID="$OWNER_ID" WORKER_TOKEN_SHA256=$(printf '%s' "$WORKER_TOKEN" | sha256sum | cut -d' ' -f1) \
  "$here/seed.sh" >"$out/seed.log" 2>&1 || stop provision "seed failed; see seed.log"
[[ "$(psql_ -c "select count(*) from public.seosmith_s14_validators where enabled and revision='$REVISION'")" == 1 ]] || stop provision "the wire-2 validator row is not enabled"
rec PASS provision "stock stack $HTP_STACK up, $applied/$nmig migrations, owner, five websites, one worker, validator $REVISION enabled"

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
if [[ "$code" == 200 ]] && jq -e --arg id "$FIXTURE_WEBSITE_ID" 'tostring | contains($id)' "$out/owner-websites.json" >/dev/null; then rec PASS owner-read "the owner lists the seeded websites through the API"
else rec FAIL owner-read "GET /websites answered $code"; fi
if start_api "$GATE_OFF_PORT" "$out/api-gate-off.log"; then
  code=$(curl --disable --noproxy '*' -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$GATE_OFF_PORT/integrations/seosmith/policy-audits" -H "authorization: Bearer $WORKER_TOKEN" -H 'content-type: application/json' -d '{}')
  if [[ "$code" == 503 ]]; then rec PASS gate-off "an API without HTP_S14_ADMISSION answers 503 on policy-audits"; else rec FAIL gate-off "expected 503, got $code"; fi
else rec FAIL gate-off "the second API did not start; see api-gate-off.log"; fi

# --- 5. fixture crawls through the producer (network-free), then the receiver probes ---------------
start_producer() { # start_producer <name> <port> [extra env...] -> process id in $producer_pid
  local name="$1" port="$2"; shift 2
  # HTP_SCANS_URL makes a producer ask for work: only the queue producer gets one, below.
  env -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY -u http_proxy -u https_proxy -u all_proxy -u HTP_SCANS_URL \
    SEOSMITH_DB="$work/$name.sqlite" SEOSMITH_BIND="127.0.0.1:$port" SEOSMITH_API_TOKEN="$SEOSMITH_API_TOKEN" \
    SEOSMITH_POLICY_WIRE_V1=true SEOSMITH_POLICY_WIRE_V2=true SEOSMITH_ADVISORY_POLICY="$POLICY" \
    HTP_INGEST_URL="$INGEST" HTP_INGEST_TOKEN="$WORKER_TOKEN" RUST_LOG=info "$@" "$SEOBIN" serve >"$out/producer-$name.log" 2>&1 &
  producer_pid=$!; pids+=("$producer_pid")
  wait_for 30 curl --disable --noproxy '*' -fsS "http://127.0.0.1:$port/health/ready"
}
# A report is accepted only for a running scan with its id, and only one scan runs at a
# time: this ends the current one and starts the next.
scan_row() { # scan_row <delivery id> <website id>
  psql_ -1 >/dev/null <<SQL
update public.site_scans set state='failed', finished_at=now(), error='scan_error' where state='running';
insert into public.site_scans(id,website_id,fqdn,reason,state,limits,started_at,last_report_at,attempts)
  select '$1', id, fqdn, 'scheduled', 'running', public.site_scan_limits(id, fqdn), now(), now(), 1 from public.websites where id='$2';
SQL
}
crawl() { # crawl <label> <producer url> <website id> <seed url> <resource bound>
  local dir="$out/$1" t0=$SECONDS rc=0 id; id=$(new_id)
  scan_row "$id" "$3" || { rec FAIL "crawl $1" "could not add the running scan"; return; }
  REQUEST_ID="$id" SEO_URL="$2" WEBSITE_ID="$3" SEOSMITH_API_TOKEN="$SEOSMITH_API_TOKEN" ADMIT="$ADMIT" DB_CONTAINER="$DB_CONTAINER" \
    "$here/crawl.sh" "$4" "$5" "$dir" >"$out/$1.log" 2>&1 || rc=$?
  echo $((SECONDS - t0)) >"$dir/crawl-seconds.txt" 2>/dev/null
  local detail="${5} resources, $((SECONDS - t0)) s"
  [[ -s "$dir/report.json" ]] && detail+=", report $(wc -c <"$dir/report.json") B"
  [[ -s "$dir/measure.json" ]] && detail+=", gates $(jq -c '.gates // empty' "$dir/measure.json" 2>/dev/null | cut -c1-200)"
  if [[ $rc == 0 ]]; then rec PASS "crawl $1" "$detail"; else rec FAIL "crawl $1" "$detail; $(tail -1 "$out/$1.log" | cut -c1-200)"; fi
}
probe() { # probe <label> <report> -> $probe_status, $probe_id (the delivery) and $probe_error
  local id; id=$(new_id)
  scan_row "$id" "$FIXTURE_WEBSITE_ID" || return 1
  DELIVERY_ID="$id" HTP_INGEST_TOKEN="$WORKER_TOKEN" python3 "$here/probe.py" "$INGEST" "$2" >"$out/probe-$1.json" 2>"$out/probe-$1.log" || return 1
  probe_status=$(jq -r .status "$out/probe-$1.json"); probe_id=$(jq -r .delivery_id "$out/probe-$1.json")
  probe_error=$(jq -r '.body | fromjson? | .error // empty' "$out/probe-$1.json")
}
rows() { psql_ -c "select count(*) from public.seosmith_audits where delivery_id='$1'"; }

if [[ -n "$producer_missing" ]]; then
  for step in "crawl fixture-400" "crawl fixture-250" "crawl fixture-128" probe-disabled-validator probe-restored-validator \
    queue-request queue-restart queue-stop queue-unasked; do rec SKIP "$step" "$producer_missing"; done
  [[ $real == 1 ]] && rec SKIP "real crawls" "$producer_missing"
  finish
fi
SEOSMITH_API_TOKEN=$(random_token)
python3 "$here/generate_fixture.py" "$work/fixture.json" 400 || stop fixture "could not write the fixture map"
if start_producer fixture "$FIXTURE_PORT" SEOSMITH_LOCAL_FIXTURES="$work/fixture.json"; then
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
    if [[ ! "$probe_status" =~ ^2 && "$n" == 0 && "$probe_error" == validator_disabled ]]; then rec PASS probe-disabled-validator "validator off: HTTP $probe_status $probe_error, no row stored"
    else rec FAIL probe-disabled-validator "validator off: HTTP $probe_status $probe_error, rows=$n"; fi
  else rec FAIL probe-disabled-validator "probe did not run; see probe-disabled-validator.log"; fi
  psql_ -c "update public.seosmith_s14_validators set enabled=true where revision='$REVISION'"
  if probe restored-validator "$retained"; then
    n=$(rows "$probe_id")
    if [[ "$probe_status" =~ ^2 && "$n" == 1 ]]; then rec PASS probe-restored-validator "validator back on: HTTP $probe_status, one row stored"
    else rec FAIL probe-restored-validator "validator back on: HTTP $probe_status, rows=$n"; fi
  else rec FAIL probe-restored-validator "probe did not run; see probe-restored-validator.log"; fi
fi

# --- 6. the scan queue: a producer that asks HTP for work --------------------------------------------
# HTP runs one scan at a time, so these four share one worker and run in line order: the three
# requested sites, then the one nobody asked for. The requests are made before the worker starts,
# or it would scan every never-scanned site by itself; and with work waiting it never sits idle.
scan_api() { # scan_api GET|POST <website id> <file> [seconds] -> HTTP status in $scan_code
  rm -f "$3" # a failed request must not leave an earlier answer to be judged
  scan_code=$(curl --disable --noproxy '*' -s --max-time "${4:-10}" -o "$3" -w '%{http_code}' -X "$1" "$API/websites/$2/scans" -H "authorization: Bearer $owner_token")
}
await_scan() { # await_scan <website id> <file> <until $SECONDS> <jq condition on the status>
  while (( SECONDS < $3 )); do
    scan_api GET "$1" "$2" $(($3 - SECONDS))
    [[ "$scan_code" == 200 ]] && jq -e "$4" "$2" >/dev/null 2>&1 && return 0
    sleep 0.5
  done
  return 1
}
worker_job() { python3 "$here/worker_job.py" "$work/queue.sqlite" "$1"; } # the worker's own record of a scan
job_is() { [[ -n "$1" ]] && jq -e "$2" <<<"$1" >/dev/null; } # job_is <record> <jq condition>; no record is a no (jq 1.6 exits 0 on empty input)
crawling() { # crawling <scan id>: until pages are saved and the crawl goes on
  for _ in $(seq 300); do
    job_is "$(worker_job "$1" 2>/dev/null)" '.state=="running" and .saved>=20' && return 0
    sleep 0.2
  done
  return 1
}
last_scan() { jq -c '.last // .' "$1" 2>/dev/null | cut -c1-300; }
queue_producer() {
  start_producer queue "$QUEUE_PORT" HTP_SCANS_URL="$SCANS" SEOSMITH_LOCAL_FIXTURES="$work/queue-fixture.json" \
    && python3 "$here/preflight.py" scans "http://127.0.0.1:$QUEUE_PORT" >>"$out/queue/preflight.log" 2>&1
}

queue_request() {
  local t0="$1" id="$2" file="$out/queue/request.json"
  if ! await_scan "$FIXTURE_WEBSITE_ID" "$file" $((t0 + 90)) ".last.id==\"$id\""; then
    rec FAIL queue-request "not finished 90 s after the request: $(last_scan "$file")"; return; fi
  local took=$((SECONDS - t0)) history
  history=$(curl --disable --noproxy '*' -s --max-time 10 "$API/websites/$FIXTURE_WEBSITE_ID/seo/audits?limit=100" -H "authorization: Bearer $owner_token" \
    | jq --arg id "$id" '[.items[]? | select(.delivery_id==$id)] | length')
  if jq -e '.last.state=="done" and .last.report_saved' "$file" >/dev/null && [[ "$history" == 1 ]]; then
    rec PASS queue-request "202, done with its report saved after $took s, in the audit history"
  else rec FAIL queue-request "$(last_scan "$file"), in the audit history: ${history:-unreadable}"; fi
}
# The worker is frozen first, so what is read is what it had saved when it was killed.
queue_restart() {
  local id="$1" file="$out/queue/restart.json" before after
  if ! crawling "$id"; then rec FAIL queue-restart "the worker was not seen crawling: $(worker_job "$id" 2>&1 | tail -1)"; return; fi
  kill -STOP "$producer_pid"; before=$(worker_job "$id")
  kill -9 "$producer_pid"; wait "$producer_pid" 2>/dev/null
  local p left=(); for p in "${pids[@]}"; do [[ "$p" == "$producer_pid" ]] || left+=("$p"); done; pids=("${left[@]}")
  mv "$out/producer-queue.log" "$out/producer-queue-killed.log"
  if ! queue_producer; then rec FAIL queue-restart "the worker did not start again; see producer-queue.log"; return; fi
  await_scan "$RESTART_WEBSITE_ID" "$file" $((SECONDS + 120)) ".last.id==\"$id\""
  after=$(worker_job "$id")
  local scans reports attempts
  scans=$(psql_ -c "select count(*) from public.site_scans where website_id='$RESTART_WEBSITE_ID'")
  reports=$(psql_ -c "select count(*) from public.seosmith_audits where website_id='$RESTART_WEBSITE_ID'")
  attempts=$(psql_ -c "select attempts from public.site_scans where id='$id'")
  local detail; detail="killed at $before, then $after; $(last_scan "$file"); scans=$scans reports=$reports attempts=$attempts"
  if job_is "$before" '.state=="running"' && job_is "$after" '.starts==2' \
    && jq -e --arg id "$id" '.last.id==$id and .last.state=="done" and .last.report_saved' "$file" >/dev/null \
    && [[ "$scans" == 1 && "$reports" == 1 && "$(rows "$id")" == 1 && "$attempts" == 1 ]]; then rec PASS queue-restart "$detail"
  else rec FAIL queue-restart "$detail"; fi
}
# "Still working" is first said about 5 s after the claim and then every 60 s, so the worker is
# disabled as soon as it crawls. Judged after the next scan: the worker had time to send a report.
queue_stop() {
  local id="$1" file="$out/queue/stop.json"
  stop_seen=""
  crawling "$id" && stop_seen=$(worker_job "$id")
  psql_ -c 'update public.seosmith_workers set enabled=false'
  await_scan "$STOP_WEBSITE_ID" "$file" $((SECONDS + 90)) ".last.id==\"$id\""
  psql_ -c 'update public.seosmith_workers set enabled=true'
}
queue_unasked() {
  local file="$out/queue/unasked.json" scan
  await_scan "$UNASKED_WEBSITE_ID" "$file" $((SECONDS + 120)) '.last != null'
  scan=$(psql_ -c "select reason||' '||(requested_by is null)::text||' '||count(*) over () from public.site_scans where website_id='$UNASKED_WEBSITE_ID'")
  if jq -e '.last.state=="done" and .last.report_saved' "$file" >/dev/null && [[ "$scan" == "scheduled true 1" ]]; then
    rec PASS queue-unasked "never scanned, not requested: scheduled by HTP, done with its report saved"
  else rec FAIL queue-unasked "$(last_scan "$file"), scan row (reason, no requester, rows): ${scan:-none}"; fi
}
queue_stop_verdict() {
  local id="$1" file="$out/queue/stop.json" after n
  after=$(worker_job "$id"); n=$(psql_ -c "select count(*) from public.seosmith_audits where website_id='$STOP_WEBSITE_ID'")
  scan_api GET "$STOP_WEBSITE_ID" "$file"
  local detail; detail="disabled at ${stop_seen:-(no crawl seen)}, then $after; HTTP $scan_code $(last_scan "$file"); reports=$n"
  if [[ -n "$stop_seen" && "$n" == 0 && "$scan_code" == 200 ]] && job_is "$after" '.state=="cancelled" and .scan=="closed" and .delivery!="delivered"' \
    && jq -e --arg id "$id" '.last.id==$id and .last.state=="failed" and .last.error=="stopped_by_operator" and .last.report_saved==false' "$file" >/dev/null; then
    rec PASS queue-stop "$detail"
  else rec FAIL queue-stop "$detail"; fi
}

mkdir -p "$out/queue"
# A clean queue. The approved public site is not part of these checks: a scan that just ended
# keeps it from being due. The producer has no pages for it and cannot reach it anyway.
psql_ -1 >/dev/null <<SQL || stop queue "could not prepare the queue"
delete from public.site_scans;
insert into public.site_scans(website_id,fqdn,reason,state,limits,finished_at)
  select id, fqdn, 'scheduled', 'done', public.site_scan_limits(id, fqdn), now() from public.websites where id='$REAL_WEBSITE_ID';
SQL
python3 "$here/generate_fixture.py" "$work/queue-fixture.json" 128 restart.example=57:400 stop.example=300:1000 unasked.example=5:10 || stop queue "could not write the fixture map"
t0=$SECONDS; asked=(); accepted=1
for site in "$FIXTURE_WEBSITE_ID" "$RESTART_WEBSITE_ID" "$STOP_WEBSITE_ID"; do
  scan_api POST "$site" "$out/queue/asked-${#asked[@]}.json"
  [[ "$scan_code" == 202 ]] && jq -e --argjson ahead "${#asked[@]}" '.outcome=="created" and .scan.active.ahead==$ahead' "$out/queue/asked-${#asked[@]}.json" >/dev/null || accepted=0
  asked+=("$(jq -r '.scan.active.id // empty' "$out/queue/asked-${#asked[@]}.json")")
done
if [[ $accepted == 0 ]]; then
  rec FAIL queue-request "a request was not answered with 202 and its place in line; last HTTP $scan_code, see queue/asked-*.json"
  for step in queue-restart queue-stop queue-unasked; do rec SKIP "$step" "the requests were not accepted"; done
elif ! queue_producer; then
  rec FAIL queue-request "the producer did not start or is not local; see producer-queue.log and queue/preflight.log"
  for step in queue-restart queue-stop queue-unasked; do rec SKIP "$step" "the producer did not start"; done
else
  queue_request "$t0" "${asked[0]}"
  queue_restart "${asked[1]}"
  queue_stop "${asked[2]}"
  queue_unasked
  queue_stop_verdict "${asked[2]}"
  rec INFO queue "four scans, one worker, $((SECONDS - t0)) s"
fi
kill "$producer_pid" 2>/dev/null; wait "$producer_pid" 2>/dev/null

# --- 7. optional real crawls: never overlapping, each with the producer's >= 1000 ms delay ---------
if [[ $real == 1 ]]; then
  if start_producer real "$REAL_PORT"; then
    for n in 400 250 128; do crawl "real-$n" "http://127.0.0.1:$REAL_PORT" "$REAL_WEBSITE_ID" https://www.kerryhatcher.com/ "$n"; done
  else rec FAIL "real crawls" "the producer did not start; see producer-real.log"; fi
else rec INFO "real crawls" "not requested (--real)"; fi
finish
