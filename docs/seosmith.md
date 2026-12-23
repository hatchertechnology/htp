# Seosmith audit ingestion and history

The release and production verification records below are dated and predate the platform move of 2026-12-21; the Fly apps and the Supabase project they name are retired. See "Deployment" in the [README](../README.md).

HTP stores each Seosmith run as an immutable audit document. It retains the
original UTF-8 report bytes, parsed JSON, checksum, scan time, receipt time,
ingestion method and a compact derived summary. Repeated delivery is idempotent;
a different report with the same run UUID is rejected. There is no automatic
run retention deletion. Monitor database/storage usage as history grows.

## User experience

Overview → Technical SEO opens independently of Google/Bing connections and the
Google date picker. The history chart includes all loaded audit dates, plots by
exact scan completion timestamp, and keeps multiple same-day runs separate.
Load older runs follows a timestamp-plus-UUID cursor; history remains available
beyond the first page. Reports missing original timestamps stay in history but
are excluded from the chart.

Choose findings, severity totals, URLs checked, HTTP errors, or findings per 100
URLs. Hollow points identify incomplete observations. Lines and finding-change
comparisons require complete coverage and matching engine, ruleset, and crawl
configuration. A partial run cannot make an issue appear resolved. Counts are
observations, not an SEO score or a guarantee of search rankings.

Select a run for severity/rule/text filters and checked URL inspection. JSON
report downloads preserve original bytes so re-importing the download is
idempotent. Imported content is escaped and only HTTP(S), credential-free URLs
become links.

## Scans and the worker

A signed-in owner requests a scan with `POST /websites/{id}/scans`, and HTP also
queues every site again 48 hours after its last scan ended, or 6 hours after a
failed one. A scan fails with `site_unreachable` when its report's outcome is
`failed` (for example, `robots.txt` was unavailable), or when no page answers with
a 2xx status, which includes a site that only redirects. One scan runs at a time,
across all sites. One SEOsmith worker, with one credential, takes its work
from that queue: it claims the next scan
(`POST /integrations/seosmith/scans/claim`), says it is still working
(`/scans/{id}/report`) or gave up (`/scans/{id}/fail`), and delivers the report
to `POST /integrations/seosmith/policy-audits`. HTP accepts a schema 4
report only for the running scan it names.

When HTP was reached but the report took too long, the answer is 503 with
`body_timeout`, `validation_timeout` or `commit_timeout`. The worker's fifth such
answer for one scan ends it with `report_upload_timeout`, and the site's next scan
uses half the pages and files. Every other 503 is an outage and is retried for
about 24 hours.

Register the worker once, through the privileged database management path, as one
row in `seosmith_workers`:

```sql
insert into public.seosmith_workers (name, token_sha256)
values ('scanner', '<lowercase SHA-256 hex of the worker token>');
```

Store only the hash in HTP and the raw generated secret in Seosmith's secret
mount/SOPS. Do not place the data API service credential on a crawler. The row
names no website: the scan does. The worker routes need
`HTP_S14_ADMISSION=true` and the data API service key on the API. Setting
`enabled` to false stops the worker: it gets no work and a running scan is told
to stop.

To rotate the credential, change both sides, in this order. HTP accepts both
credentials in between, so a running scan goes on:

1. Add a second row with the hash of the new token (the `insert` above).
2. Put the new token in the worker's secret and restart the worker, which reads it
   only at start.
3. When the new row's `last_seen_at` moves, delete the old row.

A hash replaced in place locks the worker out, with 403, until it has the new
token.

Unsetting `HTP_SCANS_URL` in the worker only ends its work for the queue. It does
not bring back direct delivery, where a report needs no scan: HTP still refuses a
report without a running scan. That needs a new migration that restores the
previous `commit_seosmith_audit_v4`
(`20261211000000_s14_schema4_admission.sql`), which reads one
`seosmith_bindings` row per website. See the
[design](superpowers/specs/2026-12-22-seosmith-scan-queue-design.md) for states,
retries and limits.

## Worker push (report formats 1 and 2)

`POST /integrations/seosmith/audits` accepts the version-1 envelope documented in
Seosmith's README: delivery UUID, lowercase SHA-256 and `report_json` string.
Use `Authorization: Bearer <website-scoped worker token>` and an
`Idempotency-Key` matching the delivery UUID. The database validates the token
hash, enabled state, website ID, binding generation, FQDN, hash, schema and limits.
A receipt is returned only after the database transaction commits.

