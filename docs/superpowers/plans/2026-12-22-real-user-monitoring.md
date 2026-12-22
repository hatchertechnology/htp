# Real User Monitoring Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Visitors' browsers send RUM events through the HTP API to OpenObserve (O2), and the dashboard shows them per website, hiding the pane whenever O2 is unavailable.

**Architecture:** A public ingest route on the API validates a per-website key and `Origin`, rewrites each event with the website's identity, and forwards it to O2 with a server-held token. Owner-only read routes run fixed SQL against O2 behind a circuit breaker and always answer `200` with `available: true|false`. The dashboard renders the pane only on `available: true`.

**Tech Stack:** Rust (axum 0.8, reqwest, tokio, serde_json), Postgres 17 + PostgREST, Nuxt (Vue 3, vitest), OpenObserve browser SDK (slim build, script tag), Cloudflare Zaraz for tag injection.

**Spec:** `docs/superpowers/specs/2026-12-22-real-user-monitoring-design.md`

## Global Constraints

- The repository is public. No tailnet hostnames, private IPs, account ids, tokens or secret names' values in any committed file. Deployment values live in the private manifests directory and in SOPS.
- The browser never receives an O2 address or credential.
- Every read query filters on `htp_website_id` and takes only a server-verified UUID and two server-parsed timestamps. No request text reaches SQL.
- Read routes always answer `200`; O2 error text never reaches the browser.
- No visitor IP is forwarded to O2. No field values are read from forms.
- All RUM environment variables unset means the feature is off: ingest and script routes answer `404`, read routes answer `{"available":false,"reason":"not_configured"}`, and the settings routes answer `404`.
- Limits (verbatim from the spec): body 256 KiB, 500 lines, 60 batches/minute per key with burst 120, 64 in-flight forwards, upstream timeout 5 s for ingest and 3 s for reads, breaker opens after 3 consecutive failures for 30 s, lookup cache 60 s, summary cache 60 s, date range at most 31 days.
- The API runs as one replica; in-memory limits and breakers rely on that.
- Rust: format with `rustfmt --edition 2024 <files>`. Local `cargo` runs are serialized machine-wide and can queue for a long time; CI on the pushed branch is the authoritative compile and test check.
- Thor is read-only by default. Tasks 1 and 9 change O2 (one service account) and the cluster; run them only with the owner's go-ahead at execution time, and never print a token.

## Review Focus

1. **A new website with no events.** O2 fails a query that names a column the stream does not have yet. Expected: `available: true` with zero counts and empty lists, not `unavailable` and not a breaker failure. (Task 6)
2. **O2 hangs instead of failing.** Expected: the read answers within about 3 s, the breaker counts it, and the fourth request answers immediately. (Task 3)
3. **Apex and `www`.** A site registered as `www.example.com` whose pages are also served at `example.com`. Expected: both origins accepted; `evil-example.com` and `example.com.evil.net` refused. (Task 4)
4. **A batch with one malformed line or a client-supplied `htp_website_id`.** Expected: the bad line is dropped, the rest forwarded, and the client's value overwritten. (Task 4)
5. **The breaker opens while the overview is on screen.** Expected: the pane disappears on the next load with no error text, and the rest of the page is unaffected. (Task 8)

---

### Task 1: Spike against the running O2

Settles the three risks in the spec. Nothing from this task ships except the facts it records.

**Files:**
- Modify: `docs/superpowers/specs/2026-12-22-real-user-monitoring-design.md` (new section "Verified against the running server")
- Scratch only (not committed): a local static page and a 30-line Node proxy

