# Real user monitoring through HTP: design

Date: 2026-12-22. Status: approved by the owner on 2026-12-22, with the
changes recorded under "Owner decisions".

## Intent

HTP shows how a website performs for the people who actually visit it: page
loads, Core Web Vitals, slow pages and script errors, per website. The data
comes from the visitors' browsers. HTP's existing evidence (PageSpeed, CrUX,
GA4, Search Console) is either a lab test or a 28-day aggregate from Google;
this adds first-party field data that is available within minutes.

The owner already runs OpenObserve (O2) for telemetry. O2 has a Real User
Monitoring feature with a browser SDK. HTP uses it as the store and puts
itself in front of it, in both directions.

## Goals

- A visitor's browser sends RUM events to a public HTP API endpoint. The API
  forwards them to O2. The browser never learns an O2 address or credential.
- The dashboard's overview has a "Real users" pane, read live from O2
  through the API.
- The pane lists script errors on the site's pages with enough detail to
  find them (message, stack, page, browser, when).
- The pane shows, per form on the site, how many visitors started filling it
  in and how many submitted it.
- When O2 is down, slow or unreachable, the pane is absent. Nothing on the
  page reads as an error. Everything else on the page works.
- One website's owner can never read or write another website's RUM data.

## Non-goals (this version)

- Session replay.
- General console log collection (`_rumlog`). Errors are covered by RUM
  error events (section 4), which carry the message, stack and source.
- Recording what a visitor typed. Form tracking records that a form was
  started or submitted, never a field value.
- An MCP tool or plugin-contract operation for RUM. The contract is versioned
  and a new operation is its own release.
- Buffering events while O2 is down. Events from an outage are lost.
- Any change to the O2 deployment.

## Anti-goals

- A dashboard page that shows a red error, a spinner that never ends, or a
  slow load because O2 is unwell.
- An open relay: the public endpoint must not let anyone write arbitrary rows
  into O2, or write rows for a website that has not turned the feature on.
- Storing visitor IP addresses.

## How it works today (what this builds on)

- The API is one Rust (axum) process, one replica, reachable only through a
  Cloudflare tunnel. Public routes are merged outside the auth layer in
  `apps/api/src/lib.rs`; `form_ingress.rs` is the existing example of a
  public, cross-origin, rate-limited write endpoint.
- Protected routes sit behind `auth::require_user` and use `WebsiteStore` to
  check that the signed-in user owns the website.
- The dashboard is a static Nuxt app that calls the API with the user's
  token. `apps/web/app/pages/index.vue` (the overview) hosts one component
  per evidence source, keyed on the selected website and a shared date
  range. `apps/web/app/pages/websites.vue` is the settings page.
- The cluster already has a private route to O2: the telemetry collector
  sends to it over HTTPS with a TLS server-name override. O2 is not reachable
  from the public internet.
- O2 has one organization. RUM events land in a logs-type stream named
  `_rumdata`; reads are SQL through `POST /api/{org}/_search?type=logs`.

## Approaches considered

1. **Live queries with a circuit breaker (chosen by the owner).** Each pane
   load makes the API query O2. A breaker in the API stops calling O2 after
   repeated failures and reports "unavailable", and the dashboard then leaves
   the pane out. Simple, no second copy of the data, full detail. The pane
   depends on a home server being up.
2. **Hourly summaries in HTP's database.** A scheduled job copies aggregates
   into Postgres; the dashboard reads only those. Survives outages, but data
   is up to an hour old and there is no drill-down. More moving parts.
3. **Summaries plus live drill-down.** Both of the above. Most work.

The owner picked 1: missing functionality is acceptable, a broken-looking
page is not.

## Design

### 1. Website settings

Two new columns on `public.websites`, in a new migration:

- `rum_key text unique`: a random public identifier (32 lowercase hex
  characters), generated when RUM is first enabled. It appears in the page
  snippet. It is not a secret; it only names the website.
- `rum_enabled boolean not null default false`.

Protected API routes, owner only:

- `PUT /websites/{id}/rum` with `{"enabled": true|false}`. Enabling creates
  the key if absent. Disabling keeps the key, so re-enabling does not need a
  new snippet.
- `GET /websites/{id}/rum` returns `{enabled, key, snippet}`; `snippet` is the
  HTML to put on the site (section 3).

### 2. Ingest: browser to HTP to O2

Public route, outside the auth layer:

    POST    /rum/i/{rum_key}?o2forward=<encoded path and query>
    OPTIONS /rum/i/{rum_key}

