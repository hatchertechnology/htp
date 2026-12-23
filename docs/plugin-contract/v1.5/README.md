# Site scan profile 1.5.0 — definition

This additive profile names two owner-scoped tools over HTP's scan queue:
`request_website_scan` and `get_website_scan`. It extends the frozen 1.0.0
baseline and the 1.1.0 to 1.4.0 profiles; none of those bytes change.
`site-scans.json` records operation identity, inputs, result shape and the fixed
words; `conformance.json` holds the synthetic scenarios.

The tools are **not behind a rollout flag**: a deployed API that has them serves
them. This profile adds no skill text: `plugins/htp/skills` stays pinned by the
1.3 lock. Contract checks prove no feature availability: they do
not show that a scanner is registered or running.

## Wire contract

Every call authenticates a nonanonymous subject, freshly checks current website
ownership and FQDN, and forwards the caller's own bearer token to the same
database function as the REST route. The only input is `website_id`. Success and
refusal `structuredContent` is the route body.

| Tool | Effect | `structuredContent` |
| --- | --- | --- |
| `request_website_scan` | Queues a scan, or returns the active one | `{outcome,available_at,scan}`; a refusal adds `error` and `status:429` |
| `get_website_scan` | Read only | `{active,last,next_automatic_at,can_request_at,scanner_offline}` (`scan` above has this shape) |

`outcome` is `created`, `active` or `too_soon`. `too_soon` is an error result: the
site had a successful scan less than an hour ago, and `available_at` says when the
next request is possible. A request while a scan is active creates nothing and
answers `active`, so repeating it is safe.

`active` is `null` or `{id,state,reason,requested_at,started_at,ahead}`. `state`
is `waiting`, `scanning` or `paused`; `ahead` counts the scans before a waiting
one across all sites. `last` is `null` or
`{id,state,finished_at,error,report_saved}` with `state` `done` or `failed`.
`error` is `null` or one of the fixed words in `failureCodes`; no page content or
address appears in scan status. When `report_saved` is true, `id` is the
`delivery_id` of `website_audit_detail`. `site_unreachable` means that the
report's outcome is `failed` (for example, `robots.txt` was unavailable), or that
no page answered with a 2xx status, which includes a site that only redirects.
`report_upload_timeout` means HTP was reached but took too long over the report
five times; as after the size codes, the next scan uses half the limits.

**While `active` is not `null`, `paused` and `scanner_offline` mean that scan
continues by itself when the scanner is back and must not be requested again.**
Neither is a failure. When `active` is `null`, there is no scan to continue:
`scanner_offline` then says only that no scanner is at work.

The request tool only queues. The scanner starts the crawl later, one scan at a
time across all sites; no call starts a provider collection.

| Failure | Meaning / client action |
| --- | --- |
| HTTP 401 | Missing, invalid, expired or anonymous authentication, refused before any tool runs; sign in again. |
| `status:404` | Not the current website owner, or no such website; do not infer which. |
| `status:429` | `too_soon`; wait until `available_at`. |
| `status:503` | Upstream failure; never an empty status. |
| unsupported | A host-side result for a tool the server does not list; never substitute another operation. |

## Offline semantic conformance and evidence limits

Run from the canonical tree with Node 22+:

```sh
node scripts/check-plugin-contract.mjs
node scripts/check-site-scan-contract.mjs
node --test scripts/site-scan-contract.test.mjs
```

The default generates synthetic observations and validates them semantically. It
executes no backend or host. Tests mutate transcripts to prove rejection of
erased denials, duplicate or refused requests that create scans, reads that write,
unknown states and free-text failure codes. They also check the tool names,
inputs and annotations in `apps/api/src/mcp.rs`, and that no file under `v1` to
`v1.4` changed. The Rust tests in `apps/api/src/mcp_parity_tests.rs` cover owner
forwarding, `too_soon` and nonowner denial against a mock database. These are
fixture consistency, not deployment or host evidence.
