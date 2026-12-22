# Bing Webmaster reporting

Hatch connects a user's Bing Webmaster account with the `webmaster.read` OAuth
scope. Bing's live token response names this granted permission `Read`; Hatch
accepts that equivalent spelling and the qualified scope name. It reads reports only: no URL submission, IndexNow, sitemap edits, crawl
configuration changes, site registration, or verification writes are performed.

## Data and dashboard

The independent `bing-sync` background function discovers verified root properties for
each owned website using `GetUserSites`. Matching prefers the exact hostname, then accepts the same root with or without
`www` because Bing canonicalizes these aliases into one registered property.
Other subdomains are excluded. Exact hostnames win, then HTTPS, then URL order.
Reports retain the selected Bing property URL and may combine hostname variants;
they are not labeled as exact-hostname analytics. Subdirectory properties are excluded because they do not
represent the whole website. Only property URL and verified state are saved;
verification codes from discovery are omitted. No matching property is saved as
an explicit successful discovery observation and checked again the next day.

For the selected property, each daily observation stores these original rows:

| Section | Bing method | Dashboard interpretation |
| --- | --- | --- |
| Traffic | `GetRankAndTrafficStats` | Daily clicks/impressions and computed CTR for returned rows in the selected dates |
| Queries | `GetQueryStats` | Latest provider rows with their dates, clicks, impressions, computed CTR and average impression position |
| Pages | `GetPageStats` | Same dated provider table for page URLs |
| Crawl | `GetCrawlStats` | Latest provider date's index/crawl/error/block/link counts |
| Issues | `GetCrawlIssues` | Current provider list with URL, HTTP status and decoded issue flags |
| Sitemaps | `GetFeeds` | Current top-level feeds with status, last crawl and URL count |

Bing's endpoints do not accept the Google dashboard's arbitrary date ranges.
Only the traffic chart and its totals use that filter. Query/page tables show up
to 20 rows, newest provider dates first and then highest clicks. They are not
represented as aggregates for the selected period. Crawl, issues, and sitemaps
also show provider observations independently of the filter. All returned rows
are retained in storage and available through MCP, including rows beyond the UI
limits. Microsoft JSON dates preserve their provider-local calendar dates.
Unknown numeric values and missing days remain unavailable. CTR is calculated
only from valid returned clicks and impressions. Rankings are not summed.

Bing documents daily traffic/crawl updates and weekly query/page updates. Daily
collection is a retrieval cadence, not a promise of newly processed data. Overall
traffic combines Bing search surfaces and must not be compared as if it were
Google's finalized web-only report. AI Performance/Copilot citation reports are
not included because no public endpoint was verified.

Each section can independently fail. A partial observation saves successful
sections with sanitized error codes for failed sections. The dashboard explicitly
marks those sections unavailable. If every section fails, no observation is saved
and the last successful observation stays readable. Provider fault bodies and
OAuth tokens never reach the dashboard or sync logs. Partial observations do not
silently splice old section rows into a new observation.

## Storage and scheduling

`bing_connections`, `bing_report_jobs`, and `bing_report_snapshots` have RLS enabled
and are service-only. `request_bing_report` verifies non-anonymous ownership and
returns the latest observation and sync metadata. Rust serves this via
`POST /websites/{id}/bing/dashboard`; the dashboard calls it with the user's
access token. Reading a report does not call Bing or make the daily refresh due early.

The platform scheduler (`supabase/functions/_platform/scheduler.ts`) calls the
function every minute to drain due jobs. The worker starts up to
six jobs within a sixty-second start budget. Requests have bounded timeouts; six
report sections run concurrently after discovery. Each success is due again one
day later. Failures use exponential backoff from one minute to one hour. Claims
use SKIP LOCKED, a three-minute lease and a random fencing token. Expired leases
are recoverable, and duplicate/late completion cannot append a snapshot.

Encrypted refresh grants use AES-256-GCM with authenticated owner/provider
binding. Access tokens are request-local. Rotated refresh tokens are persisted
against the connection generation before saving reports. OAuth state is encrypted,
HttpOnly, expires in ten minutes and is checked before exchanging the code.
Bing's documented OAuth flow does not specify PKCE, so no PKCE support is assumed.