The SDK's `proxy` option is set to `https://<api host>/rum/i/<rum_key>`. With
a string proxy the SDK posts there and puts the upstream path and its own
query parameters, URL-encoded, in `o2forward`.

For each request the API:

1. Looks up the website by `rum_key`. Unknown key, or `rum_enabled` false:
   `404`. The lookup is cached in memory for 60 seconds, including misses.
2. Checks `Origin`. Its host must equal the website's FQDN, or the FQDN with
   or without a leading `www.`. Otherwise `403`. A request with no `Origin`
   is refused.
3. Applies limits (below). Over a limit: `202` and the batch is dropped.
4. Parses `o2forward`. The path must match `/rum/v1/<org>/rum`. Any other
   track (`logs`, `replay`) gets `202` and is dropped. From the forwarded
   query the API keeps only an allow-list of parameters the server needs
   (source, request id, origin, origin version, batch time, API kind) and
   discards the rest, including any API key the browser sent.
5. Reads the body: at most 256 KiB, newline-delimited JSON, at most 500
   lines. Larger: `413`. Each line must parse as a JSON object; lines that do
   not are dropped. On every kept line the API overwrites the application id
   with the website's id, sets the service to the website's FQDN, and adds
   `htp_website_id` (the same id) and `htp_country` (from Cloudflare's
   `CF-IPCountry` header, when present). The client cannot choose these.
6. Posts the rewritten batch to O2 at `/rum/v1/{configured org}/rum` with the
   server-held RUM token and the browser's `User-Agent`. It does not forward
   the visitor's IP address in any header.
7. Answers the browser `202` with an empty body and
   `Access-Control-Allow-Origin: <the request's origin>`, whether or not O2
   accepted the batch. The SDK retries on 5xx and 429; a retry storm against
   a server that is down helps nobody.

Limits, all in memory (the API runs one replica):

- A token bucket per `rum_key`: 60 batches per minute, burst 120.
- A global semaphore of 64 in-flight forwards; when full, drop.
- Upstream timeout 5 seconds.
- The ingest path has its own circuit breaker (same rule as section 4). While
  it is open the API answers `202` without calling O2.

Counters are exported through the existing telemetry: batches accepted,
dropped (by reason), events forwarded, upstream failures, breaker state.

### 3. The page snippet

The snippet is one tag:

    <script async src="https://<api host>/rum/s/<rum_key>.js"></script>

`GET /rum/s/{rum_key}.js` is a public route. For an enabled key it returns a
small script (`Cache-Control: public, max-age=300`); otherwise `404`. Serving
the script from HTP means settings can change without touching the site. The
script loads the SDK's slim build (no replay recorder) from the SDK's CDN at
a pinned version and calls init with:

- `proxy`: the ingest URL for this website
- `clientToken`: the literal `htp` (the SDK requires a value; the API ignores it)
- `applicationId`: the website id (the API overwrites it anyway)
- `site`: the API host; `service`: the FQDN
- `sessionSampleRate: 100`, `sessionReplaySampleRate: 0`
- `trackResources: false`, `trackLongTasks: true`, `trackUserInteractions: true`
  (per-resource events are most of the volume and the pane does not use them)
- `defaultPrivacyLevel: "mask"`, and action names masked if the SDK offers it

The SDK reports uncaught exceptions, unhandled promise rejections and
`console.error` calls as error events without further setup.

**Form tracking.** After init the script adds two document-level listeners:

- `focusin` inside a `<form>`: the first time per form per page view, send
  the custom action `form_start`.
- `submit`: send the custom action `form_submit`.

Both carry `{form: <label>, path: <location.pathname>}`, where the label is
the form's `id`, else its `name`, else the path of its `action`, else
`form-<index on the page>`. No field names and no values are read. Click
tracking alone would miss submits made with the Enter key and cannot tell
"started" from "submitted", which is why the two explicit actions exist.

How the snippet reaches the site is the owner's choice per website: pasted
into the site's HTML, or injected at the edge with a Cloudflare Zaraz custom
HTML tool scoped to that hostname (the method already used for GA4). HTP does
not install it. The dashboard shows the snippet with a copy button.

### 4. Read: dashboard to HTP to O2

Protected routes, owner only, all `GET`, all taking `from` and `to` (RFC 3339,
at most 31 days apart, default last 7 days):

- `/websites/{id}/rum/summary`: page views, sessions, p75 of LCP, INP, CLS,
  FCP and TTFB, error count, and a daily series of views and p75 LCP.
- `/websites/{id}/rum/pages`: top 25 URL paths by views, each with views and
  p75 LCP, INP and CLS.