- [ ] **Step 1: Create the O2 service account and read its RUM token.** Follow the private server notes (`docs/thor/openobserve.md` in the thor repository, section 2) to create one account for HTP RUM, storing its token in SOPS without printing it. Then `GET /api/{org}/rumtoken` as that account (create with `POST` if absent) and store the RUM token in SOPS the same way.
- [ ] **Step 2: Send one real batch.** Serve a local page that loads `openobserve-rum-slim.js` at the newest CDN version, with `proxy` set to the local Node proxy. The proxy must do what Task 4 will do: read `o2forward`, replace the API key with the RUM token, add `htp_website_id` and `htp_country` to each line, forward to O2. Load the page, throw an error, call `console.error`, click a button, and send custom actions `form_start` and `form_submit` with context `{form:"contact", path:"/"}`.
- [ ] **Step 3: Read it back.** `POST /api/{org}/_search?type=logs` with `SELECT * FROM "_rumdata" WHERE htp_website_id = '<id>'` over the last 15 minutes.
- [ ] **Step 4: Record in the spec**, as a table: the SDK version that works; the API-key and tag parameter names the server accepts (`o2-…` or `oo-…`); the success status; the exact column names for event type, session id, view id, view URL path, LCP, INP, CLS, FCP, TTFB (with units), error message, stack, source, action type, action name, the custom context fields, browser family, and `htp_website_id` / `htp_country`; whether the SDK offers action-name masking and under which option.
- [ ] **Step 5: If the newest SDK is rejected**, step down SDK versions until one is accepted, or note the parameter renames the proxy must apply. Record which.
- [ ] **Step 6: Commit** the spec change: `git commit -m "Design: record RUM facts verified against the running server"`.

Every later task takes its column names, parameter names and SDK version from this table. Where a task below writes a name such as `view_largest_contentful_paint`, read it as "the name Task 1 recorded".

---

### Task 2: Database: key and switch per website

**Files:**
- Create: `supabase/migrations/20261222000000_website_rum.sql`
- Test: `scripts/platform/check.test.mjs` (add cases)

**Interfaces:**
- Produces:
  - Columns `public.websites.rum_key text unique`, `public.websites.rum_enabled boolean not null default false`.
  - `public.set_website_rum(p_website_id uuid, p_enabled boolean) returns table(enabled boolean, key text)`: `security invoker`, so the existing owner row policy decides; generates the key on first enable as `replace(gen_random_uuid()::text, '-', '')`; keeps the key on disable. Zero rows when the caller does not own the website. Execute granted to `authenticated`.
  - `public.rum_site(p_key text) returns table(id uuid, fqdn text)`: `security definer`, returns a row only when `rum_enabled`. Execute granted to `service_role` only; revoked from `public`, `anon`, `authenticated`.

- [ ] **Step 1: Write the failing checks** in `scripts/platform/check.test.mjs`:
  - `rum: owner enables and gets a 32-hex key`: call `set_website_rum(id,true)` as the owner; assert `enabled === true` and `/^[0-9a-f]{32}$/.test(key)`.
  - `rum: disabling keeps the key`: disable then enable; assert the key is unchanged.
  - `rum: another user gets no row`: assert an empty result for a second user.
  - `rum: site lookup is service-only`: `rum_site(key)` as `service_role` returns `{id, fqdn}`; as `anon` and as `authenticated` it is refused; for a disabled site it returns no row.
- [ ] **Step 2: Run** `scripts/platform/stack.sh test`. Expected: the four new checks fail with "function does not exist".
- [ ] **Step 3: Write the migration** to the interface above.
- [ ] **Step 4: Run** `scripts/platform/stack.sh test`. Expected: all checks pass, with one more migration applied than before.
- [ ] **Step 5: Commit**: `git commit -m "RUM: per-website key and switch"`.

---

### Task 3: O2 client and circuit breaker

**Files:**
- Create: `apps/api/src/o2.rs`
- Modify: `apps/api/src/lib.rs` (`mod o2;`)

