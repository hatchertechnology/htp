//! Offline conformance regressions for the retained successor S14 bundle.
//!
//! These tests read local bytes only. The in-repo URL and coverage vectors run
//! everywhere. The full 61-file successor overlay runs when the cooperating
//! producer worktree or `S14_SUCCESSOR_CONTRACTS` is present; otherwise the test
//! prints a skip and does not pretend the external bundle was checked.

use htp_s14_receiver::{
    Coverage,
    conformance::{
        URL_CASE_COUNT, coverage_label, default_contracts_path, verify_coverage_positives,
        verify_successor_contracts, verify_url_corpus,
    },
};
use std::{
    collections::BTreeMap,
    env, fs,
    path::{Path, PathBuf},
    time::Duration,
};

fn fixtures() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures")
}

fn coverage<'a>(
    evidence: &'a [htp_s14_receiver::conformance::CoverageEvidence],
    case: &str,
) -> &'a htp_s14_receiver::conformance::CoverageEvidence {
    evidence
        .iter()
        .find(|entry| entry.case == case)
        .unwrap_or_else(|| panic!("missing coverage case {case}"))
}

#[test]
fn url_corpus_preserves_historical_labels_and_matches_receiver_decisions() {
    let bytes = fs::read(fixtures().join("url-cases-r2.json")).unwrap();
    let corpus = verify_url_corpus(&bytes).unwrap();
    assert_eq!(corpus.version, "s14-url-candidate-1");
    assert_eq!(corpus.revision, 2);
    assert_eq!(corpus.seed, "https://example.com/");
    assert_eq!(corpus.cases.len(), URL_CASE_COUNT);
    let mut labels = BTreeMap::new();
    for case in &corpus.cases {
        *labels.entry(case.label.as_str()).or_insert(0usize) += 1;
        match case.label.as_str() {
            "in_scope" => assert_eq!(case.decision.as_str(), "in_scope"),
            "out_of_scope" => assert_eq!(case.decision.as_str(), "out_of_scope"),
            "reject" | "reject_noncanonical" => assert_eq!(case.decision.as_str(), "reject"),
            other => panic!("unexpected historical label {other}"),
        }
    }
    assert_eq!(labels.get("in_scope"), Some(&6));
    assert_eq!(labels.get("out_of_scope"), Some(&9));
    assert_eq!(labels.get("reject"), Some(&15));
    assert_eq!(labels.get("reject_noncanonical"), Some(&12));
}

#[test]
fn coverage_positives_match_every_producer_rule_and_preserve_partial_unknown() {
    let evidence = verify_coverage_positives(
        &fixtures().join("s14-finding-coverage-v1"),
        Duration::from_secs(30),
    )
    .unwrap();
    assert_eq!(evidence.len(), 4);

    let complete_missing = coverage(&evidence, "complete-missing-h1.json");
    assert_eq!(complete_missing.historical_audit, "complete");
    assert_eq!(complete_missing.audit, Coverage::CompleteVerified);
    assert_eq!(complete_missing.complete, 88);
    assert_eq!(complete_missing.unknown, 0);
    assert_eq!(complete_missing.missing_h1_findings, 1);
    assert_eq!(
        complete_missing.missing_h1_coverage,
        Coverage::CompleteVerified
    );
    assert_eq!(
        complete_missing.reported_rules,
        [
            "deadend",
            "little_content",
            "missing_description",
            "missing_h1",
            "missing_language",
            "short_title"
        ]
    );

    let complete_clean = coverage(&evidence, "complete-clean-h1.json");
    assert_eq!(complete_clean.audit, Coverage::CompleteVerified);
    assert_eq!(complete_clean.complete, 88);
    assert_eq!(complete_clean.missing_h1_findings, 0);
    assert_eq!(
        complete_clean.missing_h1_coverage,
        Coverage::CompleteVerified
    );

    let partial_missing = coverage(&evidence, "partial-missing-h1.json");
    assert_eq!(partial_missing.historical_audit, "partial");
    assert_eq!(partial_missing.audit, Coverage::UnknownPartial);
    assert_eq!(partial_missing.complete, 0);
    assert_eq!(partial_missing.unknown, 88);
    assert_eq!(partial_missing.missing_h1_findings, 1);
    assert_eq!(
        partial_missing.missing_h1_coverage,
        Coverage::UnknownPartial
    );

    let partial_clean = coverage(&evidence, "partial-clean-h1.json");
    assert_eq!(partial_clean.historical_audit, "partial");
    assert_eq!(partial_clean.audit, Coverage::UnknownPartial);
    assert_eq!(partial_clean.complete, 63);
    assert_eq!(partial_clean.unknown, 25);
    assert_eq!(partial_clean.missing_h1_findings, 0);
    assert_eq!(
        partial_clean.missing_h1_coverage,
        Coverage::CompleteVerified
    );
    assert_eq!(
        partial_clean.reported_rules,
        [
            "little_content",
            "missing_description",
            "missing_language",
            "short_title"
        ]
    );
    assert_eq!(coverage_label(partial_clean.audit), "unknown");
    assert_eq!(
        coverage_label(partial_clean.missing_h1_coverage),
        "complete"
    );
}

#[test]
fn successor_bundle_is_checked_when_the_cooperating_tree_is_present() {
    let contracts = env::var_os("S14_SUCCESSOR_CONTRACTS")
        .map(PathBuf::from)
        .or_else(default_contracts_path);
    let Some(contracts) = contracts else {
        eprintln!(
            "skip: cooperating producer fixtures/contracts tree not present; \
             set S14_SUCCESSOR_CONTRACTS to run the full successor check"
        );
        return;
    };
    let evidence = verify_successor_contracts(&contracts, Duration::from_secs(30)).unwrap();
    assert_eq!(evidence.files.len(), 61);
    assert_eq!(evidence.label_count("accept"), 27);
    assert_eq!(evidence.label_count("reference"), 13);
    assert_eq!(evidence.label_count("reject"), 20);
    assert_eq!(evidence.label_count("reject_url_profile_idn"), 1);
    assert_eq!(evidence.accepted_reports_checked, 27);
    assert_eq!(evidence.url_corpus.cases.len(), 42);
    assert_eq!(evidence.coverage.len(), 4);
    assert_eq!(
        evidence.files.iter().filter(|file| file.checked).count(),
        27
    );
    for file in &evidence.files {
        assert_eq!(
            file.checked,
            file.historical_label == "accept",
            "{}",
            file.path
        );
    }
}
