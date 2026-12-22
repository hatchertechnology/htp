# Wire-2 local end-to-end harness

One command provisions a dedicated local test stack, runs the receiver, delivery and scan queue checks, saves the measurements and removes what it started:

```sh
scripts/s14-wire2-e2e/run.sh --seosmith /path/to/seosmith-checkout [--out DIR] [--real]
```

It is not a deployment or R6 runner, and an individual passing report is not approval of an R6 bound.

## What it needs

* podman, node 22, python3, jq, curl, `ss`, cargo. The pinned container images are the ones `scripts/platform/stack.sh` uses (stock PostgreSQL 17, PostgREST, Caddy, Deno); no Supabase image or service is involved.
* Free loopback ports 56321 (data gateway), 56322 (PostgreSQL), 3967 and 3969 (HTP API), 8967, 8968 and 8969 (producers), and no pod named `htp-w1c8e`. The names and ports are fixed on purpose: `preflight.py` refuses a producer or API that points anywhere else.
* For the crawl, delivery, probe and queue steps, a SEOsmith checkout that has wire-2 (`SEOSMITH_POLICY_WIRE_V2`), the scan queue client (`HTP_SCANS_URL`), and the test-only `local-e2e` and `local-cli-fixtures` features. The checkout is only read; the producer is built into `target/w1c8e-seosmith` here (`SEO_TARGET_DIR` to change it, `SEOSMITH_CARGO="cargo +<toolchain>"` to pick a toolchain). A prebuilt binary works too: set `SEOSMITH_BIN` (the file must be named `seosmith`) and `SEOSMITH_POLICY` (its `fixtures/policies/production-default.json`).

Without a producer the script says so, still runs every step that does not need one, reports the rest as `SKIP` and exits 3.

## What it does

| Step | Check |
|---|---|
| `selftest` | `test_local_url.py` and `test_measure.py` (no network, no services) |
| `build` | `htp-api`, the receiver example `admit`, and the producer when a checkout is given |
| `provision` | `HTP_STACK=htp-w1c8e scripts/platform/stack.sh up` (baseline and every migration), the owner account (`stack.sh person`), `seed.sh` with five websites and one worker (a fresh token), wire-2 validator enabled |
| `api` | API on 3967 signing people in through the stack's stand-in identity provider, `HTP_S14_ADMISSION=true`; capabilities list schema 4 |
| `owner-read` | the owner's provider token lists the seeded websites through the API |
| `gate-off` | a second API on 3969 without `HTP_S14_ADMISSION` answers 503 on `policy-audits` |
| `crawl fixture-400`, `-250`, `-128` | `crawl.sh` against a network-free fixture producer (`generate_fixture.py`, `SEOSMITH_LOCAL_FIXTURES`): downloaded bytes, `admit` summary and the database receipt agree; `measure.py` gates. HTP takes a report only for a running scan, so `scan_row` in `run.sh` adds that scan before each crawl and each probe |
| `probe-disabled-validator` | with the wire-2 validator row off, `probe.py` re-sends a delivered report as a fresh delivery: refused with `validator_disabled`, no row stored |
| `probe-restored-validator` | the row is switched back on (the rollback drill) and the same probe is stored once |
| `queue-request` | the owner's `POST /websites/{id}/scans` answers 202, and within 90 s `GET` shows the scan `done` with its report saved; the audit history lists it |
| `queue-restart` | the worker is killed (`kill -9`) in the middle of a crawl and started again: the same scan ends `done`, with one scan row, one report and no second hand-out by HTP |
| `queue-stop` | the worker's row is disabled in the middle of a crawl: the crawl is cancelled, the scan ends `failed` with `stopped_by_operator`, and no report is saved, also after the row is enabled again |
| `queue-unasked` | a website that was never scanned is scanned without a request |
| `real crawls` | only with `--real`: three crawls of https://www.kerryhatcher.com/, never overlapping, one request per second. The crawler may fetch off-host page resources. This is public traffic; it is off by default |

The queue steps use one producer that asks HTP for work (`HTP_SCANS_URL`, port 8969) and take about a minute. HTP runs one scan at a time, so they share a line: three requested sites, then the one nobody asked for. The three requests are made before the worker starts. Otherwise the worker would scan those never-scanned sites by itself, and it would sit idle for 30 s between steps. The fixture transport has no delay between requests, so the crawls to interrupt are long because their sites are large (57 pages and 400 files; 300 pages and 1,000 files). The script does not guess when to act: it reads the worker's SQLite database until pages are saved and the job is still running. For the kill it freezes the worker first (`SIGSTOP`), so what it reads is what the worker had when it died. The worker first says "still working" about 5 s after it takes a scan, which is when it learns that it was disabled; the larger site takes longer than that to crawl.

