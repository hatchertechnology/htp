# Authenticated S14 disposable gate harness

This harness uses the actual HTP API binary, actual PostgREST JWT verification
and native PostgreSQL 17 with a pinned receiver migration subset. It creates its
own containers and loopback listeners; it accepts no hosted URL/database option.
It applies no test-only acceptance shim or schema4 production migration.

From the HTP checkout:

```
cargo build --locked -p htp-api -j 2
node supabase/tests/s14-disposable/run.mjs /absolute/seosmith-checkout /tmp/s14-evidence.json
```

The producer checkout must contain exact candidate manifest SHA256
`2491686040291c370cae4c1aa19d536c22c3ce084b6257c1ce13eea0a33112ae`;
all 61 entry hashes/lengths are verified before startup. This deliberately
excludes the preserved dirty producer expansion. PG17 and PostgREST images are
explicit in the script. RSA keys, binding secret and database password are
fresh synthetic local material, never saved in evidence. JWTs have real
signatures, issuer, audience and expiry. A local transparent gateway serves
JWKS and proxies REST to PostgREST; it neither mocks RPC responses nor makes
auth decisions. The API verifies JWTs via its actual middleware and PostgREST
verifies signatures/role before real SQL ownership checks. Token issuance is
synthetic: this does not test GoTrue login, session revocation or provider auth.

The executed boundary is intentionally honest: the actual receiver still
accepts schema1/2 and rejects schema3/4. Candidate reports and negatives are
rejected through authenticated HTTP worker/owner import paths without rows or
accepted receipts. Seven local3 reports are likewise rejected. Supported
legacy/v2 reports prove worker/import acceptance, exact receipts, retries,
byte-preserving owned downloads, first provenance in both replay orders,
whitespace/hash/idempotency conflicts, wrong/disabled worker, wrong owner,
website/generation/FQDN binding and rename isolation. Direct PostgREST tests
exercise authenticated ownership, invalid signatures, anonymous access and
accepted RPC retry parity separately from the API.

No result here establishes schema4 positive acceptance. The unfinished full
independent URL/semantic/omitted-population validator, raw lexical validation,
summary/read/display support, native maximum-size budgets and future durable
producer delivery remain explicit blockers. No schema4 capability is advertised
and no production data or service is contacted. The migration subset is hashed
in evidence; this is not a whole-stack migration-order or rollout test. Schema4
positive expectations in the candidate ingestion matrix remain unexecuted as
acceptances until a complete reviewed disposable receiver exists.

Evidence records source heads, harness SHA256, bundle hash, migration hashes,
image tags, server version, passed groups, limitations and cleanup. The script
removes only its named containers in `finally`, records removal statuses and
independently checks they no longer exist; inability to verify absence fails
the run. API shutdown has bounded TERM/KILL waits. The optional final argument
`--fail-after-startup` deliberately throws after all services start, so exception
cleanup can be tested (expected nonzero exit, failed evidence, verified cleanup).
The evidence also pins actual image IDs and the API binary SHA256. No existing
container or worktree is changed. This harness handles normal completion and
exceptions; it does not promise cleanup after SIGKILL or a machine crash. Run
under a managed terminal and let it finish normally.



References for the harness auth/config boundary:
[Supabase JWTs](https://supabase.com/docs/guides/auth/jwts) and
[PostgREST configuration](https://docs.postgrest.org/en/stable/references/configuration.html).

An explicit `--prototype` option now runs a separate **test-only positive** phase
with the independent receiver validator and private exact-byte attestation bridge.
See [prototype/README.md](prototype/README.md) for its architecture, corpus overlay,
accepted/denied counts and limitations. The default invocation above remains the
closed-gate harness. The prototype is not a production SQL validator or capability.
