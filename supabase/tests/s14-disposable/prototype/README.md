# Independent semantic receiver prototype — disposable only

Run from HTP root after building the real API binary:

```
node supabase/tests/s14-disposable/prototype/check.mjs /path/to/seosmith/fixtures/contracts/s14-wire-1-candidate
node supabase/tests/s14-disposable/run.mjs /path/to/seosmith /tmp/prototype-evidence.json --prototype
```

This optional mode first exercises the unchanged schema1/2 baseline and closed
schema4 gate, then installs `install.sql` **only into its newly created disposable
container**. No file is a migration, no production API imports this module, no
production capability is changed, and neither report schema is downgraded.

`validate.mjs` is independent receiver Node code. It imports no producer Rust or
JavaScript validator. The pinned catalog and structural schema are shared
reference data; the runner proves vendored bytes match their entries in manifest
`2491686040291c370cae4c1aa19d536c22c3ce084b6257c1ce13eea0a33112ae`.
The separate URL corpus is byte-identical to candidate1 revision2, SHA256
`65b7160adb3888ea4b8209354861ad281260f34d0186ecab2010abddad9ee975`.

The implementation validates raw decoded-key uniqueness and depth before JSONB,
lexical unsigned integer metadata, Unicode/NUL, exact byte/string caps, structural
fields, closed policy/catalog/version binding and canonical UTF-8 sorted policy
bytes. It reconstructs seed/scope/entity/record/manifest identities and every
registered candidate directly from original pages and link occurrences. It
independently derives scalar advisory/intent and typed observation facts,
source/target availability, 512-record/128-observation deterministic truncation,
all omitted states/reasons, zero populations and complete/partial coverage. It
checks compatibility projection classification/key/severity/evidence against
source separately from emitted records. Arbitrary finding details remain stored
and untrusted; only registered classification is compared, so a producer's
`claimed_ingestion` never confers worker provenance. Exact RFC3339 interval
comparison retains submillisecond precision and rejects invalid calendar dates.

The narrowed URL profile excludes all `xn--` labels. Consequently the original
URL-normalization report (which includes a valid IDN) is an explicit **profile
rejection**, despite its original candidate manifest saying accept. This overlay
is intentional and reported; original fixture bytes/manifests are unchanged.
27 other pinned positives accept semantically, and 20 original negatives plus
that profile exclusion reject. Unit checks add 27 distinct mutations and all42
URL cases, independently run on Node22.23.1 and26.11.1.

## Authenticated test bridge and trust boundary

The loopback gateway calls the independent receiver validator for schema4 before
forwarding the real API's worker/import RPC. Successful validation creates a
private attestation for the exact SHA/raw string, parsed report and derived
summary. Only the disposable local admin can write that table. `anon` and
`authenticated` have no schema usage or INSERT permission. Test-only SQL wrappers
require the exact immutable validated bytes; a direct PostgREST call cannot
create an attestation. Existing SQL worker secret/generation/website/FQDN checks,
owner JWT/ownership checks, transaction/idempotency and first-ingestion provenance
remain authoritative. A byte-identical validated retry can reuse its attestation
but must authenticate again. The test-only detail wrapper calls the original
owner/current-host check before returning the derived prototype summary5.

This is **not a full native PostgreSQL semantic validator**. It is a Node
validation service with a deliberately private, exact-byte attestation bridge,
so actual authenticated HTTP/PostgREST/database transactions can be exercised
without enabling an incomplete SQL rule implementation. Database-only malformed
new raw bytes are denied; previously validated identical bytes remain eligible
for authenticated replay. Never install this bridge in production or describe
its cache lookup as native SQL rule-validation performance.

The authenticated run checks27 owner-import positives and25 worker positives
(generation0/2 are denied for workers), exact retry/receipts/original downloads,
independent derived summary counts and omitted totals, owner/anonymous denials,
whitespace conflicts, 21 both-path semantic/profile denials, 12 extra malformed
or source/policy/omission mutations, import-first no provenance upgrade, revoked
retry and schema4 rename isolation. Legacy/v2 acceptance/reads are repeated after
installing the bridge. Direct RPC with new unattested raw bytes denies. Production
capability discovery still advertises only1/2. Normal and injected failure cleanup
remain independently verified by the parent harness.

Open gates: independent dual review of these exact implementation bytes; additional
adversarial corpus and production-suitable URL/semantic/raw validation architecture;
full native PG/API budget measurements; history/cache/UI/MCP projections and H04
truthful display; lifecycle enablement and future gated durable producer behavior.
This finite prototype does not freeze wire4, advertise support, complete S14/H04,
or authorize production writes/rollout.

Successor review fixes: closed-schema property lookup uses Object.hasOwn so
constructor/__proto__/toString never resolve inherited schema properties; the
65536-byte string exception is restricted to exactly
policy_guidance.candidate.policy_canonical_json; a seed containing any literal
query delimiter (even empty ?) rejects despite resealed policy hashes. The unit
corpus includes all three findings and the authenticated run includes reachable
negatives for each. Earlier51ac development runs mixed source revisions and are
superseded. The runner now requires a clean checkout, snapshots source inputs
at startup and fails evidence if code/assets/HEAD/API binary or pinned bundle
change during a run, separately from resource cleanup status.

Source-verification teardown successor: every source/hash/git/binary check is
exception-contained, and API/gateway/container teardown is in an unconditional
finally before evidence emission. Missing/unreadable source checks cannot skip
teardown. --fail-source-check injects an actual ENOENT source read after all
services start, expects failed/source_stable:false evidence, and independently
checks containers absent, gateway closed and API PID gone.

The harness uses a fresh HTTP connection per API request and captures early auth
responses while the server may stop reading a large unauthorized body. It does
not retry or replay mutating requests. An earlier Node22 fetch keepalive run
ended with EPIPE during an unauthorized large import; that failed artifact is
retained and is not counted as a semantic success.

Actual API repro confirmed Node22 fetch AND node:http return EPIPE for a
4,952,756-byte anonymous import, while1KiB/100KiB/1MiB return401; the backend
received zero calls. The full run therefore records only this exact-cap
anonymous EPIPE as an explicit transport denial with no HTTP status, no accepted
receipt and independently unchanged audit row count. It is NOT counted as401.
Every other transport error, including authenticated errors, remains fatal;
no request is retried. The failed bc25f53 run is retained.
