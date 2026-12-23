# Site Scans on Request and Every 48 Hours: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** HTP keeps one queue of site scans, and the Seosmith worker on Thor asks for them, runs them one at a time and sends the reports back.

**Architecture:** The queue is a Postgres table with database functions that choose, track and end scans. The HTP API exposes two user routes and three worker routes over those functions, and the existing delivery route saves a report only for a running scan. Seosmith gets one new background task that asks for work, says "still working", and reports how each scan ended. Its crawler and delivery loop stay.

**Tech Stack:** Postgres 17 + PostgREST (tests on PGlite, `node --test`), Rust (HTP: axum 0.8; Seosmith: Rust 1.98.1, sqlx/SQLite, reqwest), Nuxt/Vue 3 (vitest).

**Spec:** `docs/superpowers/specs/2026-12-22-seosmith-scan-queue-design.md`

**Repositories:** `htp` (Tasks 1–5, 9, 10), `seosmith` (Tasks 6–8, from a worktree of `origin/main`, not the local checkout's branch), `htp-claude` (one file in Task 4).

## Global Constraints

- Limits sent with each scan: start `https://<site>/`, `max_pages` 300, `max_resources` 1000, `max_duration_seconds` 3600, `delay_ms` 1000, `check_external_links` false. `binding_generation` is always 1.
- Size failures: `report_byte_limit`, `policy_manifest_limit`, `evidence_extension_limit`, `policy_extension_limit`, `htp_report_limit`, `report_upload_timeout`. The next scan halves pages and files, never under 50 and 100, and later scans keep the lower numbers.
- Times: due after 48 hours (6 after a failure); a request is refused within 1 hour of a successful scan; a running scan is stale after 5 minutes without a report; idle ask every 30 s, back-off to 5 minutes; "still working" every 60 s; dashboard poll 15 s.
- One active scan per site and one running scan in total, enforced by partial unique indexes.
- Fifth start of the same scan fails it with `too_many_attempts`, in Seosmith and in HTP.
- Database functions: `security definer`, `set search_path=''`, all rights revoked from `public, anon, authenticated, service_role`, then granted to one role.
- Error codes are fixed words. No URL, page content or token in scan status or logs.
- With `HTP_SCANS_URL` unset, Seosmith behaves as it does today.
- `seosmith_bindings`, `commit_seosmith_audit` and the `/integrations/seosmith/audits` route are not changed.
- The repositories are public: no private hostnames, addresses, account ids or tokens in any commit, PR or issue.
- Merging, pushing to Thor, the production migration and each deployment need the owner's approval (Task 10).

## Decisions this plan adds

- **24 hours of failed delivery** is counted as 30 failed attempts. With the existing back-off (30 s doubling to 1 hour) that is about 24 hours of trying. Time when Thor is off does not count.
- **A renamed site is a new site.** Scan history, limits and the 1-hour rule look only at scans of the current address, so the new address is scanned soon and with full limits.
- **An error code HTP does not know** is stored as `scan_error`, so a newer Seosmith cannot get stuck reporting it.
- **Never-scanned sites are the most overdue**, then the earliest due time.

## Review Focus

1. **A site that only redirects elsewhere** (`example.com` to `www.example.com`). Expected: `failed` with `site_unreachable`, and the dashboard text says a redirect may be the reason. (Tasks 1, 2, 5)
2. **Thor is off for more than a day with an unsent report.** Expected: the report is sent on return, not discarded at the first failed attempt. (Task 7)
3. **HTP's gateway answers a worker request with an HTML page and status 200.** Expected: the worker treats it as an error and backs off. It neither stops the current scan nor exits. (Task 8)
4. **A site is renamed right after a good scan.** Expected: the new address can be requested at once. (Task 1)
5. **The user switches websites while a scan is being polled.** Expected: the first site's status never appears under the second. (Task 5)

## Files

| File | Responsibility |
|---|---|
| `supabase/migrations/20261223000000_site_scans.sql` | Tables, functions, rename trigger, new commit rule |
| `supabase/rollbacks/20261223000000_site_scans_disable.sql` | Disables every worker row; keeps data |
| `supabase/tests/site-scans.test.mjs` | Database tests |
| `apps/api/src/worker_auth.rs` | Service key gate and bounded credential lookup, shared by both worker modules |
| `apps/api/src/site_scans.rs`, `site_scans_tests.rs` | User and worker routes |
| `apps/web/shared/utils/site-scans.ts` | Types, response check, state text |
| `apps/web/app/composables/useSiteScans.ts`, `components/SiteScanPanel.vue` | Loading, polling, display |
| `seosmith/src/scans.rs`, `tests/scans.rs` | Scan client and task |

---

### Task 1: The queue in the database

**Files:**
- Create: `supabase/migrations/20261223000000_site_scans.sql`, `supabase/rollbacks/20261223000000_site_scans_disable.sql`
- Test: `supabase/tests/site-scans.test.mjs`

**Interfaces:**
- Produces, granted to `authenticated` (both return SQL `null` unless the caller owns the site and is not anonymous):
  - `request_site_scan(p_website_id uuid) returns jsonb`: `{"outcome":"created"|"active"|"too_soon","available_at":<ts|null>,"scan":<status>}`
  - `site_scan_status(p_website_id uuid) returns jsonb`, the `<status>` object:

```json
{"active": {"id":"…","state":"waiting|scanning|paused","reason":"requested|scheduled","requested_at":"…","started_at":null,"ahead":2},
 "last": {"id":"…","state":"done|failed","finished_at":"…","error":null,"report_saved":true},
 "next_automatic_at": null, "can_request_at": null, "scanner_offline": false}
```

- Produces, granted to `service_role` (unknown token raises `invalid_worker`, SQLSTATE 42501):
  - `claim_site_scan(p_token text) returns jsonb`: null, or exactly Seosmith's `CrawlRequest`: `request_id, website_id, binding_generation, url, max_pages, max_resources, max_duration_seconds, delay_ms, check_external_links`
  - `report_site_scan(p_token text, p_id uuid) returns jsonb`: `{"continue": true|false}`
  - `fail_site_scan(p_token text, p_id uuid, p_code text) returns jsonb`: `{"ok": true}`
- Tables as in the spec. `service_role` gets `select, insert, update` on `seosmith_workers` and `select` on `site_scans`. RLS on, no policies.

Status rules: `active`, `last` and `next_automatic_at` use the site's current `fqdn`. `next_automatic_at` is null while a scan is active. `ahead` counts older waiting scans plus any running scan. `paused` is `running` with `last_report_at` over 5 minutes old. `scanner_offline` is true when no enabled worker was seen for 10 minutes (longer than the 5-minute back-off).

- [ ] **Step 1: Write the failing tests**

Copy `boot()`, `as` and `signedIn` from `s14-wire2.test.mjs` (whole migration chain). Seed two users, sites `a.example`, `b.example` (owner 1) and `c.example` (owner 2), and one worker with `token_sha256 = hash(TOKEN)`. Move time by updating stored timestamps as superuser. Each line is one test:

```js
test('owner gets created then active with the same id; other user and anonymous get null')
// outcome 'created' → 'active'; scan.active.id equal; select count(*) from site_scans = 1
test('clients cannot read the tables or call worker functions')              // 42501 for anon and authenticated
test('claim returns exactly the CrawlRequest fields and limits')
assert.deepEqual(claimed, { request_id: id, website_id: A, binding_generation: 1, url: 'https://a.example/',
  max_pages: 300, max_resources: 1000, max_duration_seconds: 3600, delay_ms: 1000, check_external_links: false })
test('requested scans run oldest first, before overdue sites; never-scanned sites come before overdue ones')
test('a second claim gets null while the first scan is reporting')
test('the indexes refuse two active scans of a site and two running scans')  // 23505 on direct insert as superuser
test('48 hours: finished 47h59m ago is not due, 48h01m is')
test('6 hours after a failed scan: 5h59m not due, 6h01m due')
test('1 hour: 59m after done is too_soon with available_at = finished_at + 1h; 61m creates; after failed creates at once')
test('stale scan is handed out again with the same id and attempts 2')       // last_report_at 5m01s ago; 4m59s gives null
test('fifth hand-out fails the scan and gives the next site')                // attempts = 4 and stale → too_many_attempts
test('each size failure halves both limits; they stay low; floors 50 and 100') // 300/1000 → 150/500 → 75/250 → 50/125 → 50/100
test('report: running true; ended, unknown and deleted scans false')
test('disabled worker: claim null, report false, scan failed stopped_by_operator')
test('fail: known code stored; unknown code stored as scan_error; ended scan unchanged; unknown token refused')
test('rename fails the active scan with site_changed; new address can be requested at once with 300/1000')
test('delete removes the site scans')
test('status: waiting ahead count, scanning, paused, done with next at +48h, failed with next at +6h, scanner_offline')
```

- [ ] **Step 2: Run them**

Run: `node --test supabase/tests/site-scans.test.mjs`
Expected: FAIL, `relation "public.seosmith_workers" does not exist`

- [ ] **Step 3: Write the migration**

`request_site_scan` and `claim_site_scan` both start with `perform pg_advisory_xact_lock(hashtextextended('site_scans',0))`. `claim_site_scan` then does, in this order:

1. Find the worker by token hash, set `last_seen_at=now()`. Return null if disabled.
2. If a scan is `running`: return null when `last_report_at` is under 5 minutes old. Otherwise, with `attempts >= 4`, mark it failed (`too_many_attempts`) and continue to 3; else add 1 to `attempts`, set `last_report_at=now()` and return it with its stored limits.
3. Take the oldest `waiting` scan (`requested_at, id`).
4. Else take the due site with the lowest due time (`-infinity` when never scanned, then `fqdn, id`) and insert a `scheduled` scan.
5. Set `state='running', started_at=now(), last_report_at=now(), attempts=1` and return `limits || ids and url`.

Limits come from a private helper `site_scan_limits(p_website_id uuid, p_fqdn text) returns jsonb`: the defaults, lowered to the last ended scan's numbers for that address, halved with integer division when that scan failed on size. Compute them when the scan row is created.

`fail_site_scan` accepts Seosmith's codes (`crawl_internal_error`, `population_mismatch`, `generation_invariant`, `store_error`, `adapter_deadline_exceeded`, the size codes, `htp_delivery_conflict`, `htp_semantic_mismatch`, `htp_delivery_expired`, `too_many_attempts`, `report_unavailable`, `invalid_scan_request`, `stopped_by_operator`). `site_unreachable`, `site_changed` and `scan_error` are set only by the database.

The rename trigger follows `pause_forms_on_website_rename` in `20261122000600_forms_rename_safety.sql`. The rollback file is one statement: `update public.seosmith_workers set enabled=false;`.

- [ ] **Step 4: Run them**

Run: `node --test supabase/tests/site-scans.test.mjs`
Expected: PASS

- [ ] **Step 5: Check simultaneous claims on real Postgres**

PGlite has one connection, so add this test to `scripts/platform/check.test.mjs`, beside the `rum:` tests: enable a worker, request a scan, send 8 `claim_site_scan` calls with `Promise.all` using `service()`; exactly one body is non-null and `select count(*) from site_scans where state='running'` is 1. Delete the test's worker and scans at the end.

Run: `scripts/platform/stack.sh up && scripts/platform/stack.sh check; scripts/platform/stack.sh down`
Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add supabase scripts/platform/check.test.mjs
git commit -m "feat: site scan queue in the database"
```

---

### Task 2: Save a report only for a running scan

**Files:**
- Modify: `supabase/migrations/20261223000000_site_scans.sql` (add the new `commit_seosmith_audit_v4`)
- Modify: `supabase/tests/s14-wire2.test.mjs`, and `supabase/tests/audit-event-queue.test.mjs` if it commits schema-4 reports on the full chain
- Test: `supabase/tests/site-scans.test.mjs`

**Interfaces:**
- Consumes: Task 1 tables.
- Produces: `commit_seosmith_audit_v4` with the same six parameters and the same receipt. New messages: `scan_not_active` (55000) and `scan_mismatch` (22023). `invalid_binding_or_report` is no longer raised.

`seosmith-schema4.test.mjs` and `seosmith-schema4-evidence.test.mjs` stop at migration `20261211000000`, so they do not change.

- [ ] **Step 1: Write the failing tests**

Build reports with the `build()` helper from `s14-wire2.test.mjs`, using the claimed scan's `request_id`, site and URL, with the wire-2 validator enabled.

```js
test('a report for the running scan is saved and the scan is done in one step')   // audits.generation = 1
test('the same report again returns the same receipt, also after the worker is disabled')
test('different bytes for a saved scan raise delivery_conflict')
test('unknown, waiting and ended scans raise scan_not_active and save nothing')
test('another website_id, host, request_id or binding_generation 2 raises scan_mismatch and leaves the scan running')
test('disabled worker with an unsaved report raises invalid_worker')
test("outcome 'failed' saves the report and fails the scan with site_unreachable")
test('no page with status 200-299 fails the scan with site_unreachable')          // one page, status 301
test('a 200 stylesheet does not count as a page that answered')                   // is_resource: true
test("outcome 'partial' with one 200 page is done")
```

- [ ] **Step 2: Run them**

Run: `node --test supabase/tests/site-scans.test.mjs`
Expected: the new tests FAIL with `invalid_worker` (the function still reads `seosmith_bindings`)

- [ ] **Step 3: Replace the function**

Keep the current order: size and digest checks, worker by token, advisory lock on the delivery id, replay receipt (`sha256` and `summary_sha256` only), enabled check. Then lock in the order **website `for share`, scan `for update`**. A rename locks the website first, so the other order can deadlock. Check the scan state after taking the lock. Keep the revoke and grant lines.

- [ ] **Step 4: Update the older tests**

In `s14-wire2.test.mjs`, replace the `seosmith_bindings` seed with one worker, and add a helper `running(db, id, websiteId)` that ends any running scan and inserts a running one for the delivery id. Tests that expected `invalid_binding_or_report` now expect `scan_mismatch`. Do not weaken any other assertion.

- [ ] **Step 5: Run all database tests**

Run: `node --test supabase/tests/*.test.mjs`
Expected: PASS. Compare with a run on `main` first; report by name anything that already fails there.

- [ ] **Step 6: Commit** `feat: accept reports only for a running site scan`

---

### Task 3: API routes

**Files:**
- Create: `apps/api/src/worker_auth.rs`, `apps/api/src/site_scans.rs`, `apps/api/src/site_scans_tests.rs`
- Modify: `apps/api/src/s14_worker.rs`, `apps/api/src/s14_worker/tests.rs`, `apps/api/src/websites.rs`, `apps/api/src/lib.rs`, `apps/api/src/dashboard_cors.rs`

**Interfaces:**
- Consumes: Task 1 functions, Task 2 messages.
- Produces:
  - `WorkerAuth::from_env(store: WebsiteStore) -> Arc<WorkerAuth>` and `async fn check(&self, headers: &HeaderMap, timeout: Duration) -> Result<(&str, String), Response>` (service key, worker token). It holds the gate (`HTP_S14_ADMISSION` and the service key) and the 4 lookup slots, so both worker modules share one limit.
  - `WebsiteStore::seosmith_worker_exists(service_key, token_sha256, timeout)`, replacing `seosmith_binding_exists`; reads `/seosmith_workers?select=id`.
  - `WebsiteStore::scan_rpc(&self, service_key: &str, name: &str, body: &Value) -> Result<Value, CommitV4Error>`, 10 s timeout.
  - `site_scans::router(store) -> Router` (protected) and `site_scans::worker_router(store, auth) -> Router`.

| Route | Answers |
|---|---|
| `POST /websites/{id}/scans` | 202 `created`, 200 `active`, 429 `too_soon` with `Retry-After` seconds; body is the function's JSON plus `"error":"This site was scanned less than an hour ago."` on 429; 404 when null |
| `GET /websites/{id}/scans` | 200 status, 404 when null |
| `POST /integrations/seosmith/scans/claim` | 200 with the request, 204 when null |
| `POST …/scans/{id}/report` | 200 `{"continue":bool}` |
| `POST …/scans/{id}/fail` with `{"code":"…"}` | 200 `{"ok":true}`; 400 unless the code matches `^[a-z0-9_]{1,64}$` |

Worker routes answer credentials as the delivery route does now: closed gate 503, missing or short bearer 401, unknown credential 403 `invalid_worker`, no free slot 503 `busy`, upstream failure 503. All answers carry `Cache-Control: no-store`.

- [ ] **Step 1: Write the failing tests**

In `site_scans_tests.rs`, with a stand-in data API as in `s14_worker/tests.rs`:

```rust
async fn request_maps_created_active_and_too_soon()        // 202, 200, 429 + Retry-After between 1 and 3600
async fn null_from_the_database_is_404_for_both_user_routes()
async fn user_routes_send_the_callers_token_never_the_service_key()
async fn claim_is_200_with_the_exact_body_or_204()
async fn report_and_fail_pass_the_path_id_and_code()
async fn malformed_code_is_400_without_an_upstream_call()
async fn unknown_credential_is_403_after_one_lookup_and_no_rpc()
async fn closed_gate_is_503_without_a_lookup()
async fn a_worker_credential_is_refused_on_user_routes()   // through htp_api's full router: 401
```

In `s14_worker/tests.rs`, point the stand-in at `/rest/v1/seosmith_workers` and add:

```rust
async fn scan_not_active_is_409_and_scan_mismatch_is_422()
// {"error":"scan_not_active"} and {"error":"semantic_mismatch","stage":"scan"}
```

In `dashboard_cors.rs`, add to the route table: `scans` allows `GET, POST` for a 36-character id; `scans/x` and the worker paths are not covered.

- [ ] **Step 2: Run them**

Run: `cargo test --locked -p htp-api site_scans; cargo test --locked -p htp-api s14_worker; cargo test --locked -p htp-api dashboard_cors`
Expected: FAIL (module missing, then the new assertions)

- [ ] **Step 3: Implement.** Move the gate, `bearer`, `hex_sha256` and the lookup out of `s14_worker.rs` into `worker_auth.rs` without changing their answers. Add `CommitV4Error::ScanNotActive` and `ScanMismatch`. In `lib.rs`, build `WorkerAuth` once, merge `worker_router` beside `s14_policy_ingest` and `router` into `protected`.

- [ ] **Step 4: Run everything**

Run: `cargo test --locked -p htp-api && cargo clippy --locked -p htp-api --all-targets -- -D warnings && cargo fmt --all --check`
Expected: PASS

- [ ] **Step 5: Commit** `feat: scan request and worker routes`

---

### Task 4: Agent tools and contract

**Files:**
- Modify: `apps/api/src/mcp.rs`, `apps/api/src/mcp_parity_tests.rs`, `apps/api/tests/auth.rs` (tool lists at 168 and 1670), `docs/mcp-seo.md`, `docs/seosmith.md`, `docs/plugin-contract/README.md`
- Create: `docs/plugin-contract/v1.5/{README.md,site-scans.json,conformance.json}`, `scripts/{site-scan-contract.mjs,site-scan-contract.test.mjs,check-site-scan-contract.mjs}`
- Modify (repository `htp-claude`, own branch): `plugins/htp/skills/seosmith-operations/SKILL.md`

**Interfaces:**
- Consumes: Task 3 user routes, through `management_call` (merge `site_scans::router` into the MCP `management` router).
- Produces: `request_website_scan {website_id}` (not read-only, not destructive, idempotent) and `get_website_scan {website_id}` (read-only). Results are the route bodies.

- [ ] **Step 1: Write the failing tests**

```rust
async fn request_website_scan_returns_the_route_body_and_status()  // created; too_soon is is_error with status 429 and available_at
async fn get_website_scan_of_another_owner_is_an_error_with_404()
```

Add both names to the tool lists. Copy the structure of `parity-read-contract.test.mjs`: the contract test checks tool names, inputs, annotations and that no file under `v1`–`v1.4` changed.

- [ ] **Step 2: Run them**

Run: `cargo test --locked -p htp-api mcp; cargo test --locked -p htp-api --test auth; node --test scripts/*contract*.test.mjs`
Expected: FAIL (tools and v1.5 files missing)

- [ ] **Step 3: Implement.** `get_website_scan`'s description says that `paused` and `scanner_offline` mean the scan continues by itself and must not be requested again. Update the server instructions text with both tools. In `docs/seosmith.md`, replace the per-website credential setup for schema 4 with the worker row and queue. In the plugin skill, replace "HTP-authorized orchestration" with these two tools, keep local mode, and remove the statement that HTP cannot start a scan.

- [ ] **Step 4: Run them**

Run: the Step 2 commands, then each `node scripts/check-*contract*.mjs`
Expected: PASS

- [ ] **Step 5: Commit** in both repositories: `feat: scan request and status tools`

---

### Task 5: Dashboard

**Files:**
- Create: `apps/web/shared/utils/site-scans.ts`, `apps/web/app/composables/useSiteScans.ts`, `apps/web/app/components/SiteScanPanel.vue`
- Modify: `apps/web/app/components/SeosmithDashboard.vue` (panel under the section heading; empty-state text), `apps/web/shared/utils/workspace-owner-client.ts`
- Test: `apps/web/tests/site-scans.test.ts`, `apps/web/tests/site-scan-panel.test.ts`, `apps/web/tests/workspace-owner-client.test.ts`

**Interfaces:**
- Consumes: the `<status>` object from Task 1 and the Task 3 user routes.
- Produces: `type ScanStatus`; `isScanStatus(value: unknown): value is ScanStatus`; `scanMessage(status: ScanStatus, now: Date): string | null`; `useSiteScans(onDone: () => void)` returning `{ status, busy, error, scanNow }`.

- [ ] **Step 1: Write the failing tests**

```ts
// scanMessage, exact text
'Scanning now. Started 4 minutes ago.'
'Waiting. This scan is next.'            // ahead 0
'Waiting. 1 scan is ahead of this one.'  // ahead 1
'Waiting. 2 scans are ahead of this one.'
'Waiting. The scanner is offline. The scan will start by itself.'   // waiting + scanner_offline
'Paused. The scanner is offline. It will continue by itself.'
// last scan failed, prefix 'Last scan failed: '
size codes          'the site has too many pages for one report. It will be tried again with fewer pages.'
'site_unreachable'  'the site could not be read. It may be down, redirect to another address or block scanners.'
'site_changed'      'the site’s address changed during the scan.'
'stopped_by_operator' 'the scanner was stopped.'
'too_many_attempts' 'the scanner could not finish this site.'
'htp_*', 'report_unavailable' 'the report could not be saved.'
anything else       'something went wrong in the scanner.'
```

Panel and composable tests, with fake timers:

```ts
'Scan now is disabled while a scan is active and before can_request_at'
'polls every 15 seconds while active and not when idle'
'calls onDone once when the active scan ends'
'a late answer for the first site is dropped after switching sites'
'a 429 shows the time the next scan is possible'
'an unreadable or 404 status hides the panel and leaves saved audits working'
```

Client test: `/api/websites/<uuid>/scans` maps for GET and POST and for no other method or suffix.

- [ ] **Step 2: Run them**

Run: `cd apps/web && npx vitest run tests/site-scans.test.ts tests/site-scan-panel.test.ts tests/workspace-owner-client.test.ts`
Expected: FAIL (files missing)

- [ ] **Step 3: Implement.** Show "Last scan: …. Next automatic scan: about …." with `formatInstant` from `local-time.ts`. Use the generation counter pattern in `useSeosmith.ts` to drop late answers. Pass `load` from `useSeosmith` as `onDone`. The empty state now reads "This site has not been scanned yet. Choose Scan now, or import a JSON report for this exact hostname." The Import button stays.

- [ ] **Step 4: Run everything**

Run: `cd apps/web && npm test && npm run typecheck && npm run build:static`
Expected: PASS

- [ ] **Step 5: Look at it.** Render the panel in a browser at desktop and phone widths in the waiting, scanning, paused, failed and done states, light and dark. Fix overlaps or clipped text.

- [ ] **Step 6: Commit** `feat: scan now button and scan status`

---

### Task 6 (seosmith): Count working time and starts

**Files:**
- Modify: `src/store.rs` (`ensure_execution_mode` adds columns, `claim_with`), `src/crawler.rs:276-345`, `src/main.rs` (`process_jobs`), `src/generation_error.rs`
- Test: `src/store.rs` unit tests, `tests/scans.rs`

**Interfaces:**
- Produces: columns `active_seconds INTEGER NOT NULL DEFAULT 0`, `starts INTEGER NOT NULL DEFAULT 0`, `scan TEXT` (null = not from HTP, `open`, `closed`); `Store::active_seconds(&self, id: &str) -> Result<u64>`; `Store::set_active_seconds(&self, id: &str, seconds: u64) -> Result<()>`; `Store::release(&self, id: &str) -> Result<()>`; `JobErrorCode::TooManyAttempts` (`too_many_attempts`).

- [ ] **Step 1: Write the failing tests**

```rust
async fn opening_an_old_database_adds_the_columns_once()             // open twice; old row reads 0, 0, null
async fn ten_hours_offline_do_not_use_the_scan_time()                // started_at 10 h ago, active 0, max 60 → not time_limit
async fn used_active_seconds_stop_the_crawl()                        // active = max_duration → stop_reason time_limit
async fn active_seconds_are_saved_with_each_page()                   // slow transport, 3 pages → stored value ≥ 1
async fn fifth_start_of_an_open_scan_fails_it()                      // 4 × (claim, recover); next claim is None, error too_many_attempts
async fn a_clean_stop_is_not_counted()                               // 10 × (claim, release) then claim is Some
async fn jobs_not_from_htp_have_no_start_limit()                     // scan null, 10 × (claim, recover) then Some
```

- [ ] **Step 2: Run them**

Run: `cargo test --locked`
Expected: FAIL (columns and methods missing)

- [ ] **Step 3: Implement.** The deadline check becomes `prior + started.elapsed() >= max_duration_seconds`, with `prior` read once at the start. Save after each page checkpoint. `claim_with` first fails queued jobs with `scan='open' AND starts>=4`, then claims and adds 1 to `starts`. `release` sets `running` back to `queued` and takes 1 off; `process_jobs` calls it where it now returns on `stopped.changed()` during a crawl.

- [ ] **Step 4: Run everything**

Run: `cargo test --locked --all-targets && cargo clippy --locked --all-targets -- -D warnings && cargo fmt --all --check && sh scripts/s15/check.sh`
Expected: PASS

- [ ] **Step 5: Commit** `feat: count active time and starts per job`

---

### Task 7 (seosmith): Scan jobs in the store and delivery

**Files:**
- Modify: `src/store.rs` (`pending`, new methods), `src/delivery.rs` (`tick`)
- Test: `src/store.rs` unit tests, `tests/scans.rs`

**Interfaces:**
- Consumes: Task 6 columns.
- Produces:
  - `enum ScanProgress { Working, Delivered, Failed(String) }`
  - `Store::submit_scan(&self, r: &CrawlRequest) -> Result<()>`; `Store::open_scan(&self) -> Result<Option<(Uuid, ScanProgress)>>`
  - `Store::close_scan(&self, id: &str) -> Result<()>`; `Store::stop_scan(&self, id: &str) -> Result<()>`; `Store::idle(&self) -> Result<bool>`
  - `pub const MAX_SCAN_DELIVERY_ATTEMPTS: i64 = 30`

Progress of an open scan: `delivered` → `Delivered`; `rejected` → `Failed(error)`; state `cancelled` → `Failed("stopped_by_operator")`; state `failed` without a report → `Failed(error)`; anything else → `Working`.

- [ ] **Step 1: Write the failing tests**

```rust
async fn progress_follows_the_job()                          // queued, running, saved unsent → Working; then each end state
async fn a_failed_outcome_with_a_report_is_working_until_sent()
async fn stop_cancels_a_crawl_and_withholds_a_saved_report() // pending() is None, open_scan() is None
async fn a_cancelled_scan_report_is_never_pending()
async fn the_same_scan_again_keeps_its_result()              // failed stays Failed; delivered is pending again; no new crawl
async fn a_delivered_scan_whose_report_was_pruned_fails_with_report_unavailable()
async fn the_same_id_with_other_limits_is_an_error()
async fn idle_is_false_with_any_queued_running_or_unsent_job()
async fn thirtieth_failed_delivery_gives_up_with_htp_delivery_expired()  // attempts 28 → pending, 29 → rejected
async fn a_two_day_old_unsent_report_is_retried_not_dropped()            // created 2 days ago, attempts 3, send fails → pending
async fn other_jobs_keep_retrying_after_thirty_attempts()                // scan null
```

- [ ] **Step 2: Run them.** Run: `cargo test --locked scan`. Expected: FAIL (methods missing)
- [ ] **Step 3: Implement.** `submit_scan` shares the insert with `submit_mode`. `stop_scan` changes the job state, delivery state and `scan='closed'` in one transaction.
- [ ] **Step 4: Run everything** (Task 6 Step 4 command). Expected: PASS
- [ ] **Step 5: Commit** `feat: track scans that HTP owns`

---

### Task 8 (seosmith): Ask HTP for work

**Files:**
- Create: `src/scans.rs`, `tests/scans.rs` (if not yet present)
- Modify: `src/lib.rs`, `src/main.rs` (`Command::Serve`), `src/api.rs`, `tests/backend.rs:167`, `deploy/thor/README.md`, `README.md`

**Interfaces:**
- Consumes: Task 7 store methods; Task 3 worker routes.
- Produces:
  - `ScanClient::new(base: Url, token: String) -> Result<Self>` with `claim() -> Result<Option<CrawlRequest>>`, `report(id: Uuid) -> Result<bool>`, `fail(id: Uuid, code: &str) -> Result<()>`. 10 s timeout, no redirects, no proxy, answers over 16 KiB refused.
  - `struct ScanTiming { poll, heartbeat, idle, max_backoff: Duration }`, default 5 s, 60 s, 30 s, 300 s.
  - `async fn run_scans(store: Store, client: ScanClient, timing: ScanTiming, stop: watch::Receiver<bool>)`
  - `api::App` gains `scans_enabled: bool`.

The task repeats every `poll`: with an open scan, send "still working" when due, or close it when `Delivered`, or send its code and close it once HTP answers; with no open scan and `idle()`, claim. Any error doubles the wait from `idle` up to `max_backoff`; a success resets it. Errors never end the task.

- [ ] **Step 1: Write the failing tests**

Against an axum stand-in HTP that records calls, with `ScanTiming` of 10 ms steps:

```rust
async fn idle_asks_and_backs_off_on_errors_then_recovers()
async fn a_claimed_scan_is_saved_before_anything_else()            // job queued with scan 'open'
async fn no_claim_while_a_scan_or_other_job_is_unfinished()
async fn still_working_is_sent_during_a_crawl_and_until_delivery()
async fn continue_false_stops_the_scan_and_the_next_claim_follows()
async fn a_local_failure_is_reported_until_htp_answers()           // two 503s, then 200 → closed
async fn an_invalid_request_is_failed_with_invalid_scan_request()  // max_pages 0; no job created
async fn html_with_status_200_is_an_error_not_a_stop()             // for claim and for report
async fn a_restart_resumes_the_open_scan_without_a_new_claim()     // reopen the store file
async fn submit_answers_409_only_while_scans_are_enabled()         // tests/backend.rs; {"error":"queue_owned_by_htp"}
```

- [ ] **Step 2: Run them.** Run: `cargo test --locked --test scans`. Expected: FAIL (module missing)
- [ ] **Step 3: Implement.** `serve` reads optional `HTP_SCANS_URL` (the base, ending `/integrations/seosmith/scans`), checks it with `service_url` and `loopback_http_allowed`, and uses the `HTP_INGEST_TOKEN` secret. Log only the run id and the fixed code. The task stops with the same `stop` channel and is awaited with the others. The README explains the setting, the 409 and how to turn it off.
- [ ] **Step 4: Run everything** (Task 6 Step 4 command, plus `cargo test --locked --features local-e2e,local-cli-fixtures`). Expected: PASS
- [ ] **Step 5: Commit** `feat: take scans from HTP`

---

### Task 9: Both together, locally

**Files:**
- Modify: `scripts/s14-wire2-e2e/{run.sh,seed.sql,README.md}`, `scripts/s14-schema4-e2e/run.sh` (header comment only)

**Interfaces:**
- Consumes: everything above. Uses the existing local stack, API and network-free fixture producer.

- [ ] **Step 1: Seed the worker.** Replace the `seosmith_bindings` rows with one `seosmith_workers` row. Existing direct deliveries need a running scan first: add `scan_row <delivery-id> <website-id>` to `run.sh`, which ends the current running scan and inserts the next. Mark `s14-schema4-e2e` as a recorded run for migrations before `20261223000000`.
- [ ] **Step 2: Add the queue checks.** Start `seosmith serve` with `HTP_SCANS_URL` pointing at the local API and `SEOSMITH_LOCAL_FIXTURES`. Record PASS or FAIL for each:

  1. `POST /websites/{fixture}/scans` as the owner gives 202, and within 90 s `GET` shows `last.state = "done"` and `report_saved = true`; the audit history has that id.
  2. Kill the worker (`kill -9`) after it claims, start it again: the same scan ends `done` with one saved report.
  3. Disable the worker row during a scan: the scan ends `failed` with `stopped_by_operator`, and no report is saved.
  4. With a second site present and never scanned, it is scanned without a request.

- [ ] **Step 3: Run it**

Run: `scripts/s14-wire2-e2e/run.sh --seosmith <seosmith worktree>`
Expected: exit 0, no FAIL or SKIP lines

- [ ] **Step 4: Commit** `test: scan queue end to end`
- [ ] **Step 5: Whole-branch review** of both branches against the spec and the Review Focus list. Fix what it finds before asking to merge.

---

### Task 10: Rollout

Every step marked **OK** waits for the owner's approval at that moment. Site-specific commands, names and addresses stay in the private manifests and runbook.

These are the merges and later commits. Each one needs its own approval:

| Repository | What | Step |
|---|---|---|
| `htp` | merge of the feature branch | 1 |
| `seosmith` | merge of the feature branch | 4 |
| `seosmith` | commit: digest of the new image | 4 |
| `seosmith` | commit: wire-2 flag to `"true"`, with its test | 4 |
| `htp-claude` | merge of the feature branch | 5 |
| `seosmith` | commit: `HTP_SCANS_URL` | 6 |

- [ ] **Step 1 (OK): Push and open PRs** in `htp`, `seosmith` and `htp-claude`. Merge `htp` when CI is green. The other two are merged in their own steps.
- [ ] **Step 2 (OK): HTP.** First confirm that the scanner's queue is empty, unsent reports included, and that nothing new is submitted to it. This comes before the migration: from then on HTP saves a report only for a running scan, so a report still in the queue can no longer be delivered. Take a database backup. Apply the migration as the private deployment README describes. Run `notify pgrst, 'reload schema'` before the tool pod is removed. Deploy the API. Check:
  1. An owner's `GET /websites/{id}/scans` is 200.
  2. A worker route without a credential is refused.
  3. A worker route with a made-up credential of 32 characters answers 403. If it answers 503 `policy_receiver_unavailable`, the gate (`HTP_S14_ADMISSION`) or the service key is missing on the API.
  4. No worker row exists yet, so nothing runs.
- [ ] **Step 3 (OK): Register the worker.** Look once more that the scanner's queue is empty, unsent reports included. Since the migration HTP refuses an old report with 403 and it is retried; once the worker is registered they get 409 and are dropped. Then compute the SHA-256 of the existing credential on Thor without printing the credential, and insert one enabled row. Check: a claim cannot happen yet, because the worker does not ask.
- [ ] **Step 4 (OK, each merge and commit): Seosmith.** Merge the branch. Follow `deploy/thor/README.md`: confirm the queue is empty, back up its state, build and import the image, commit its digest, sync the reviewed revision with `HTP_SCANS_URL` unset. Check `/health/ready`. Then enable the wire-2 validator row in HTP. In a second commit set `SEOSMITH_POLICY_WIRE_V2` to `"true"` and update `wire2_flag_is_stated_once_and_false_until_the_rollout` in `tests/deploy_thor.rs` to expect it; sync it.
- [ ] **Step 5 (OK, each): Dashboard and plugin.** Deploy the static dashboard. Merge `htp-claude` and release the plugin. Request a scan of `www.kerryhatcher.com`. Check: it shows "Waiting. The scanner is offline. The scan will start by itself."
- [ ] **Before Step 6: Measure the margins.** HTP has 8 seconds to receive a report, 15 to check it and 28 for the whole request; the scanner gives up at 30.
  1. The upload speed from the scanner to HTP. A report near the size limit is up to 9.4 MB on the wire, so it needs about 1.2 MB/s.
  2. The time HTP needs to check and to save a report near the size limit, on a database like production.

  If a margin is thin, raise the body deadline in the API (the whole request must stay under the scanner's 30 seconds) or lower the default limits. The released migration is not edited: new default limits need a new migration that replaces `site_scan_limits`.
- [ ] **Step 6 (OK): Turn it on.** Commit `HTP_SCANS_URL` and sync. If the pilot report is not accepted within a few minutes after its crawl ends, disable the worker row and find out why. Then check live, in order:
  1. The pilot scan runs first and its report opens in the dashboard.
  2. A second site waits for it.
  3. Stop the worker during a scan: within about 5 minutes it shows "Paused". Start it: the scan finishes.
  4. An automatic scan runs with no request.
- [ ] **Step 7: Follow up the next day.** All 13 sites have a finished scan. List any `failed` scans with their codes, and check database size, API memory and the free space on the scanner's volume.

**To stop:** set `enabled=false` on the worker row. **To go back:** unset `HTP_SCANS_URL`; when no scan is active, set `SEOSMITH_POLICY_WIRE_V2` to `"false"`. This only ends the queue's scans. It does not bring back direct delivery, because HTP still refuses a report without a running scan; that needs a new migration that restores the previous `commit_seosmith_audit_v4` (from `20261211000000_s14_schema4_admission.sql`).