Everything is written under `--out` (default `.local/s14-wire2-e2e/<UTC timestamp>`, not tracked): `results.md` and `results.tsv` (one line per step), build, stack, API and producer logs, `capabilities.json`, and per crawl `report.json`, `summary.json`, `measure.json`, `admit-seconds.txt`, `crawl-seconds.txt`, `receipt.txt` and the producer's run state. `queue/` has the answers to the three requests and the last status of each scan; `producer-queue-killed.log` is the log of the killed worker. Worker and producer tokens are generated per run and are not written to the output directory.

Exit status: 0 when no step failed, 1 when a step failed, 3 when nothing failed but a step was skipped. The fixture-400 crawl fails its `measure.py` gate for the recorded S01 truncation, so a complete run exits 1 with that step marked `FAIL`; the script does not hide it.

On exit, including after a failure, the script stops the API and producers it started, removes the `htp-w1c8e` pod and its keys, and deletes its temporary directory. It stops nothing it did not start: if the pod or a port is already in use it refuses to begin.

## The pieces

They can still be run by hand against the stack `run.sh` starts.

* `generate_fixture.py OUT [resources]` writes a network-free SEOsmith `FixtureTransport` map (57 numbered pages plus a home-page alias: 58 page entries, and up to 400 synthetic resources). Add `HOST=PAGES:RESOURCES` arguments for more sites in the same map; the producer reads at most 1 MiB. The producer must be built with `local-cli-fixtures,local-e2e` and started with `SEOSMITH_LOCAL_FIXTURES` pointing to the output.
* `seed.sh` runs `seed.sql` inside the dedicated `htp-w1c8e-db` container and enables the wire-2 validator. Set `OWNER_ID` (an account added with `HTP_STACK=htp-w1c8e scripts/platform/stack.sh person <uuid> <subject>`) and `WORKER_TOKEN_SHA256`. Do not run the SQL against another database.
* `crawl.sh URL RESOURCES OUT` submits to a running local SEOsmith and checks downloaded bytes, admission summary and local DB receipt. It only accepts the fixture URL or the approved site and the three candidate bounds plus 3000 for the 64-3 confirmation. `crawl.sh` expects wire-2 delivery; for the wire-1 negative confirmation, submit the same 100-page/3000-resource settings and retain the producer log and terminal failed state separately. Set `REQUEST_ID` (the id of a scan that is `running` for that website in `site_scans`; `scan_row` in `run.sh` shows the SQL), `SEOSMITH_API_TOKEN`, `WEBSITE_ID`, `ADMIT`, `DB_CONTAINER=htp-w1c8e-db`, and optionally `SEO_URL` (loopback only). Preflight inspects the listening producer and API processes, rejects their proxy environment variables, and requires their ingest and data endpoints to use the dedicated loopback stack (HTP ports 3967/3969 and the data gateway on 56321). The database and producer must be dedicated test instances.
* `probe.py LOOPBACK_ENDPOINT REPORT` sends a fresh delivery for an old-receiver or disabled-validator probe. Set `HTP_INGEST_TOKEN` to the dedicated local test worker token and `DELIVERY_ID` to the id of a running scan for the report's website. Verify the response and database row count separately (`run.sh` does both for the disabled-validator probe). HTTP clients bypass ambient proxies and do not follow redirects.
* `worker_job.py SQLITE SCAN_ID` prints the producer's own record of one scan (state, delivery, starts, pages saved). It only reads.
* `measure.py REPORT [WORKER_SQLITE]` emits measured sizes, families, S01 counts, S05 omissions, the S14 omission table and gate results. A partial family passes only if it is truncated with `omitted_reason`, or has `coverage.unknown > 0` with `unknown_reasons` summing to that count. A section-level reason is required for unavailable sections; unavailable sections do not pass the families gate. S05 counts distinct page locators for direct graph `capture_omission` items with `collector_byte_limit`; truncated S05 items require the matching worker SQLite capture database and fail closed if it is missing or incomplete. The guidance maximum is 838,860 bytes. The result is specific to that report, not an R6 bound recommendation.
* `measure_report_capture.rs` measures per-page capture time using the HTML pages in a retained acceptance report; copy into the producer scratch checkout and build as an example with `local-e2e,local-cli-fixtures`. It permits only the approved site and waits one second between requests.
* `v1_manifest.rs` is an SEOsmith scratch example using the producer's unvalidated list-form builder to measure the v1 manifest even if it exceeds the wire-1 cap. Copy it into a detached scratch checkout's `examples` and build with `--features policy-wire-prototype`.

## Not covered by `run.sh`

* The old-receiver probe (a receiver built before wire-2) and the wire-1 negative confirmation: both need a second, older build, which this script does not make.
* Commit, finalize and capture timing inside the producer (`measure_report_capture.rs`), and the v1 manifest measurement (`v1_manifest.rs`): both are built inside a producer scratch checkout by hand.