Connecting again changes the generation, invalidates prior work and makes jobs
due immediately. Disconnecting clears the grant, invalidates work and stops
collection across devices; saved observations remain readable. An invalid refresh
grant marks the connection as requiring reauthorization. Website renames isolate
previous hostname observations; website/user deletion cascades to jobs/snapshots.
There is no automatic retention deletion.

The MCP `website_saved_data` tool supports `bing_sources` and `bing_snapshots`.
Both follow the existing `limit`, `job_id`, `before_id`, `has_more`, and
`next_cursor` contracts. Snapshot IDs are a separate sequence from Google, so
never reuse cursors between datasets. The `sources` response advertises the extra
Bing datasets. These reads do not enqueue jobs or require Bing credentials.

## Deployment

The function runs as a plain Deno process in the functions image
(`ghcr.io/hatchertechnology/htp-functions`, built by
`.github/workflows/images.yml`) on the cluster, behind the data API gateway at
`/functions/v1/bing-sync`. There is no Supabase project, Vault secret or
`pg_net` job. Cluster manifests and secrets are kept outside this repository.

1. Register a Bing Webmaster OAuth client under **Settings → API Access → OAuth
   Client**. Set its redirect URI to the API origin plus `/auth/bing/callback`
   (`https://htp-api.hatchtech.dev/auth/bing/callback`); the API serves the
   connect flow, see [provider OAuth](../apps/api/PROVIDER-OAUTH.md). Sites
   must already be verified in the connected account.
2. Apply the migrations with `scripts/platform/migrate.sh`.
3. Configure the API's `BING_CLIENT_ID`, `BING_CLIENT_SECRET` and
   `BING_COOKIE_KEY`, a base64 32-byte encryption key
   (`openssl rand -base64 32`).
4. Set the function's environment from cluster secrets: `BING_CLIENT_ID`,
   `BING_CLIENT_SECRET`, `BING_GRANT_KEY` (identical to the API's
   `BING_COOKIE_KEY`), a separate random `BING_SYNC_SECRET`, and
   `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`. Those two names are kept
   from before the platform move; they now hold the data API address and its
   service token.
5. Give the scheduler container the same `BING_SYNC_SECRET`. It sends the
   secret in the `x-htp-sync-secret` header, which the function checks. A user
   token cannot authorize collection. This job is independent of the Google one.
6. Release the functions image and the API image. Connect Bing under
   Connections. Confirm snapshots increase and the dashboard's last-sync
   timestamp appears. Check the scheduler and function logs and job
   `last_error` when diagnosing failures. A successful call to the function is
   not proof that every job completed.

Credentials, migrations, the functions image and the scheduler secret are
required before production reporting works. Local tests use fixtures; they do
not validate Microsoft's live consent or API access for a real account.

## Verification

```sh
cargo test --workspace
npm --prefix apps/web test
npm --prefix apps/web run typecheck
npm --prefix apps/web run build:static
npm --prefix supabase test
deno check supabase/functions/bing-sync/index.ts
deno test --allow-env supabase/functions/bing-sync
deno lint supabase/functions/bing-sync
```

Database tests apply all real migrations to disposable PGlite and exercise
ownership, service-only credentials, automatic scheduling, leases/recovery,
disconnect/reconnect fencing, retained snapshots, hostname isolation and MCP
pagination. Worker fixtures cover official JSON methods, exact-host matching,
partial errors, fault codes, token rotation and the shared grant encryption format.
Browser verification uses fixture account/data responses, not real Bing tokens.

References: [OAuth](https://learn.microsoft.com/en-us/bingwebmaster/oauth2),
[API reference](https://learn.microsoft.com/en-us/dotnet/api/microsoft.bing.webmaster.api.interfaces.iwebmasterapi?view=bing-webmaster-dotnet),
[Traffic semantics](https://learn.microsoft.com/en-us/dotnet/api/microsoft.bing.webmaster.api.interfaces.iwebmasterapi.getrankandtrafficstats?view=bing-webmaster-dotnet),
[API faults](https://learn.microsoft.com/en-us/dotnet/api/microsoft.bing.webmaster.api.interfaces.apierrorcode?view=bing-webmaster-dotnet).

Independent audit evidence must be exported and explicitly removed by the owner before website or account deletion can cascade; see [independent audits](independent-audits.md).
