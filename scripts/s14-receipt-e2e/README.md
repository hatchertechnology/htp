# S14 cooperative end-to-end native receipt integration fixture

**Local-only, default-off, network-none.** This fixture is the missing semantic
half of the SQL prototype at `scripts/s14-native-receipts` (commit `fcc1ce1`).
That prototype pairs a synthetic 742-byte `report-complete.json` with a summary
copied from a *different* retained report, so it exercises the SQL receipt/proof/
read machinery but never the genuine raw-to-summary pairing.

This fixture instead pairs the **same** bona fide retained schema-4 report with
the canonical summary the pinned receiver derives from it:

| Role | Artifact | Bytes | SHA-256 |
| --- | --- | ---: | --- |
| Raw retained report | `crates/s14-receiver/tests/fixtures/v4-candidate-complete.json` | 45958 | `2c59c8eff03997d98f7ad1c49d513a030faf6bd37fa3edbee52e76d8606e25a1` |
| Canonical summary v5 | derived by the receiver from that report | 7711 | `f55ee1b3390b05a33e2001dd7b3f5891e099698d331942b9e56bf0e68c9c5b27` |

The summary is not vendored: `run.sh` derives it at run time from the pinned
source with the receiver's own `saved_summary` example, then verifies the
receiver-reported `source_sha256`/`source_bytes` and summary digest/size against
the pins and the receiver's own `s14-saved-summary-v1/manifest.json`.

## Pins

| Component | Pin |
| --- | --- |
| Receiver (HTP PR84, draft) | commit `4561cfda4aafc6a56d428dbdb8cc1916e8d91ed4` in adjacent worktree `w1-s14-receiver-foundation` |
| Native SQL prototype | content digests enforced by `run.sh`: `schema.sql` `ef73e5352eb7e66f3f4fd8ebbe5c0005bbeaa3ac113a80c28517a5342a7e00ea`, `seed.sql` `6f5dc98710bc33f63974641fe08cdd5769372ed13e4fa52bc5cf0d2c129321f4`, `tests_helpers.sql` `07a5ce4fb1ed823893d6087f1626c254f44ab71b226382be4297a328630c0fa2` (reused unmodified; no self-referential commit pin) |
| Genuine report identity | `request_id=00000000-0000-4000-8000-000000000001`, `website_id=00000000-0000-4000-8000-000000000002`, `binding_generation=1`, `fqdn=example.com` |

The genuine report's `website_id`, `binding_generation` and `fqdn` already match
the prototype seed. The only identity the fixture changes is the delivery UUID:
it uses the report's own `request_id` (`...0001`) instead of the prototype's
synthetic `...00d1`, because the commit path binds `request.request_id` to the
delivery UUID. No fixture bytes are rewritten and no seed value is altered.

## Run

```sh
scripts/s14-receipt-e2e/run.sh
```

Environment overrides (all optional):

- `S14_RECEIVER_WORKTREE` — path to the pinned receiver worktree (default
  `../w1-s14-receiver-foundation` relative to the repo root).
- `S14_NATIVE_RECEIPTS_DIR` — path to the reused SQL prototype (default
  `scripts/s14-native-receipts`).
- `S14_RECEIVER_TARGET` — cargo target dir for the receiver build (default
  `/var/tmp/s14-receipt-e2e-target`).

Requires `podman`, the local image
`public.ecr.aws/supabase/postgres:17.11.0.004` (`--pull=never`), `cargo` with
the offline registry, and `jq`. The container is `--network none` and is always
removed; the temp dir is always removed.

## What it proves

- **Genuine pairing.** The summary is derived by the receiver from the exact
  retained report; the receiver reports the pinned source digest/length and
  summary digest/length, and the receiver manifest pins the same case.
- **Exact receipt.** Commit returns exactly
  `{delivery_id, sha256, accepted:true}` for the genuine bytes.
- **Exact bytes.** The stored `raw_report`/`summary` byte-equal the submission;
  the owner read returns the exact retained/downloaded raw bytes, digest and
  summary.
- **Idempotent committed reread.** The success acknowledgement is deliberately
  lost, the client retries the same delivery, and the retry returns the
  identical receipt with no second row, no payload rewrite and no leaked proof.
  The owner reread after the retry returns the same exact bytes.
- **Denials.** Nonowner and anonymous reads are denied on the same report.
- **Conflict.** A different byte string for the same delivery conflicts
  (`23505`) and never rewrites the stored row.

## Reused, not duplicated

The fixture does **not** reimplement receiver rules and does **not** modify the
prototype under review. It loads `scripts/s14-native-receipts/schema.sql`,
`seed.sql` and `tests_helpers.sql` by path and drives the existing
`acquire_worker_slot_preflight` / `persist_proof_v1` / `commit_worker_v1` /
`seosmith_audit_detail` interface. The receiver is invoked only through its
published `saved_summary` example.

## Limitations

- **Prototype interface corrected and re-run.** Independent reviews A/B of
  `fcc1ce1` required a fix for the hard-coded `(4,'s14-url-1')` revision fence
  (F1) and the expired identical re-persist path (F2), a decision and trigger for
  schema-4 UPDATE/DELETE immutability (F3), row-kind identity on committed retry
  (F4) and the session-slot lifecycle (F5). Those landed at `4eb7e1e`. The later
  Sol/Pi review of `91dd557` added live-cap checks to expired refresh, real
  reentrant-lock drain semantics, and a `service_role` `TRUNCATE` revocation;
  this fixture was re-run against the corrected prototype and its final release
  assertion expects the non-stacking, single-release slot.
- **SQL cannot prove semantic correspondence.** The receiver derivation
  establishes that the summary belongs to the retained report; SQL only stores
  and returns the opaque bounded bytes and verifies their digest/size. This
  matches the accepted "API compromise can mint proofs" boundary.
- **Single session.** The ingress session advisory lock now holds at most once
  per session (a repeated preflight does not stack) and release rechecks actual
  lock presence to drain repeated/re-entrant holds; the fixture asserts the
  ordinary single-release teardown. No cross-process race, backend loss or HA
  behaviour is claimed.
- **No hosted operation.** No migration, grant, endpoint, PostgREST exposure,
  receiver route, schema activation, credential, network path, subagent, push or
  merge is exercised. The receiver route remains unconditionally unavailable and
  schema-4 admission remains closed.

## Cleanup

`run.sh` removes the `s14-receipt-e2e-<pid>` container and the
`.s14-receipt-e2e.*` temp dir on exit (success or failure). No repository file
outside `scripts/s14-receipt-e2e/` is written.