**Interfaces:**
- Produces:
  ```rust
  pub(crate) struct Breaker { /* threshold, open_for, state behind a Mutex */ }
  impl Breaker {
      pub(crate) fn new(threshold: u32, open_for: Duration) -> Self;
      /// false while open; true when closed; true exactly once when half-open.
      pub(crate) fn allow(&self) -> bool;
      pub(crate) fn record(&self, ok: bool);
      pub(crate) fn is_open(&self) -> bool;
  }
  #[derive(Debug)] pub(crate) enum O2Error { Open, Timeout, Transport, Status(u16), Body, MissingColumn }
  #[derive(Clone)] pub(crate) struct O2Client { /* reqwest client, base url, org, tokens, Arc<Breaker> x2 */ }
  impl O2Client {
      /// None unless every HTP_RUM_* variable is set.
      pub(crate) fn from_env() -> Option<Self>;
      #[cfg(test)] pub(crate) fn for_test(base_url: &str) -> Self;
      /// POST {base}/rum/v1/{org}/rum with the RUM token; 5 s timeout; ingest breaker.
      pub(crate) async fn ingest(&self, params: &[(String, String)], user_agent: Option<&str>, body: String) -> Result<(), O2Error>;
      /// POST {base}/api/{org}/_search?type=logs; 3 s timeout; read breaker. Returns the `hits` array.
      pub(crate) async fn search(&self, sql: &str, start_us: i64, end_us: i64, size: u32) -> Result<Vec<serde_json::Value>, O2Error>;
  }
  ```
- Environment read by `from_env`: `HTP_RUM_O2_URL`, `HTP_RUM_O2_TLS_NAME` (optional), `HTP_RUM_O2_ORG`, `HTP_RUM_INGEST_TOKEN`, `HTP_RUM_QUERY_USER`, `HTP_RUM_QUERY_TOKEN`.
- `MissingColumn` is returned when O2 answers a search with an error naming an unknown field or a missing stream. It does **not** count as a breaker failure. Task 1 records the exact error text to match.
- When `HTP_RUM_O2_TLS_NAME` is set, connect to the URL's host but verify the certificate and send SNI for that name (reqwest `resolve` with the name as the request host).

- [ ] **Step 1: Write the failing tests** in `o2.rs` (`#[cfg(test)]`, a local axum server as the fake O2, following the fake-upstream tests already in `form_ingress.rs`):
  - `breaker_opens_after_three_failures`: three `record(false)`; assert `allow() == false`.
  - `breaker_half_opens_once`: `new(3, 50ms)`, open it, sleep 60 ms; assert first `allow()` true, second false; `record(true)`; assert `allow()` true.
  - `success_resets_the_count`: two failures, one success, two failures; assert still closed.
  - `search_times_out_and_counts`: fake O2 sleeps 5 s; assert `Err(Timeout)` within 4 s; after three, assert `Err(Open)` returned in under 50 ms.
  - `missing_column_is_not_a_failure`: fake O2 answers the recorded error; assert `Err(MissingColumn)` five times and `is_open() == false`.
  - `ingest_sends_token_and_user_agent`: assert the fake received the RUM token parameter, the given `User-Agent`, and no `X-Forwarded-For`.
  - `search_never_exposes_upstream_text`: fake answers `500 secret detail`; assert the error is `Status(500)` and its `Debug` output does not contain `secret`.
- [ ] **Step 2: Run** `cargo test -p htp-api --lib o2::`. Expected: fails to compile (`O2Client` not found).
- [ ] **Step 3: Implement** to the interface above.
- [ ] **Step 4: Run** the same command. Expected: 7 passed.
- [ ] **Step 5: Commit**: `git commit -m "RUM: OpenObserve client with a circuit breaker"`.

---

### Task 4: Public ingest route

**Files:**
- Create: `apps/api/src/rum_ingest.rs`
- Modify: `apps/api/src/lib.rs` (`mod rum_ingest;`, merge `rum_ingest::router()` into `root` beside `form_ingress::router()`)