This older route still reads one `seosmith_bindings` row per website. The scan
queue does not use it, and production does not provision it.

## Import local scans

Select the exact website in HTP, then use **Import JSON report**. The signed-in
owner can import a report whose seed hostname matches the selected website.
This path maps a local-only website UUID to the owned HTP record while preserving
the original request, run UUID and bytes. It does not require a worker credential.
Report uploads are limited to 4,952,756 UTF-8 bytes inclusive. Other owners and
anonymous accounts cannot import or read a report. Website renames hide previous-FQDN runs from the new
hostname's dashboard; website deletion follows the existing cascade policy.

## API

User-authenticated routes:

- `GET /websites/{id}/seo/audits?limit=50&before=…&before_id=…`: compact history,
  `has_more`, and a cursor. Both cursor components are required together.
- `GET /websites/{id}/seo/audits/{run}`: one original report and its summary.
- `POST /websites/{id}/seo/audits/import`: `{ "report_json": "…" }`.
- `POST /websites/{id}/scans`: request a scan. 202 `outcome: created`, 200
  `outcome: active`, or 429 `outcome: too_soon` with `available_at` within an hour
  of the last successful scan.
- `GET /websites/{id}/scans`: the active and last scan, `next_automatic_at`,
  `can_request_at` and `scanner_offline`. An active scan that is
  `paused`, or waits for an offline scanner, continues by itself.

Agents use `request_website_scan` and `get_website_scan` over the same routes
(contract profile [1.5.0](plugin-contract/v1.5/README.md)).

The dashboard calls only these fixed routes, with the signed-in user's access token.
The worker routes are separate from user-JWT middleware and authenticate the
worker token inside the database functions.

## Release and verification

1. Apply `20261031053344_seosmith_audits.sql`, then
   `20261031053413_seosmith_history.sql` and
   `20261031053524_seosmith_explicit_function_privileges.sql` before deploying the API/frontend.
2. Release the Rust API and the dashboard together.
3. Register the worker row or import local JSON reports.
4. Verify exact receipts, retry deduplication, summary counts, history pagination,
   owner/cross-owner access and the technical SEO dashboard.

Local checks: Rust workspace tests and strict Clippy; PGlite migration/integration
suite; frontend typecheck, Vitest and production build. Playwright validation uses
the real 500/1000-cap www.kerryhatcher.com reports in an isolated PGlite database,
with fixture browser authentication/proxy transport. It verifies two separate
chart points, partial coverage, metric/run switching, finding filters, four HTTP
error URLs, duplicate import, website-switch isolation, desktop/mobile overflow,
and console health. Browser plugin is unavailable, so regular Playwright is used.

The permissions migration explicitly revokes role grants supplied by Supabase's
default function privileges. Anonymous access remains only for the separately
authenticated worker ingestion function. RLS with no table policies is intentional:
clients use checked RPCs, never direct table access.

Released on 2026-10-31: all three migrations applied to HTP Supabase and both
existing Fly apps deployed. Imported the original 500-cap and 1000-cap
www.kerryhatcher.com reports as two distinct historical runs. Both original
checksums match stored bytes. The expanded run has 521 checked URLs and 646
findings. Production smoke tests used an isolated test account and temporary
website (removed afterward), verifying owner import, idempotent retry, original
bytes, real zero counts, history/detail, no-store responses, anonymous API/RPC
rejection and cross-owner rejection. Worker token provisioning remains an
operational step for each crawler/website binding.

## Expanded extraction contract (SEOsmith 0.2.0)

Issue #3 is supported by `20261101054016_seosmith_expanded_evidence.sql`.
Apply this migration after the three audit migrations above before using expanded
reports. The production rollout and verification are recorded below.
Schema version stays 1; engine `0.2.0` uses ruleset `2026-11-01.1`.

Ingestion and imports retain the entire JSON document, including relationships,
header canonical/hreflang, refresh/encoding/language observations, JSON-LD and
nested microdata/itemref evidence, repeated Open Graph/Twitter values, link rel
flags, and finding `evidence_items`/`details`. Detail reads expose the original
parsed report and exact `report_json`; downloads use those original bytes.
Historical reports can omit the additions: missing `is_resource` means a page,
and absent extraction collections mean no recorded observations. Shared frontend
types mark those fields optional rather than rewriting historical documents.
The Rust API forwards opaque JSON without projecting away additive fields.