- `/websites/{id}/rum/errors`: top 25 error messages with count, pages
  affected and last seen; and the 50 most recent error events with message,
  stack, source, page path, browser family and time.
- `/websites/{id}/rum/forms`: per form label and page path, the number of
  `form_start` and `form_submit` actions and the completion rate.

Every query is a fixed SQL template in the API. The only values placed in it
are the website id (a UUID the API has just verified the user owns) and the
two timestamps the API parsed. No text from the request reaches SQL. Every
query filters on `htp_website_id`.

Every response is `200` with one of two shapes:

    {"available": true, "enabled": true, ...data}
    {"available": false, "reason": "not_configured" | "disabled" | "unavailable"}

`unavailable` covers: breaker open, timeout, connection failure, a non-2xx
from O2, a response the API cannot parse, and a query that fails because a
column does not exist yet (O2 fails the whole query in that case; a new
website with no events has no columns). The API never passes O2's error text
to the browser.

Circuit breaker, one for reads and one for ingest, in memory:

- Read timeout 3 seconds per query.
- Closed to open after 3 consecutive failures.
- Open for 30 seconds, then half-open: one request is let through; success
  closes the breaker, failure opens it for another 30 seconds.
- While open, requests are answered `unavailable` immediately.

Summary responses are cached in memory per website and range for 60 seconds.

### 5. Dashboard

Two places.

**Overview (`index.vue`)**: a new component, `RealUserMonitoring.vue`, for the
selected website, following the page's shared date range.

- `available: true`: the pane renders (headline vitals with good / needs
  improvement / poor colouring by Google's published thresholds, the daily
  series, slowest pages, forms, top errors, and an expandable list of recent
  errors with their stacks).
- Anything else (`disabled`, `unavailable`, `not_configured`, a network
  error, or no answer within 4 seconds): the component renders nothing. No
  message, no placeholder, no promotional card.
- The request does not block the rest of the page.

**Settings (`websites.vue`)**: per website, a "Real user monitoring" row with
an Enable switch and, once enabled, the snippet with a copy button. This row
reads HTP's own database only, so it works when O2 is down. When the feature
is not configured on the server the row is absent.

A sketch of the pane:

    Real users                                   last 7 days
    LCP 2.1 s   INP 140 ms   CLS 0.04   1,204 views   3 errors
    [ daily views and p75 LCP ]
    Slowest pages          views   LCP     INP    CLS
    /pricing                 212   3.4 s   180    0.02
    Forms                  started   submitted   rate
    contact  /contact           41          17    41%
    Top errors             count   pages   last seen
    Recent errors  (expand for stack)

### 6. Configuration and deployment

API environment (all unset means the feature is off: ingest answers `404`,
reads answer `not_configured`):

- `HTP_RUM_O2_URL`: base URL of O2 as the cluster reaches it
- `HTP_RUM_O2_TLS_NAME`: TLS server name to expect, when it differs from the URL's host
- `HTP_RUM_O2_ORG`
- `HTP_RUM_INGEST_TOKEN`: the O2 RUM token
- `HTP_RUM_QUERY_USER`, `HTP_RUM_QUERY_TOKEN`: a dedicated O2 service account for search

Operator steps, outside this repository: create the service account in O2,
read its RUM token, store both in the API's secret, and allow the API's pods
to use the cluster's existing private route to O2.

### 7. Privacy

- No visitor IP is forwarded. O2 will record the API's own address for every
  event; country comes from Cloudflare.
- Inputs and text are masked by the SDK; replay is off. Clicks are recorded
  as actions; form tracking records only that a form was started or
  submitted.
- Error messages and stacks are stored as the browser reports them. A site
  that puts personal data in an error message would send it.
- The website owner is responsible for telling their visitors. The Enable
  card says so in one sentence.

### 8. Forged traffic

The key is public and the `Origin` header is the only check on a write, so
someone with a script can post invented events for a website that has the
feature on. This is true of every browser analytics tag. It is accepted for
this version: the per-key rate limit bounds the volume, the data is used for
performance trends and not for billing or security, and the owner can turn
the feature off to stop collection (within a minute, the key lookup's cache
time). Turning it on again keeps the same key, so it does not revoke one. Signed short-lived tokens are
the next step if it is ever abused.

### 9. Retention and deletion