**Interfaces:**
- Consumes: `o2::O2Client` (Task 3); `rum_site` RPC (Task 2), called with the API's own service token (`HTP_SERVICE_TOKEN`) against `SUPABASE_URL`, as `form_ingress.rs` calls its RPCs.
- Produces:
  ```rust
  pub fn router() -> Router;            // 404 for every path when O2Client::from_env() is None
  pub(crate) struct Site { pub id: Uuid, pub fqdn: String }
  pub(crate) fn origin_allowed(origin: &str, fqdn: &str) -> bool;
  pub(crate) struct Forward { pub params: Vec<(String, String)> }
  /// None unless the path is /rum/v1/<org>/rum. Keeps only allow-listed parameters.
  pub(crate) fn parse_forward(o2forward: &str) -> Option<Forward>;
  /// Returns the rewritten NDJSON and the number of lines kept.
  pub(crate) fn rewrite_batch(body: &str, site: &Site, country: Option<&str>) -> (String, usize);
  ```
- Routes: `POST /rum/i/{key}`, `OPTIONS /rum/i/{key}` (answers `204` with `Access-Control-Allow-Origin: <origin>`, `Access-Control-Allow-Methods: POST`, `Access-Control-Max-Age: 600` for an allowed origin).
- `origin_allowed`: the origin must be `https://` and its host must equal `fqdn`, or equal it after adding or removing one leading `www.`. Compare case-insensitively; ignore a default port.
- `rewrite_batch` sets on every kept line: the application id and `htp_website_id` to `site.id`, the service to `site.fqdn`, `htp_country` to the given country (two ASCII letters, else omitted). It removes any client-supplied `htp_*` field first.
- Metrics through the existing meter: `htp.rum.batches` (attribute `outcome` = `forwarded | dropped_rate | dropped_busy | dropped_open | dropped_track | upstream_failed`), `htp.rum.events` (count forwarded).

- [ ] **Step 1: Write the failing tests** in `rum_ingest.rs`:
  - `origin_matches_apex_and_www`: table test. Allowed: (`https://www.example.com`, `www.example.com`), (`https://example.com`, `www.example.com`), (`https://www.example.com`, `example.com`), (`https://EXAMPLE.com:443`, `example.com`). Refused: `http://example.com`, `https://evil-example.com`, `https://example.com.evil.net`, `https://a.www.example.com`, `null`, empty.
  - `forward_accepts_only_the_rum_track`: `/rum/v1/default/rum?o2source=browser&batch_time=1` is `Some`; `/rum/v1/default/replay`, `/rum/v1/default/logs`, `/api/default/_search`, `//evil/rum/v1/x/rum` are `None`.
  - `forward_drops_client_keys`: input carries `o2-api-key=abc&oo-api-key=def&x=1`; assert none of the three is in `params`.
  - `rewrite_overwrites_identity`: a line with `application.id = "attacker"` and `htp_website_id = "attacker"`; assert both equal `site.id` after.
  - `rewrite_drops_bad_lines`: three lines, the second `not json`; assert `kept == 2` and the output has two lines.
  - `rewrite_adds_country_only_when_valid`: `Some("US")` adds it; `Some("XX1")` and `None` do not.
  - Route tests with a fake data API and fake O2: `unknown_key_is_404`; `missing_origin_is_403`; `wrong_origin_is_403`; `body_over_256_kib_is_413`; `over_500_lines_is_413`; `accepted_batch_is_202_with_cors` (assert the fake O2 got the rewritten body and the response has `Access-Control-Allow-Origin` equal to the request origin and an empty body); `upstream_failure_is_still_202`; `rate_limit_drops_with_202` (121 quick posts: the fake O2 receives at most 120); `open_breaker_skips_upstream`; `lookup_is_cached` (two posts, one `rum_site` call); `feature_off_is_404`.
- [ ] **Step 2: Run** `cargo test -p htp-api --lib rum_ingest::`. Expected: fails to compile.
- [ ] **Step 3: Implement.** Token bucket per key in a `Mutex<HashMap<String, Bucket>>` (60/min, burst 120); `tokio::sync::Semaphore::new(64)` with `try_acquire`; lookup cache as a `Mutex<HashMap<String, (Instant, Option<Site>)>>` with a 60 s life and a 10,000-entry cap (clear when full). Read the country from `CF-IPCountry`.
- [ ] **Step 4: Run** the same command. Expected: all pass.
- [ ] **Step 5: Commit**: `git commit -m "RUM: public ingest route"`.