The common SQL validator permits at most **20,000 page observations plus 20,000
resource observations**, **40,000 combined records**, and **400,000 findings**.
Explicit request budgets must be within 1–20,000 pages and 0–20,000 resources.
These are independent of the **4,952,756-byte exact-report input limit**;
inventories that fit the record counts can still exceed the byte limit and must
use smaller crawl scopes. Both worker ingestion and manual import reject a report
before returning an accepted receipt when any limit fails. Raising the byte limit
requires a future coordinated chunk/object-storage protocol that preserves digest
verification, idempotent retry and immutable finalization.

Summaries now separate `pages` and `resources`, each with `checked`, `html`,
`images`, `http_errors`, `fetch_errors` and `blocked` counts. Successful HTML means
any 2xx response with text/html, application/xhtml+xml or
application/vnd.wap.xhtml+xml, ignoring case and charset parameters. Resource
HTML contributes only to `resources.html`. HTP preserves the collector's findings;
it does not apply page metadata or duplicate-content rules to resource HTML.
Historical summaries are derived on read without modifying stored reports, raw
bytes, receipt digests or immutable rows. New summaries carry `summary_version: 3`
and are read from the stored summary to avoid repeating extraction work.

Comparisons still require matching complete coverage, engine, ruleset and the
request comparison key (including `max_resources`). Resource/page limits, legacy
checkpoint metadata, extraction truncation/limit flags, failed or blocked
observations, and relationships whose targets were not observed prevent complete
coverage. Even a claimed `checked` relationship needs a target HTTP response in
the report. Out-of-scope/unfetched targets do not prove successful checks or
resolution of previous findings. Intentional navigation exclusions preserve
configured-frontier coverage; the per-finding safeguards below keep their target
state unknown.

Regression coverage lives in `supabase/tests/seosmith-expanded.test.mjs` with the
shared `supabase/tests/fixtures/seosmith-expanded.json` fixture. The PGlite suite
executes the migration and tests both ingestion paths, legacy reads, role grants,
exact bytes/digests and retries, immutable rows, independent budgets, findings
limits, XHTML/2xx counts and incomplete coverage. Frontend tests verify shared
types and comparison guards; API tests check exact report forwarding and rejected
RPC responses without a successful receipt.

### Production verification — 2026-11-01

Deployed application commit `51cddd5` to both existing Fly apps and applied the
expanded-evidence migration to the HTP Supabase project. Supabase recorded the
migration as version `20261101054016`; the local migration filename matches that
recorded version. The collector was outside this HTP rollout.

- API image: `deployment-01M6ASZHHB80ZXPXTEGW5PMYM4`.
- Frontend image: `deployment-01M6ASZM8W3HFY47QTQE4KWZHK`.
- Both Fly service health checks passed after deployment.
- Re-ran 51 Rust tests, 99 frontend tests and all 8 PGlite integration tests;
  all passed. Frontend typecheck/build and strict API/shared Clippy had also
  passed. Workspace Clippy still reports three pre-existing
  `clippy::assert_is_empty` warnings in `apps/cli/tests/http.rs` with Rust 1.99.1.

Live checks used the existing test account and an isolated temporary website.
Owner import, website-scoped worker ingestion and authenticated frontend proxy
import/history/detail reads preserved all expanded fixture evidence, original
bytes and SHA-256 receipts. Duplicate retries deduplicated; conflicting bytes,
bad digests and over-budget reports failed without accepted receipts. A combined
40,000-record inventory (20,000 pages and 20,000 resources) imported successfully
and remained readable. Page/resource HTML and error counts were separate;
resource limits, extraction truncation and unobserved targets produced incomplete
coverage. Anonymous requests and cross-owner reads were denied.

The temporary website, six test reports and its worker binding were removed.
All seven pre-existing audits remained readable. Their combined fingerprint of
run IDs, checksums, parsed reports and original bytes matched before migration
and after test cleanup; no historical audit documents were rewritten.

### Crawl policy exclusions and finding resolution

The follow-up migration `20261101060006_seosmith_policy_exclusions.sql` corrects
PR #4's P2 review finding. It treats deliberately unfetched navigation as outside
the configured frontier when external link checking is disabled, rel contains
nofollow/sponsored/UGC, a document has robots nofollow/none, or the source is
resource HTML (which does not expand navigation). Relationships retain their
original `outside_scope`/`not_fetched` state. Checked relationships with a missing
response, unexplained missing in-scope targets, blocked/failed targets, and actual
partial/truncated runs remain ineligible for comparisons.