O2 keeps `_rumdata` for its configured retention (about a year on the
owner's instance), so any 31-day range is fully covered. Deleting a website
from HTP leaves its RUM rows in O2 until retention removes them. They cannot
be read through HTP, because every read requires ownership of a website that
no longer exists.

## Risks to settle first (a spike, before the plan's main tasks)

1. **SDK and server versions.** The facts above were read from the current
   source of both projects. The running O2 is an older release and may expect
   older parameter names (`oo-api-key`, `ootags`) than the current SDK sends.
   The spike sends one real batch from the pinned SDK through a throwaway
   proxy to the real server and reads it back. If names differ, the API
   translates them in step 4 and 5 of ingest, or the SDK pin moves to a
   version the server accepts.
2. **Field names.** The exact column names for view URL path, each vital,
   error message, stack and source, and action name, type and custom context
   in `_rumdata` on the running version come out of the same spike and are
   written into the plan. The spike also records whether the pinned SDK can
   mask action names.
3. **Whether added fields survive.** Confirm `htp_website_id` and
   `htp_country` appear as columns after ingest.

## Verified against the running server (2026-12-22)

One real batch from the browser SDK went through a throwaway proxy to the
running O2 and was read back.

| Question | Answer |
|---|---|
| SDK version that works | `0.4.4` (`openobserve-rum-slim.js`), the newest |
| What the SDK posts to the proxy | `POST <proxy>?o2forward=<encoded>`, body `text/plain;charset=UTF-8`, newline-delimited JSON |
| Forwarded path | `/rum/v1/<org>/rum` |
| Forwarded parameters | `o2source`, `o2-api-key`, `o2-evp-origin-version`, `o2-evp-origin`, `o2-request-id`, `batch_time`, `_o2.api` |
| Key parameter the server accepts | `o2-api-key` (no rename needed) |
| Ingest success | `202`; a wrong token is refused with `4xx` |
| Stream | `_rumdata`, queried with `type=logs` |
| Event type | `type` = `view`, `action`, `error` |
| Ids | `session_id`, `view_id`, `application_id` |
| Page | `view_url` (full URL; there is no path column) |
| Vitals (nanoseconds) | `view_largest_contentful_paint`, `view_interaction_to_next_paint`, `view_first_contentful_paint`, `view_first_byte` |
| CLS (unitless) | `view_cumulative_layout_shift` |
| Errors | `error_message`, `error_stack`, `error_source` (`source` or `console`), `error_type`, `error_handling` |
| Actions | `action_type` (`click`, `custom`), `action_target_name` (the custom action's name) |
| Custom action context | `context_form`, `context_path` |
| Browser | `user_agent_user_agent_family`, `user_agent_os_family` |
| Added fields | `htp_website_id` and `htp_country` are stored as columns |
| Time | `_timestamp` (microseconds) |
| Click names | with `defaultPrivacyLevel: "mask"` a click is stored as `Masked Element`; no extra option is needed |
| Unknown column | HTTP `400`, JSON `code` 20004, message `unknown field ...` |
| Unknown stream | HTTP `400`, JSON `code` 20002, message `Search stream not found ...` |
| SQL | subqueries, `approx_percentile_cont`, `count(DISTINCT ...)`, `count(*) FILTER (WHERE ...)` and `date_trunc('day', to_timestamp_micros(_timestamp))` all work |

Two consequences:

- A view is stored as several rows (the SDK re-sends a view as it updates).
  Reads count `DISTINCT view_id` and take each view's `max` of a vital before
  the percentile.
- Because there is no path column, the API adds `htp_path` (the path of the
  event's `view.url`, at most 512 characters) to every line during the
  rewrite in ingest step 5. Page tables group on `htp_path`.

## Left to the builder

- Module layout inside `apps/api/src` (suggested: `rum_ingest.rs`,
  `rum_read.rs`, `o2.rs` for the client and breaker).
- The token-bucket and breaker implementations.
- Chart and table details, following the existing dashboard components.
- Test doubles for O2, following the existing API tests.

## Owner decisions (2026-12-22)

- Read path: live queries with a circuit breaker; the pane is hidden when O2
  is unavailable.
- RUM rows may stay in O2 after a website is deleted.
- The O2 service account, RUM token and cluster access are part of the plan.
- Errors on the page must be tracked. (Author's reading: RUM error events
  with stacks, shown in the pane; no general console log stream.)
- Clicks are tracked so that form fills and submits are known. (Author's
  reading: click tracking on, plus explicit `form_start` and `form_submit`
  actions.)

## Calls made by the author, shown to the owner and not overruled

- No session replay and no per-resource events.
- Country from Cloudflare's header; no change to the O2 deployment.
- Dropped batches are answered `202`, not an error.
- RUM is off per website until its owner enables it.
- The limits and timings in sections 2 and 4.
- HTP shows the snippet; it does not install it.
- A forged `Origin` is an accepted risk (section 8).
