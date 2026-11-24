# S14 native receipt/proof persistence + authorized read (local prototype)

**Local-only, default-off experiment.** Nothing here is a production migration, a
receiver module, a shared library registration, a PostgREST-exposed endpoint or a
grant on any existing/hosted environment. It runs only against a throwaway,
network-disabled PostgreSQL 17 container.

Scope is the SQL half of the agreed slice in
`coordination/tasks/wave1-s14-worker-api-plan-r2.md` and
`wave1-s14-worker-api-decision-r2.md`: bounded proof persistence, the commit
receipt boundary under a dedicated insert identity, and the one authorized owner
read. The receiver Rust validator, HTTP ingress/deadline and producer bundle are
out of scope.

## Layout

| Path | Purpose |
| --- | --- |
| `run.sh` | Provisions the disposable `--network none` PG17 container, loads the prototype, runs the ordered workflows, removes everything. |
| `schema.sql` | Synthetic base tables plus the proposed private roles, gates, proof store, summary/source binding, commit identity and read. |
| `seed.sql` | Synthetic worker/owner/nonowner rows; fixed test bearer token. |
| `tests_helpers.sql` | Test-only assertion and insert-SQL builders. |
| `tests/01..10_*.sql` | Ordered fixture workflows (ACL matrix, commit/read, idempotency/conflict, proof lifecycle + quota-checked expired refresh, role separation + immutability + row-kind identity, gate/revocation + proof-tuple fence, slot contention, commit fence, authenticator boundary, reentrant slot lifecycle). |
| `fixtures/report-complete.json` | Synthetic schema-4 source bytes (742 bytes). |
| `fixtures/report-conflict.json` | Same delivery UUID, different bytes (521 bytes). |
| `fixtures/saved-summary-v5.json` | The receiver's canonical summary-v5 bytes, copied byte-for-byte from `w1-s14-semantic-reconstruction` pin `2b33f89791bc3269334b4992161f986976f8f2b4` (`v4-candidate-complete.summary-v5.json`, 7711 bytes, SHA-256 `f55ee1b3...c5b27`). |

## Run

```sh
scripts/s14-native-receipts/run.sh
```

Requires `podman` and the local image `public.ecr.aws/supabase/postgres:17.11.0.004`
(`--pull=never`). The probe uses `--network none` and is always removed.

## What the prototype demonstrates

- **Roles.** `htp_s14_ingress` (preflight/commit/release only),
  `htp_s14_proof_writer` (persist only), NOLOGIN `htp_s14_commit_owner`
  (schema-4 insert identity), `htp_s14_proof_owner`, `htp_s14_guard_owner`
  (row-lock helpers only) and `htp_s14_operator` (gates/revisions/cleanup).
  `anon`/`authenticated`/`service_role` get no private schema usage or execute.
  RLS policies are narrowly targeted at the new NOLOGIN owners; no API role gets
  `BYPASSRLS`, table ownership or owner membership.
- **Exact receipt.** A valid commit returns exactly
  `{delivery_id, sha256, accepted:true}` and stores the exact submitted raw bytes,
  their digest, the exact canonical summary bytes and their digest, plus immutable
  wire/profile/revision/build provenance. Committed schema-4 rows are append-only
  for `service_role`: a trigger denies UPDATE/DELETE and promotion of a legacy row
  into schema 4, and the prototype revokes `TRUNCATE` from `service_role` so the
  row-level trigger cannot be bypassed by emptying the table. Legacy rows keep
  their existing production UPDATE/DELETE semantics. An already-committed retry is
  acknowledged only for an exact worker schema-4 row.
- **Independent source binding.** The proof context carries `raw_sha256` and
  `raw_bytes`; commit compares them to the retained bytes/hextets independently of
  the summary digest (the summary hash proves only the summary). The pinned
  summary-v5 digest is verified, and the stored summary bytes round-trip exactly
  (PHP-style `jsonb` reordering is avoided by storing text, not `jsonb`).