Completeness of the configured frontier does not prove every target was checked.
Finding comparisons now require the current source observation before resolving
an absent finding. Target-dependent rules also require every previously observed
target instance to have a current response. A navigation edge conclusively
removed from complete source extraction can resolve its previous finding without
fetching the former target. Historical findings without recoverable target
URLs stay unverified, and current redirect chains must be fully observed.
The dashboard reports unverified findings separately from resolved findings, so
skipped targets cannot appear fixed while source-only metadata improvements
remain comparable.

Resolution eligibility follows the rule's analysis requirements. HTML metadata,
content and navigation findings require a successful 2xx HTML/XHTML page with
usable, untruncated extraction; a 403, 404, PDF response or resource-only HTML
observation does not verify that an old missing title was fixed. Rules that read
HTML metadata from another URL also require successful target HTML extraction.
HTTP-status rules retain response-based eligibility, while dependency rules can
use successfully extracted CSS or resource HTML. Findings whose required analysis
was not eligible stay unverified instead of being counted as resolved.

Summary version 3 is cached for new reports. History and detail reads recalculate
older cached summaries without altering reports, raw bytes, digests or immutable
rows. The comparison key and engine/ruleset compatibility rules are unchanged.

Deployed the policy correction on 2026-11-01: frontend application commit
`67e993e` (`deployment-01M6AV0GDXS289K6EPCT29YDRX`) was deployed and healthy before
applying the policy migration. Supabase recorded migration version
`20261101060006`, matching the local filename. No Rust API changes were needed.
All 106 frontend tests and 9 PGlite integration tests passed; frontend typecheck
and production build passed. Live tests confirmed that version-2 cached reports
become comparable through version-3 summaries without changing their bytes, a
corrected title resolves, and an unchecked external target remains unverified.
External checking enabled, unexpected missing targets, resource limits and
truncation still prevent comparisons. The isolated test website and its six
reports were removed after verification.

## Evidence transport (design, not implemented)

[ADR 0001](adr/0001-bounded-inline-evidence-transport.md) records the Wave 0
decision for HTP #19: the pilot keeps bounded inline transport with the existing
input cap and record budgets. It also sets the requirements for
S01 v2 evidence, the receiver-first rollout, and a future chunk or artifact
protocol. Nothing in that document is deployed or advertised. Screenshot and
object upload are not available.

## H01 receiver capability and rollout gate

`GET /integrations/seosmith/capabilities` reads the installed database's
`seosmith_receiver_capabilities()` declaration. A missing migration or unavailable
database fails closed; the API executable alone does not prove support. The
response is not cached. Consumers must inspect `schema_versions` before enabling
a producer contract. Capability discovery grants no ingestion or website access.

The exact UTF-8 `report_json` input limit is 4,952,756 bytes inclusive on worker
and owner import paths. Larger uploads, including retries of historical receipts,
fail with `report_limit` (HTTP 413). Existing stored reports remain readable and
exportable. Receipt fields remain `delivery_id`, `sha256`, and `accepted`; the
digest covers the original string bytes, including whitespace. In-cap retries use
those same bytes. A different in-cap byte sequence under an existing delivery ID
conflicts.
Unknown or invalid contracts must fail before any accepted receipt is returned.

Deploy and verify the receiver migration, API, and read surfaces before activating
new producer output. Run shared fixtures through both ingestion paths against the
actual deployed receiver. Disable producer generation first during rollback;
keep receiver support for every version still present in retained reports and
retry queues. Never rewrite or regenerate finalized reports to downgrade them.
Local fixture results do not demonstrate production readiness. H01 development
and its tests do not authorize a production deployment.

Schema 2 requires unique decoded object keys at every depth and at most 64 nested
JSON objects/arrays, counting the report root as depth one. Both ingestion paths
check the raw input before JSONB conversion; schema 1 retains its prior behavior.
Historical pre-v4 summaries are derived into a separate version-keyed cache during
the migration, without updating immutable reports or their original bytes. New
reports store their derived summary on insertion.

Once v2 rows exist, v2 receiver and historical read support is a permanent
compatibility requirement; disabling producer generation does not remove it.

Independent audit evidence must be exported and explicitly removed by the owner before website or account deletion can cascade; see [independent audits](independent-audits.md).