---

### Task 5: Loader script and settings routes

**Files:**
- Create: `apps/api/src/rum_script.js` (template, included with `include_str!`)
- Create: `apps/api/src/rum_settings.rs`
- Modify: `apps/api/src/rum_ingest.rs` (add `GET /rum/s/{file}`), `apps/api/src/lib.rs` (merge `rum_settings::router(websites.clone())` into `protected`), `apps/api/src/websites.rs` (add `set_rum` and `read_rum` store methods beside the GA4 ones)

**Interfaces:**
- Consumes: `set_website_rum` RPC (Task 2), called with the user's token like the GA4 binding.
- Produces:
  - `GET /rum/s/{key}.js` (public): `200 application/javascript`, `Cache-Control: public, max-age=300`, `X-Content-Type-Options: nosniff` for an enabled key; else `404`.
  - `GET /websites/{id}/rum` (owner): `{"enabled": bool, "key": string|null, "snippet": string|null}`.
  - `PUT /websites/{id}/rum` (owner), body `{"enabled": bool}`: same shape.
  - `snippet` is exactly `<script async src="{HTP_PUBLIC_API_URL}/rum/s/{key}.js"></script>`.
  - `pub(crate) fn render_script(api_base: &str, key: &str, site: &Site, sdk_version: &str) -> String`.
- The template has four placeholders (`__API__`, `__KEY__`, `__WEBSITE_ID__`, `__FQDN__`) plus the pinned SDK version constant `RUM_SDK_VERSION` from Task 1. Values are inserted with `serde_json::to_string` so they are valid JS string literals.
- The script: loads `openobserve-rum-slim.js` from the SDK CDN at `RUM_SDK_VERSION`; on load calls `init` with the options in spec section 3; then installs the `focusin` and `submit` listeners. Form label rule, in order: `form.id`, `form.name`, pathname of `form.action`, `"form-" + index`. `form_start` fires once per form per page view (a `WeakSet`).

- [ ] **Step 1: Write the failing tests** in `rum_settings.rs` and `rum_ingest.rs`:
  - `script_embeds_values_as_json_strings`: render with fqdn `a"b</script>`; assert the output contains the JSON-escaped form and does not contain `</script>` unescaped.
  - `script_has_required_options`: assert the rendered text contains `trackUserInteractions:true` (ignoring spaces), `trackResources:false`, `sessionReplaySampleRate:0`, `defaultPrivacyLevel:"mask"`, the proxy URL `…/rum/i/<key>`, and the strings `form_start` and `form_submit`.
  - `script_reads_no_field_values`: assert the template does not contain `.value`, `FormData` or `elements`.
  - `script_route_404_for_disabled_key`; `script_route_sets_cache_headers`.
  - `settings_enable_returns_snippet`: fake data API returns `{enabled:true,key:"<32 hex>"}`; assert the snippet string exactly.
  - `settings_other_owner_is_404`: fake returns zero rows; assert `404`.
  - `settings_404_when_feature_off`.
- [ ] **Step 2: Add a browser check** `apps/web/tests/rum-loader.test.ts` (vitest, in the DOM environment the existing component tests use): evaluate the rendered script with a stub `window.O2_RUM = {init: vi.fn(), addAction: vi.fn()}` and the CDN load short-circuited. Assert: focusing an input in `<form id="contact">` calls `addAction("form_start", {form:"contact", path:"/"})` once even after a second focus; dispatching `submit` calls `addAction("form_submit", …)`; a form with no id or name and `action="/send"` is labelled `/send`; a form with none of the three is labelled `form-0`.
- [ ] **Step 3: Run** `cargo test -p htp-api --lib rum_` and `npm --prefix apps/web test -- rum-loader`. Expected: fail.
- [ ] **Step 4: Implement.**
- [ ] **Step 5: Run** both commands. Expected: pass.
- [ ] **Step 6: Commit**: `git commit -m "RUM: loader script and per-website settings"`.

