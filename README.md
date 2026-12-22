# htp
The Hatch Tech Platform. Tool for managing client online work. 

## Workspace

```text
apps/api/       htp-api: HTTP server
apps/cli/       htp-cli: command-line HTTP client
crates/shared/  htp-shared: shared JSON response types
apps/web/       Nuxt + Nuxt UI frontend (independent npm app)
```

Both apps import `MessageResponse` from `htp-shared`. The API serializes it
as JSON, and the CLI deserializes the response into the same type.

Requires Rust 1.88 or newer (the MCP SDK's minimum supported version).

## Run the API

Run the Rust HTTP server:

```sh
cargo run -p htp-api
```

Request the endpoint from another terminal:

```sh
curl http://127.0.0.1:3000/
```

`GET /` returns HTTP `200 OK` with `Content-Type: application/json`:

```json
{"message":"hello world"}
```

## Run the CLI

With the API running, open another terminal:

```sh
cargo run -p htp-cli
```

Output:

```text
hello world
```

Choose a different endpoint or see help:

```sh
cargo run -p htp-cli -- --url http://127.0.0.1:3000/
cargo run -p htp-cli -- --help
```

The message command times out after 10 seconds and exits with a nonzero status on connection,
HTTP, or JSON errors. Errors go to stderr; the message goes to stdout.

## Development

```sh
cargo build --workspace
cargo test --workspace
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
```

Each app can also be run from its own directory with `cargo run`. All members
share the root `Cargo.lock` and `target/` directory.

## Deployment

HTP's user-facing services run on a Kubernetes cluster in a datacentre, behind
a Cloudflare tunnel. Nothing in HTP uses Supabase services.

| Part | What it is | Address |
| --- | --- | --- |
| API | This repository's `apps/api` (REST and MCP) | `https://htp-api.hatchtech.dev` |
| Data API | PostgREST and the background functions behind a small gateway | `https://htp-data.hatchtech.dev` (`/rest/v1`, `/functions/v1/<name>`) |
| Dashboard | Static build of `apps/web` on Cloudflare | `https://htp.hatchtech.dev` |
| Sign-in | An OpenID Connect identity provider | `https://id.hatchtech.dev` |
| Database | PostgreSQL 17 (managed service) | private |

Releases are container images built by `.github/workflows/images.yml` and
published to GitHub's container registry, tagged with the commit:
`ghcr.io/hatchertechnology/htp-api` and `ghcr.io/hatchertechnology/htp-functions`.
The cluster runs them by digest. The cluster manifests, secrets and the deploy
runbook are kept outside this repository.

The database needs only stock PostgreSQL. `supabase/platform/baseline.sql`
creates the roles and the `auth` helpers the migrations expect, and
`scripts/platform/migrate.sh` applies the baseline and then every migration in
`supabase/migrations/`, recording each one:

```sh
PSQL="psql <connection options>" scripts/platform/migrate.sh
# On a managed service whose admin role is not named postgres:
HTP_DB_OWNER=<admin role> PSQL="..." scripts/platform/migrate.sh
```

The `supabase/` folder keeps its name because the migrations, functions and
tests live there; it no longer implies a Supabase project.

### Run the platform locally

```sh
cargo build -p htp-api
scripts/platform/stack.sh test     # start, run every check, remove
scripts/platform/stack.sh up       # or keep it running: http://127.0.0.1:54321
scripts/platform/stack.sh down
```

The stack is a podman pod with stock PostgreSQL, PostgREST, a Caddy gateway,
the five background functions (plain Deno processes) and the scheduler. Its
checks cover the identity mapping, ownership rules, token refusals, key
replacement and the API's sign-in path. The same checks run in CI
(`.github/workflows/platform.yml`).

Verify the deployed API and call it from the CLI:

```sh
curl --fail https://htp-api.hatchtech.dev/
cargo run -p htp-cli -- --url https://htp-api.hatchtech.dev/
```

The API, the functions and the gateway send traces, metrics and logs with
OpenTelemetry when their `OTEL_*` settings are present; see
[docs/telemetry.md](docs/telemetry.md).

## MCP endpoint

The API exposes Streamable HTTP MCP at `/mcp` using the
[official Rust MCP SDK](https://github.com/modelcontextprotocol/rust-sdk).
Connect an MCP client to:

- Local: `http://127.0.0.1:3000/mcp`
- Production: `https://htp-api.hatchtech.dev/mcp`

The public endpoint requires no authentication and exposes one read-only tool,
`hello_world`, with no arguments. Its structured result is
`{"message":"hello world"}`, also included as JSON text for client compatibility.
The REST route and MCP tool share the same response function and type.

The transport is stateless and returns JSON for ordinary requests. Clients can
initialize and call `tools/list` and `tools/call` without a session ID, so
restarts do not invalidate sessions. A browser `GET /mcp` is not a tool call.

For example, call the tool with a Streamable HTTP request:

```sh
curl --fail https://htp-api.hatchtech.dev/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H 'MCP-Protocol-Version: 2025-11-25' \
  --data '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"hello_world","arguments":{}}}'
```

`MCP_ALLOWED_HOSTS` and `MCP_ALLOWED_ORIGINS` are comma-separated allowlists.
Local defaults allow loopback hosts and origins on port 3000. Requests without
an `Origin` header are supported. When adding a custom domain or browser
client, update these allowlists to include its host and origin.

## Sign-in and access

People sign in at the identity provider. Accounts are by invitation. HTP keeps
its own user id for each person: the first time a person signs in, the API
asks the data API (`ensure_user`) for the HTP user that belongs to the
provider's issuer and subject, creating it if needed. Rows are owned by that
HTP user id.

The secured routes require a **signed-in user's access token**:

| Interface | Endpoint | Operation |
| --- | --- | --- |
| REST | `GET /secured` | Return the secured greeting |
| MCP | `/mcp/secured` | Discover websites and read complete saved SEO evidence, report sources, profile changes and repository history |

The existing `GET /` and `/mcp` remain public. Authentication applies to every
request on the secured routes, including MCP initialization and tool discovery.

```sh
curl --fail https://htp-api.hatchtech.dev/secured \
  -H "Authorization: Bearer $ACCESS_TOKEN"
```

An MCP client discovers the provider from
`/.well-known/oauth-protected-resource`, registers itself there (dynamic client
registration) and sends the person through the provider's sign-in. The metadata
names the scopes the client must request, including the one that puts this API
in the token's audience.

What the API checks, in `apps/api/src/auth.rs`:

- **Signed tokens** (the dashboard): ES256 or RS256 signature against the
  provider's published keys, the provider's issuer, this API in the audience
  list, expiry and `nbf`. The token cannot select the key address. Keys are
  cached for five minutes; an unknown key id triggers a refresh at most once
  per 30 seconds.
- **Opaque tokens** (automatically registered agents): sent to the provider's
  introspection endpoint, with the same issuer, audience and expiry rules. A
  result is trusted for at most 60 seconds. The request then continues with a
  five-minute token signed by HTP's own key, because the data API accepts only
  signed tokens.
- **The granted role**, in both cases. The provider adds this API to a token's
  audience for any client that asks, so the audience is not proof of access. An
  administrator grants the role to a person; removing it ends access. A valid
  token without the role answers `403`.

Missing or invalid tokens receive `401` and a `WWW-Authenticate: Bearer`
challenge. A failed key fetch, introspection call or user lookup receives
`503`; protected handlers never run when validation fails. Protected responses
use `Cache-Control: no-store`. A signed token is not checked for revocation: it
stays valid until it expires, so the provider's access-token lifetime bounds
how long a removed role keeps working for the dashboard.

The data API applies the same rules in the database
(`supabase/platform/baseline.sql`): a provider token is mapped to its HTP user
only if it carries the granted role, a role may be named only by a token HTP
itself issued, and such a token must be signed with one of HTP's own keys.

Environment, all required when `HTP_IDENTITY_ISSUER` is set:
`HTP_IDENTITY_JWKS_URL`, `HTP_IDENTITY_AUDIENCE`, `HTP_IDENTITY_ROLE_CLAIM`,
`HTP_IDENTITY_ROLE`, `HTP_DATA_URL`, `HTP_SERVICE_TOKEN`. For opaque tokens add
`HTP_IDENTITY_INTROSPECTION_URL`, `HTP_IDENTITY_API_CLIENT_ID`,
`HTP_IDENTITY_API_CLIENT_SECRET`, `HTP_SIGNING_KEY_PEM` and `HTP_SIGNING_KID`.
`HTP_IDENTITY_SCOPES` lists the scopes named in the OAuth metadata.

## Web frontend

The Nuxt 4 and Nuxt UI 4 dashboard lives in `apps/web`. It is a static,
client-only application: there is no dashboard server. The browser signs in at
the identity provider (authorization code with PKCE), then calls the API and
the data API directly with the person's access token. It restores and renews
the session automatically.

Run it with Node.js 22.12+:

```sh
cd apps/web
npm ci
npm run dev          # http://localhost:3001
```

Defaults target the deployed API, data API and identity provider. Overrides
are public values only and are listed in `apps/web/.env.example`. Signing in
from a local address needs that address registered as a redirect at the
identity provider and allowed as an origin by the API and the data API.

Checks and the production artifact:

```sh
cd apps/web
npm run typecheck
npm test
npm run build:static     # output in .output/public
npm run static:smoke
```

Feature flags (`NUXT_PUBLIC_*`) are read when the artifact is built, not when
it is served. Production serves the artifact from Cloudflare at
`htp.hatchtech.dev`. See
[`apps/web/STATIC-DEPLOYMENT.md`](apps/web/STATIC-DEPLOYMENT.md) for the flags,
deployment and rollback.

## Website records

Open `/websites` in the frontend and sign in to add, list, rename, and delete
website records. A record contains a full domain name such as
`www.dreamcleanmacon.com`; it does not store website content. Domains are
normalized to lowercase ASCII (IDNA), and duplicate domains within one account
are rejected. URLs, paths, ports, and IP addresses are not accepted.

The authenticated REST routes are:

| Method | Route | Result |
| --- | --- | --- |
| GET | `/websites?limit=50&offset=0` | `{items, has_more}`; limit 1–100 |
| POST | `/websites` | Create from `{ "fqdn": "www.example.com" }` |
| GET | `/websites/{id}` | Read one record |
| PATCH | `/websites/{id}` | Update its `fqdn` |
| DELETE | `/websites/{id}` | Delete the record; HTTP 204 |

Send the signed-in user's access token as `Authorization: Bearer …`. Responses
contain `id` and `fqdn`. Row-level security in the database isolates records by
HTP user. The API forwards the person's token to the data API, so the database
policies also apply to API requests.

## Google Analytics (Google account OAuth)

The API and CLI can fetch a daily GA4 report for a saved website. Reports include
`activeUsers`, `sessions`, and `screenPageViews`, grouped by `date`, filtered to
that record's exact `hostName`. For example, `www.dreamcleanmacon.com` does not
include traffic to the bare domain or other subdomains. Empty reports are valid;
this integration reads existing GA4 data and does not install tracking tags.

### Connect your Google account

This checkout has a Google Cloud project named **Hatch Tech Platform**
(`vibrant-fabric-513015-m1`), with the Analytics Data API enabled and a Desktop
OAuth client named **HTP CLI**. Its downloaded client configuration is stored
privately in `.local/google-client-secret.json` (excluded from Git and Docker).
To use it from the workspace root:

```sh
cargo run -p htp-cli -- analytics --token-file .local/google-oauth.json login \
  --client-secrets .local/google-client-secret.json
```

Use the same `--token-file .local/google-oauth.json` option for subsequent report
and logout commands. Google account consent is required before reports can run.
For a separate installation, create your own OAuth client as described below.

1. In your Google Cloud project, enable the **Google Analytics Data API**.
2. Configure the Google Auth Platform consent screen for your application. If
   using an external app in testing mode, add your Google account as a test user.
3. Create an OAuth client with application type **Desktop app**, and download
   its client JSON to a private location outside this repository. A Web application
   client is not compatible with this CLI's loopback callback.
4. Ensure the Google account you sign in with has at least Viewer access to the
   GA4 property. Find its numeric property ID in Analytics Admin → Property details.
   This is different from the `G-…` measurement ID.
5. Connect from your own desktop terminal:

```sh
cargo run -p htp-cli -- analytics login \
  --client-secrets /absolute/path/to/client_secret_download.json
```

The CLI opens your system browser on Linux/macOS and also prints the sign-in URL.
Use `--no-browser` to open the URL yourself. Complete consent within ten minutes
on the same computer as the CLI. The flow uses PKCE (S256), a random checked state,
and an ephemeral `127.0.0.1` loopback listener. It requests only
`https://www.googleapis.com/auth/analytics.readonly` with offline access.

Refresh credentials are stored locally in `$XDG_CONFIG_HOME/htp/google-oauth.json`
(or `$HOME/.config/htp/google-oauth.json`), with file permissions `0600` on Unix.
They are not encrypted at rest; protect this file as a credential. Override the
location using `analytics --token-file /private/path/google-oauth.json …`.
The CLI refreshes the access token when fetching a report; neither the refresh
token nor the OAuth client secret is sent to HTP. Google testing-mode grants may
expire and require sign-in again.

### Pull a website report

Set `HTP_ACCESS_TOKEN` in your shell to your HTP access token. It must
belong to the owner of the website record. Google authorization and HTP sign-in
are separate: both are required. Then run:

```sh
cargo run -p htp-cli -- --url https://htp-api.hatchtech.dev/ \
  analytics --token-file .local/google-oauth.json report \
  --website 0466811c-c4ad-40f2-8651-ca5ee27e653c \
  --property 557292489 \
  --start-date 2026-10-01 --end-date 2026-10-27
```

The website UUID above belongs to the existing `www.dreamcleanmacon.com` record.
Property `557292489` is the GA4 property supplied for this website.
The property ID must be provided; a domain name does not identify a GA4 property.
Dates are inclusive and interpreted by Google in the property's timezone. The
range is limited to 366 days. When omitted, CLI dates default to 30 days ago
through yesterday, calculated from the current UTC date. Daily users/sessions
should not be summed to infer distinct users/sessions across the whole period.

Output is JSON on stdout, suitable for redirection to a file. Errors go to stderr
and return a nonzero exit status. The original Google report is nested under
`report`, preserving column headers, timezone, row count, thresholding/sampling
metadata, and empty results. Reports are fetched on demand, not saved to the database.

The CLI sends the short-lived Google access token to the chosen HTP API. Use only
a trusted API origin; HTTPS is required except for local loopback development.
Redirects are disabled. The API checks website ownership through the database's
row-level security, then queries the fixed Google Analytics endpoint with the Google token.
It does not retain the Google token or return it in responses. Responses are
`Cache-Control: no-store`. No Google server secrets or database migration are
required for this integration. The report request timeout is 35 seconds; Google
upstream requests time out after 20 seconds.

To disconnect locally:

```sh
cargo run -p htp-cli -- analytics --token-file .local/google-oauth.json logout
```

This removes the local token file. To revoke the grant at Google as well, remove
the app in your Google account's connected apps. Other devices' grants remain
until revoked at Google.

### REST contract

`POST /websites/{website_uuid}/analytics`

Headers:
- `Authorization: Bearer <HTP access token>`
- `X-Google-Access-Token: <Google OAuth access token>`
- `Content-Type: application/json`

Body:

```json
{
  "property_id": "123456789",
  "start_date": "2026-10-01",
  "end_date": "2026-10-27"
}
```

A successful response contains `website: {id, fqdn}`, `property_id`, `start_date`,
`end_date`, and `report` (Google's RunReportResponse). Requests cannot supply a
hostname override or upstream URL. Missing/inaccessible websites return 404.
Invalid dates/JSON return 422; invalid ranges/property IDs return 400. Google
expired-token, denied-access, quota, and upstream failures return 401, 403, 429,
and 502 respectively, with a stable `code` and sanitized `error`. A Google-rejected
property/report returns 400. Tokens and provider error bodies are not echoed.

Official references: [Google desktop OAuth](https://developers.google.com/identity/protocols/oauth2/native-app),
[Data API setup](https://developers.google.com/analytics/devguides/reporting/data/v1/quickstart),
[runReport](https://developers.google.com/analytics/devguides/reporting/data/v1/rest/v1beta/properties/runReport),
and [dimensions and metrics](https://developers.google.com/analytics/devguides/reporting/data/v1/api-schema).


### Website performance dashboard

The Nuxt application is deployed at https://htp.hatchtech.dev. Sign in, add a
website under Websites, and use its Analytics action to save the numeric GA4
property ID. Connect your Google account under Connections, then select the
website and date range on Overview. The dashboard displays aggregate users,
sessions, views, engagement, daily traffic, channels, top pages, and devices.
Every Google report is filtered to the website's exact hostname. Dashboard
reports are collected hourly by the `google-sync` background function and saved as database
snapshots. The API reads saved reports; new date ranges are queued for collection.
See [scheduled Google reporting](docs/google-sync.md) for deployment and operation.

The Google connection uses a separate Google **Web application** client. The
API runs the connect flow and serves its callback; the dashboard has no server
and holds no provider credentials. The API verifies the signed-in person and
saves the Google refresh grant encrypted in a service-only database table,
bound to that user. Scheduled updates continue while signed out. Disconnect
removes the grant across all devices and stops updates; saved reports remain.
Revoke the application in Google to revoke the grant at Google as well.
The Google OAuth application currently runs in testing mode, so Google access
is limited to configured test users.

The Rust dashboard endpoint is `POST /websites/{id}/analytics/dashboard`, with
the same authentication and request body as the daily report contract above.
It requires the request's property to match the saved website
property and an HTP bearer token; no Google access token is required. It returns
the latest saved snapshot with `sync` freshness metadata and five reports under `report`: summary, daily, pages, channels,
and devices. Before the first sync it returns HTTP 202 with
`code: report_pending`. Set the binding using `PUT /websites/{id}/analytics/property` with
`{"property_id":"557292489"}` or null to unlink. Both operations enforce ownership.

Deploy the frontend as static assets with Cloudflare, following
`apps/web/STATIC-DEPLOYMENT.md`. Google and Bing server credentials are Kubernetes
secrets of the API; the API host also serves the OAuth callbacks. `htp.hatchtech.dev` is a Cloudflare Worker custom domain.

### Google Search workspace

The overview leads with Google Search performance and keeps GA4 reports below.
The shared website and date range apply to both sources; each loads independently.
Connect or extend Google under **Connections** after deploying the Rust API and
Nuxt frontend together. Existing Analytics cookies remain valid for GA4 but need
renewed consent for Search Console. Granular consent is respected per service.

Enable the Google Search Console API (`searchconsole.googleapis.com`) in the
Google Cloud project that owns the web OAuth client. URL Inspection is included
in that API. Keep Google Analytics Data API enabled for existing onsite reports.
Add `https://www.googleapis.com/auth/webmasters.readonly` to the OAuth consent
configuration alongside `https://www.googleapis.com/auth/analytics.readonly`.
Authorize test users if the Google application is still in testing mode.

Scheduled reporting is the `google-sync` function, called each minute by the
scheduler (`supabase/functions/_platform/scheduler.ts`); see [the operating notes](docs/google-sync.md). All connections are read-only and use
the signed-in user's Google credentials; Hatch does not use a shared Google account.

Search Console properties are discovered from the connected account. Domain
properties may cover the selected hostname or its parent domain; URL-prefix
properties must match the selected hostname. Reports filter pages to the selected
exact hostname. The selector lists verified properties accessible to the Google
user. Discovery and Search reports are retained as hourly database snapshots.

Search reports use web search and finalized data in Pacific Time. Recent days may
not yet be available. Totals come from a separate aggregate query, never from sums
of ranked queries. Top queries and landing pages are capped at 10 rows; Google may
omit anonymized queries. Dates without a returned row are not presented as known
zeroes. GA4 uses its property's timezone, so sources need not agree.

URL Inspection reads Google's indexed version of one URL, including crawl,
robots, fetch, and canonical status. It is not a live test or a request to crawl a
page. A landing-page row fills the URL tool. Switching website, property, or URL
clears previous inspection results.

Authenticated Rust routes (all `POST`, scoped through the owner's website):

| Route | Body | Result |
| --- | --- | --- |
| `/websites/{id}/search/properties` | `{}` | Matching `properties` with `siteUrl` and `permissionLevel` |
| `/websites/{id}/search/dashboard` | `site_url`, `start_date`, `end_date` | `summary`, `daily`, `queries`, `pages` containing original Google rows |
| `/websites/{id}/search/inspect` | `site_url`, `url` | Original URL Inspection response |

Reports accept real, ordered dates with at most 366 inclusive days. URLs must be
HTTP(S), on the selected hostname and within the chosen property, without userinfo,
a custom port, or a fragment. HTP's bearer token is required. Only live URL
Inspection requires `X-Google-Access-Token`; properties and dashboards read saved
snapshots and return HTTP 202 while awaiting the first sync. Browser calls use equivalent
`/api/websites/{id}/search/...` routes; Google tokens remain on the server.
Unauthorized access, missing scopes, rejected requests, quota failures, and
upstream outages produce explicit sanitized errors.

Official contracts: [Search Analytics](https://developers.google.com/webmaster-tools/v1/searchanalytics/query)
and [URL Inspection](https://developers.google.com/webmaster-tools/v1/urlInspection.index/inspect).

## GitHub repository history

Owners can attach a public GitHub repository to each website, collect commit history
in the background, and review it alongside performance reports. See
[configuration, REST, and MCP usage](docs/github-history.md).

### AI agent access to SEO data

The authenticated MCP endpoint exposes `list_websites`, `website_saved_data`
(sources, complete snapshots and profile changes), and `website_repository_history`.
See [agent access and pagination](docs/mcp-seo.md) for connection details, all saved
report kinds, freshness interpretation and verification commands.

The secured MCP endpoint supports browser sign-in. Add its URL in an agent's
remote MCP settings and sign in at the identity provider when the browser
opens. The agent registers itself with the provider, which handles PKCE and
refresh tokens. See [browser authentication](docs/mcp-seo.md#browser-sign-in-recommended).

## Bing Webmaster Tools

Connect Bing under **Connections** for read-only search traffic, dated query/page
statistics, crawl health, and sitemap reports in the website overview. The
independent daily collector retains observations, supports saved-data access
through MCP (`bing_sources` / `bing_snapshots`), and keeps reports readable after
disconnection. Bing's reporting periods differ from Google's: only Bing's daily
traffic rows use the overview date filter.

See [Bing reporting setup](docs/bing-sync.md) for the migration, OAuth client,
encrypted grant configuration, Edge Function and Vault/Cron rollout. The new
feature requires that configuration before live reporting is available.

## Real user monitoring

HTP can show how a website performs for its actual visitors: page views, Core
Web Vitals (p75 LCP, INP, CLS, FCP, TTFB), the slowest pages, script errors
with their stacks, and how many visitors started and submitted each form. The
owner turns it on per website under **Websites**, then adds the one-line tag
shown there to the site.

The tag sends events to this API, which forwards them to an OpenObserve
instance; the browser never learns the store's address or credential. HTP
stamps the website on every event itself, forwards no visitor IP address, and
reads no form values. The dashboard reads through the API. When the store is
down or slow, the "Real users" pane is simply absent; nothing else changes.
Events sent during an outage are lost.

The feature is off unless all of these are set on the API: `HTP_RUM_O2_URL`,
`HTP_RUM_O2_ORG`, `HTP_RUM_INGEST_TOKEN`, `HTP_RUM_QUERY_USER` and
`HTP_RUM_QUERY_TOKEN`. `HTP_RUM_O2_TLS_NAME` names the certificate to expect
when it differs from the URL's host. `HTP_PUBLIC_API_URL` is the address tags
call; it defaults to the origin of `MCP_RESOURCE_URL`. See the
[design](docs/superpowers/specs/2026-12-22-real-user-monitoring-design.md).

## Seosmith technical SEO audits

HTP accepts Seosmith reports for the scans it asked for, and owner-authenticated
JSON imports.
The Overview → Technical SEO section retains every run, plots history by scan
time, and provides searchable findings and checked URLs. Complete runs with
matching settings support finding-change comparisons.
See [Seosmith ingestion and history](docs/seosmith.md) for API, access controls,
migrations, worker provisioning and verification.

## Priority-page performance investigation

Site health can sample priority URLs using the existing daily PageSpeed and CrUX collectors, with explicit URL/origin scope, lab/field evidence, and device-specific history. The sample UI is disabled until the coordinated rollout is complete. See [contracts, bounds and rollout](docs/page-performance.md).