- **Authorized read.** The existing owner detail path shape
  (`public.seosmith_audit_detail(uuid,uuid)`, JWT owner + current FQDN) returns the
  original bytes/digest/length and the stored summary text/digest/length
  (`raw_report`, `sha256`, `raw_bytes`, `summary`, `summary_sha256`, `summary_bytes`);
  nonowner and anonymous are denied. The read is independent of
  writer/validator/new-admission state and annotates post-acceptance revocation
  separately.
- **Idempotency/conflict.** An exact already-committed worker delivery returns the
  original receipt with gates off and the revision revoked. Different bytes or a
  whitespace-only change for the same UUID conflict (`23505`); nothing is
  normalized, rehashed or rewritten.
- **Proof lifecycle.** 300 s DB-clock TTL, 2-per-binding / 8-global live pending
  caps, idempotent identical persist without expiry extension, a bounded in-place
  refresh of an identical scoped row whose TTL has elapsed (same proof id, no new
  row, so a legitimate validator retry after expiry is not refused `23505`),
  rejected summary/scope/revision/size inputs, expired-only 64-row cleanup. An
  expired refresh is an admission and must pass the same live 2-per-binding /
  8-global counts as a new proof; an unexpired identical reuse is not an admission
  and is unchanged.
- **Session slot.** An exclusive session advisory lock (distinct namespace from
  the delivery UUID locks) is acquired by preflight and required by commit; a
  second live session is refused `53000`, and a session that never held the slot
  cannot commit. The token is authenticated before the slot is taken, a repeated
  preflight in the same backend holds at most one count, and release rechecks
  actual lock presence after each successful session unlock so repeated/re-entrant
  holds are drained. PostgreSQL exposes one granted `pg_locks` row per session/key,
  not one row per acquisition, so the drain must not rely on a row count.

## Explicit limitations

These are not fixed by this local prototype and must be qualified before any
hosted/rollout decision:

- **Concurrency/ownership.** The session slot is an in-PostgreSQL session advisory
  lock. It bounds ordinary contention while the pinned backend lives; a backend
  loss releases it before local Rust work necessarily stops (review B2), so no
  global `<=1` validator or HA claim is made. The slot lifecycle is now
  non-stacking per session and release drains repeated/re-entrant holds by
  rechecking actual lock presence, but any role that can run SQL can still compute
  the public key and, inside the trusted-SQL boundary, take the slot.
  Cross-process validation/cancellation and operator-vs-commit row-lock ordering
  were not raced, only the static lock order and the commit/revoke denials were
  exercised. The role tick is a single S14-serving instance.
- **Summary semantics.** SQL treats the summary as opaque bounded bytes and only
  verifies its digest/size. Correspondence between a raw report and a summary is
  the Rust validator's responsibility and is not re-derived here; the prototype's
  proof inputs need not be semantically consistent, matching the accepted
  "API compromise can mint proofs" trust boundary.
- **RLS lock grants.** Guard owners hold latent column-level `UPDATE` and a
  lock-only `FOR UPDATE ... USING (true) WITH CHECK (false)` policy, so they can
  row-lock but not mutate. The helper bodies issue no `UPDATE`. The proof owner
  gains column-level `UPDATE (created_at, expires_at)` on the pending store used
  only by the bounded expired-proof refresh inside `persist_proof_v1`; the scoped
  tuple columns remain immutable. A migration owner who disables the append-only
  trigger on committed rows, or regrants `TRUNCATE`, remains the same explicitly
  trusted operator. The prototype revokes `TRUNCATE` from `service_role`; no
  statement-level truncate trigger is added.
- **Trusted operators.** A database administrator (or migration owner) can always
  disable the trigger or `SET ROLE` to the NOLOGIN owners; that is the same
  explicitly trusted operator boundary the plan records.

## Deferred (not implemented)

HTTP ingress, body admission/deadline, the Rust validator, producer emission,
owner schema-4 import, old-RPC schema-4 parity, history/UI/MCP/export/lifecycle,
status/metrics and any cleanup scheduler remain outside scope. No production
migration version is reserved.