---

### Task 6: Read routes

**Files:**
- Create: `apps/api/src/rum_read.rs`
- Modify: `apps/api/src/lib.rs` (merge `rum_read::router(websites.clone())` into `protected`)

**Interfaces:**
- Consumes: `O2Client::search` (Task 3); `WebsiteStore` ownership read and `read_rum` (Task 5).
- Produces, all `GET`, owner only, query `from` and `to` (RFC 3339; default the last 7 days; `400` if unparseable, reversed, or more than 31 days apart):
  - `/websites/{id}/rum/summary` → `{available:true, views, sessions, vitals:{lcp_ms, inp_ms, cls, fcp_ms, ttfb_ms} (p75, null when no samples), errors, daily:[{date, views, lcp_ms}]}`
  - `/websites/{id}/rum/pages` → `{available:true, pages:[{path, views, lcp_ms, inp_ms, cls}]}` (top 25 by views)
  - `/websites/{id}/rum/errors` → `{available:true, groups:[{message, count, pages, last_seen}], recent:[{time, message, stack, source, path, browser}]}` (25 groups, 50 recent; `message` cut at 500 characters, `stack` at 8,000)
  - `/websites/{id}/rum/forms` → `{available:true, forms:[{form, path, started, submitted, rate}]}` (`rate` = submitted / started, null when started is 0)
  - Otherwise `{available:false, reason:"not_configured"|"disabled"|"unavailable"}`.
- `pub(crate) mod sql` with one function per query taking `(website: Uuid)` and returning a `String`. The website id is formatted from the `Uuid` type only. Times go in the search body, not the SQL.
- Unit conversion to milliseconds uses the units Task 1 recorded.
- Order of checks in every handler: feature configured → ownership (existing `404` for a website the user cannot see) → `rum_enabled` → query.
- `Err(MissingColumn)` maps to `available: true` with zeros and empty lists. Every other error maps to `unavailable`.
- A 60 s in-memory cache keyed on `(website, route, from, to)` holds successful responses only.

- [ ] **Step 1: Write the failing tests** in `rum_read.rs` (fake data API and fake O2):
  - `sql_always_filters_on_website`: for each of the query functions assert the SQL contains `htp_website_id = '<uuid>'` and contains no `;`.
  - `summary_maps_units_to_ms`: fake returns one row with the recorded raw units; assert `lcp_ms`, `inp_ms`, `ttfb_ms` equal the expected millisecond values and `cls` is unchanged.
  - `empty_stream_is_available_with_zeros`: fake answers the missing-column error; assert `{available:true, views:0, sessions:0, errors:0, daily:[]}` and all vitals null.
  - `upstream_500_is_unavailable_200`: assert status `200`, `reason:"unavailable"`, and the body does not contain the fake's error text.
  - `open_breaker_answers_fast`: after three failures assert the fourth answers `unavailable` in under 50 ms with no call to the fake.
  - `disabled_site_says_disabled`; `feature_off_says_not_configured`.
  - `other_owner_is_404_and_never_queries_o2`.
  - `range_over_31_days_is_400`; `reversed_range_is_400`; `default_range_is_7_days` (assert the fake received `end - start` of 7 days in microseconds).
  - `forms_rate_is_null_without_starts`.
  - `errors_truncates_long_fields`.
  - `summary_is_cached_60s`: two requests, one fake call.
- [ ] **Step 2: Run** `cargo test -p htp-api --lib rum_read::`. Expected: fails to compile.
- [ ] **Step 3: Implement.** p75 uses `approx_percentile_cont(col, 0.75)`; views count rows with type `view`; sessions count distinct session ids; forms group action rows whose name is `form_start` or `form_submit` by the custom `form` and `path` context fields.
- [ ] **Step 4: Run** the same command. Expected: all pass.
- [ ] **Step 5: Commit**: `git commit -m "RUM: owner read routes with graceful unavailability"`.

---

