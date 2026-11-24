# Wave 1 S14 successor conformance reconcile

Status: local review candidate, not pushed and not activated.
Branch: `wave1/s14-conformance-reconcile`
Base: `4561cfd` (reviewed schema-4 receiver foundation, admission closed)
Code commit: `0f4ad21`
Producer evidence: adjacent `w1-s14-admission-bundle-r2`, successor overlay
`d3addba`, coverage/source-adequacy `d2a9257`; producer
`scripts/verify-s14-successor.py` still reproduces the bundle.

## Scope kept

- Receiver crate only: one conformance module, one example entry, one
  integration test, crate README and the vendored producer coverage README.
- No `apps/api` route, admission constructor, activation, capability, proof
  writer, SQL/RLS, migration, native DB, display, export or producer changes.
- No attack probes, exploit development, authentication bypass, fuzzing, live
  access, push or subagents. Historical negative/reference fixtures are
  preserved and labeled but not exercised.

## Stale README reconciliation

The PR84 README said independent successor URL-bundle semantic equality was the
next phase and described `inspect` as if it were the whole receiver. The code
already had `check_source_bindings`, `check_consistency`,
`check_reconstructed_rules`, `check_scalar_advisories`,
`check_compatibility_findings` and `finding_coverage_batch`, plus a local
42-case URL test and a partial positive-report example. The README now:

- separates `inspect` from the independent check functions;
- replaces the stale “complete URL bundle equality” next step with a concrete
  successor-conformance section and leaves only the DB/role/RLS/proof phases;
- states that the vendored coverage README was synced to producer `d2a9257`
  (the safe-direction limits section was missing).

## Genuine gap and concrete check implemented

The old `successor_positives` example trusted the successor manifest for its
labels and hashes. It did not independently prove that the successor was the
pinned original bundle plus the one agreed relabel. A successor manifest could
therefore relabel a reject as accept, or change the original byte/hash table,
and the old entry would still run (or skip) according to the changed labels.

The new `conformance` module closes that source-semantic gap:

- reads the pinned original `s14-wire-1-candidate/manifest.json`
  (`24916860…`) and requires the successor `s14-worker-slice-r2/manifest.json`
  (`03c31ee3…`) to be an exact overlay: same 61 names and order, same byte
  lengths and SHA-256 values, and the same historical labels;
- permits exactly one relabel: original `accept` for
  `v4-candidate-url-normalization.json` becomes `reject_url_profile_idn`; any
  other relabel fails;
- reads and pins `url42.json` (`65b7160a…`) and `ingress.json` (`f2db22c0…`);
  ingress is byte-pinned only because its expectations are worker admission, not
  receiver semantics.

It also adds exact per-rule coverage equality (not just aggregate counts), and
preserves `historical_audit` beside the verified audit state.

No additional report-level source-semantic gap was found for the retained
normal positives: the existing independent checks already pass all 27. A blanket
full-population comparison was deliberately not added because several historical
positives are intentionally partial/omitted; coverage claims, not an
unconditional full-population assertion, decide those cases.

## Reproducible evidence

Command:

```sh
cargo run --offline --locked -p htp-s14-receiver \
  --example successor_conformance -j1
```

Observed (`/tmp/s14-conformance.log`, exit 0):

```text
successor_manifest_sha256=03c31ee3175c1dfc44ef74fdf2ba4fdafc1d7c2f5ed61495d80f9c196eba1a10
original_manifest_sha256=2491686040291c370cae4c1aa19d536c22c3ce084b6257c1ce13eea0a33112ae
url_corpus_sha256=65b7160adb3888ea4b8209354861ad281260f34d0186ecab2010abddad9ee975
ingress_vectors_sha256=f2db22c0b8b832a0325acf75b9912632123d67d83e12e4fde5d90dd6aff0271c
url_version=s14-url-candidate-1 url_revision=2 url_seed=https://example.com/ url_cases=42
result=ok successor_files=61 accepted=27 reference=13 reject=20 reject_url_profile_idn=1 url_cases=42 coverage_cases=4
```

- 61 files: every raw byte length and SHA-256 matched both the successor entry
  and the pinned original manifest entry.
- 27 `accept` reports passed `inspect`, `check_source_bindings`,
  `check_consistency`, `check_reconstructed_rules`, `check_scalar_advisories`,
  `check_compatibility_findings`, and `finding_coverage_batch`. With no coverage
  extension, all 88 rules and the audit stayed `unknown`; nothing was promoted
  to clean.
- 42 URL cases preserved all historical labels and matched the receiver:
  `in_scope=6`, `out_of_scope=9`, `reject=15`, `reject_noncanonical=12`.
- 4 coverage positives matched every producer rule, audit and finding set:
  `complete-missing-h1` `complete 88/0` (`missing_h1` finding visible),
  `complete-clean-h1` `complete 88/0`, `partial-missing-h1`
  `partial→unknown 0/88` (`missing_h1` finding visible, coverage unknown), and
  `partial-clean-h1` `partial→unknown 63/25` with `missing_h1` complete.
  Reported-rule sets also matched the producer manifests exactly.

Producer-side determinism was rechecked independently:

```sh
cd /mnt/storage/worktrees/w1-s14-admission-bundle-r2
python3 scripts/verify-s14-successor.py
# verified original manifest and 61 entries, URL42, ingress vectors, and deterministic successor manifest
```

## Local checks

```sh
cargo test --offline --locked -p htp-s14-receiver -j1
# 73 passed, 0 failed (includes 3 conformance tests; the 61-file bundle ran)
cargo fmt --all --check
# pass
cargo clippy --offline --locked -p htp-s14-receiver \
  --lib --test conformance --example successor_conformance -j1 -- -D warnings
# pass
```

`cargo clippy --workspace --all-targets -- -D warnings` still hits the
pre-existing `saved_summary.rs:345` `unchecked_time_subtraction` lint. That lint
is present unchanged at base `4561cfd` in the adjacent
`w1-s14-receiver-foundation` worktree, so it is not introduced by this change.

## Files

- `crates/s14-receiver/src/conformance.rs` (new source-semantic conformance)
- `crates/s14-receiver/tests/conformance.rs` (new regressions)
- `crates/s14-receiver/examples/successor_conformance.rs` (renamed/expanded
  from `successor_positives.rs`)
- `crates/s14-receiver/src/lib.rs` (module export only)
- `crates/s14-receiver/README.md`
- `crates/s14-receiver/tests/fixtures/s14-finding-coverage-v1/README.md`
  (docs-only sync to `d2a9257`; fixture bytes unchanged)

## Remaining outcome

- Receiver admission remains closed; `validate_for_admission` still returns
  `SemanticValidationNotImplemented`, and the example creates no authority.
- Historical `reference` and `reject` vectors remain preserved labels, not
  exercised positive semantics. The one IDN relabel is pinned.
- Full source validation, the remaining inherited finding populations, website
  authorization, authenticated provenance, native role/RLS/proof/commit SQL,
  the API route and activation remain separate work.
- Requesting review from `t2wc`; no push or activation is authorized.