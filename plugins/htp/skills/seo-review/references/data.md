# HTP data and authentication reference

The remote server uses Streamable HTTP at
`https://htp-api.hatchtech.dev/mcp/secured`. The public `/mcp` is a greeting
demo and does not expose website data.

OAuth discovery is served at
`https://htp-api.hatchtech.dev/.well-known/oauth-protected-resource/mcp/secured`.
The authorization server is the identity provider `https://id.hatchtech.dev`
(OpenID Connect). It supports dynamic public-client registration and
authorization codes with S256 PKCE. The host owns token storage and refresh.
Request the scopes the discovery document lists; one of them puts HTP in the
token's audience. The user signs in on the provider's own page; HTP has no
approval page.

Accounts are by invitation, and access needs the HTP role an administrator
grants. A valid sign-in without that role answers 403: tell the user to ask
their HTP administrator, do not retry. HTP has no list of authorized apps; to
end an agent's access, sign out in the host. Tokens inherit the account's
existing permissions; identity scopes do not make database access read-only.
Ownership checks remain in effect.

| Tool | Inputs and behavior |
| --- | --- |
| `list_websites` | Optional `limit` (1–100, default 50), `offset` (default 0). Returns `items`, `has_more`, `next_offset`. |
| `website_saved_data` | Required `fqdn`, `dataset` (`sources`, `snapshots`, `profile_changes`, `bing_sources`, `bing_snapshots`). Optional `job_id` UUID, opaque string `before_id`, `limit` (1–100, default 20). Returns `items`, `has_more`, `next_cursor`. Keep filters unchanged during pagination. |
| `website_repository_history` | Required `fqdn`; optional `start_date`, `end_date` (`YYYY-MM-DD`, UTC) and integer `before_id`. Defaults to a recent range; specify ranges for historical research. Follow `has_more` using the last commit ID. |
| `set_website_repository` | Writes configuration; use only for a requested repository change, through the repository-settings skill. |
| `hello_world_secured` | Authentication greeting; use a real data read to verify research access. |

| Saved kind | Evidence |
| --- | --- |
| `analytics` | GA4 summary, daily, pages, channels and devices |
| `search` | Search Console summary, daily, queries and pages |
| `properties` | Search Console property discovery |
| `conversions` | GA4 conversion/key event reports |
| `pagespeed` | Complete saved PageSpeed/Lighthouse JSON and audit details |
| `crux` | CrUX field metrics and provider collection periods |
| `business_locations` | Saved Business Profile location discovery |
| `business_profile` | Saved full profile snapshots |
| `business_performance` | Saved Business Profile performance reports |

Supported kinds may have no saved data. Business Profile collection can be paused.
`1970-01-01` report dates are sentinels for sources without a date range; use
`fetched_at` to determine observation time. Source freshness states and connection
status describe collection, not the success or failure of the website itself.

Snapshot JSON can be large. Read narrowly by discovered `job_id` and small page
sizes rather than repeatedly loading entire portfolios. Preserve provider metadata
and explain limits when data exceeds the available context.


Account management tools are documented in the
[website management skill](../../website-management/SKILL.md). They support
website CRUD, GA4 and Business Profile bindings, background report registration,
and Seosmith audit history, detail and import, using the same validation and
ownership checks as HTP's REST API. Sign-in remains interactive.


## Full technical audit detail (export-v1; activation gated)

`website_audit_detail(website_id,delivery_id)` keeps its complete small result.
An unsafe large result explicitly returns `isError:true` with `EXPORT_REQUIRED`,
`exportVersion:1` and `startTool:website_audit_export_start_v1`; this changes the
workflow for large callers. It is not truncation or an unchanged-inline promise.
The [website management workflow](../../website-management/SKILL.md#complete-audit-export-contract-120-activation-gated)
covers discovery, start/chunk/close, byte reconstruction, final SHA verification,
expiry and access errors. Do not claim these tools are deployed from this file.

Start returns a snapshot of the entire detail JSON document, not just raw report
text. Chunks use `exportId` and byte `offset` with the same website/delivery UUIDs;
`nextOffset`/`eof` control traversal, 262144 decoded bytes maximum. All descriptor
identity/length/hash fields must stay consistent. The hash covers the exported
JSON envelope bytes. Parse only after full length/hash verification; decoded
nonnull `report_json` retains original text, null means not retained and `report`
is the stored JSONB fallback. These saved reads create no collection or crawl.