### Task 7: Wire-up, CORS and telemetry

**Files:**
- Modify: `apps/api/src/dashboard_cors.rs` (allow the dashboard origin on `/websites/{id}/rum` and `/websites/{id}/rum/*`), `apps/api/src/telemetry.rs` (no change expected; confirm `/rum/i/{key}` and `/rum/s/{file}` appear by route template, not raw path), `docs/telemetry.md`, `README.md`
- Test: `scripts/platform/api.test.mjs`

- [ ] **Step 1: Write the failing checks** in `scripts/platform/api.test.mjs`, run with the stack and a fake O2 started by the test:
  - `rum: preflight from the dashboard origin is answered for /websites/{id}/rum/summary`.
  - `rum: enable, load the script, post a batch, read the summary`: `PUT …/rum {enabled:true}` → `GET /rum/s/<key>.js` is `200` → `POST /rum/i/<key>` with `Origin: https://<fqdn>` is `202` and the fake O2 received a line carrying the website id → `GET …/rum/summary` is `available:true`.
  - `rum: with the fake O2 stopped, summary answers 200 available:false and ingest answers 202`.
  - `rum: with HTP_RUM_* unset, summary says not_configured and /rum/i/<key> is 404`.
- [ ] **Step 2: Run** `scripts/platform/stack.sh test`. Expected: the new checks fail (preflight refused).
- [ ] **Step 3: Implement** the CORS additions and extend `stack.sh` so the API under test gets `HTP_RUM_*` pointing at the fake.
- [ ] **Step 4: Document.** `docs/telemetry.md`: the two RUM counters. `README.md`: one paragraph on the feature and the environment variables (names only).
- [ ] **Step 5: Run** `scripts/platform/stack.sh test`. Expected: all pass.
- [ ] **Step 6: Commit**: `git commit -m "RUM: dashboard CORS, stack checks and docs"`.

---

### Task 8: Dashboard

**Files:**
- Create: `apps/web/app/utils/rum-client.ts`, `apps/web/app/components/RealUserMonitoring.vue`, `apps/web/app/components/RumSettings.vue`
- Modify: `apps/web/app/pages/index.vue` (mount the pane for the selected website, passing the shared date range), `apps/web/app/pages/websites.vue` (mount the settings row per website)
- Test: `apps/web/tests/rum-client.test.ts`, `apps/web/tests/rum-pane.test.ts`, `apps/web/tests/rum-settings.test.ts`

**Interfaces:**
- Consumes: the routes of Tasks 5 and 6, through the same authenticated fetch the other evidence components use (`apps/web/app/utils/data-client.ts` is the model).
- Produces:
  ```ts
  export type RumState<T> = { kind: 'ready'; data: T } | { kind: 'hidden' }
  export function loadRum<T>(path: string, range: {from: string; to: string}, opts?: {timeoutMs?: number}): Promise<RumState<T>>
  export function vitalRating(metric: 'lcp'|'inp'|'cls'|'fcp'|'ttfb', value: number): 'good'|'needs-improvement'|'poor'
  ```
- `loadRum` returns `hidden` for `available:false` (any reason), any non-200, a network error, an unparseable body, or no answer within 4,000 ms. It never throws.
- Thresholds (good / poor): LCP 2,500 / 4,000 ms; INP 200 / 500 ms; CLS 0.1 / 0.25; FCP 1,800 / 3,000 ms; TTFB 800 / 1,800 ms.
- `RealUserMonitoring.vue` renders no DOM node at all when the summary is `hidden`. It loads summary first; pages, forms and errors load only after the summary is `ready`, and each of those sections is individually omitted when `hidden`.
- `RumSettings.vue`: a switch and, when enabled, the snippet in a read-only field with a copy button and the sentence "You are responsible for telling your visitors that this site measures page performance." The row is absent when the settings route answers `404`.

- [ ] **Step 1: Write the failing tests:**
  - `rum-client`: `available:false → hidden` for each of the three reasons; `500 → hidden`; `fetch rejects → hidden`; `no answer in 4 s → hidden` (fake timers); `available:true → ready`; `vitalRating` at each boundary (for example `vitalRating('lcp', 2500) === 'good'`, `2501 → 'needs-improvement'`, `4001 → 'poor'`).
  - `rum-pane`: with summary `hidden`, `wrapper.html()` is empty and no further request is made; with summary `ready` and errors `hidden`, the vitals render and the errors section is absent; a recent error's stack is rendered as text (mount with a stack containing `<img onerror=…>` and assert no `img` element exists); the forms table shows `41%` for 17 of 41 and a dash for a null rate.
  - `rum-settings`: toggling calls `PUT` with `{enabled:true}` and then shows the returned snippet; a `404` from `GET` renders nothing.
- [ ] **Step 2: Run** `npm --prefix apps/web test -- rum-`. Expected: fail (modules not found).
- [ ] **Step 3: Implement**, following `SiteHealthDashboard.vue` for layout and `DateRangeControl` for the range.
- [ ] **Step 4: Run** `npm --prefix apps/web test` and `npm --prefix apps/web run typecheck`. Expected: pass.
- [ ] **Step 5: Commit**: `git commit -m "RUM: overview pane and settings row"`.

---

### Task 9: Deploy and pilot

Changes the cluster and one live website. Needs the owner's go-ahead when reached. Files here are in the private manifests directory, not this repository.

**Files:**
- Modify (private): the API deployment manifest and its README; the API secret

- [ ] **Step 1: Merge** the feature branch after CI is green (owner's call) and note the image digest from the "Container images" run.
- [ ] **Step 2: Apply the migration** to the production database with `scripts/platform/migrate.sh`.
- [ ] **Step 3: Add the secret values** (`HTP_RUM_INGEST_TOKEN`, `HTP_RUM_QUERY_USER`, `HTP_RUM_QUERY_TOKEN`; the API's existing `HTP_SERVICE_TOKEN` is reused) from SOPS to the API's secret without printing them. Add the plain settings (`HTP_RUM_O2_URL` = the cluster's existing in-cluster O2 address, `HTP_RUM_O2_TLS_NAME`, `HTP_RUM_O2_ORG`, `HTP_PUBLIC_API_URL`) to the manifest. Pin the new image digest. Apply.
- [ ] **Step 4: Verify from inside the cluster** that the API pod reaches O2: the API's log shows no RUM upstream failures after one test batch, and `htp.rum.batches{outcome="forwarded"}` increments at the collector.
- [ ] **Step 5: Pilot on one website** (proposed: `www.kerryhatcher.com`). Enable RUM in the dashboard's settings. In that zone's Zaraz configuration add a Custom HTML tool containing the snippet, fired by a pageview trigger limited to that hostname (the pattern used for GA4).
- [ ] **Step 6: Verify end to end.** Load the site in a browser; confirm a `202` from `/rum/i/…`; within two minutes the overview shows the "Real users" pane with at least one view. Submit the site's form once and confirm a `form_start` and a `form_submit` in the Forms table. Run `throw new Error("rum pilot")` in the console and confirm it appears under Recent errors with a stack.
- [ ] **Step 7: Verify the breaker.** Point `HTP_RUM_O2_URL` at an unroutable address on a scratch copy of the deployment setting, or scale the cluster's route to O2 to zero for two minutes with the owner's agreement. Confirm: the overview loads at normal speed with no "Real users" pane and no error text; the settings row still works; restoring the route brings the pane back within about 30 seconds.
- [ ] **Step 8: Record** the deployment in the private README (environment names, where the account lives, how to rotate the RUM token) and update the project memory note for HTP on DigitalOcean.

## Out of scope, noted for later

- Session replay, per-resource timing, general console logs.
- An MCP tool for RUM (needs a plugin-contract minor release).
- Buffering during an O2 outage; summaries stored in Postgres.
- Signed ingest tokens against forged traffic.
- Rolling the snippet out to the remaining websites after the pilot.
