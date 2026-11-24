use htp_s14_receiver::check_compatibility_findings;
use serde_json::{Value, json};
use std::time::{Duration, Instant};

fn check(v: &Value) -> bool {
    check_compatibility_findings(
        &serde_json::to_vec(v).unwrap(),
        Instant::now() + Duration::from_secs(30),
    )
    .is_ok()
}
#[test]
fn reconstructed_fields_and_unsupported_details() {
    let original: Value =
        serde_json::from_str(include_str!("fixtures/v4-candidate-complete.json")).unwrap();
    assert!(check(&original));
    let i = original["findings"]
        .as_array()
        .unwrap()
        .iter()
        .position(|f| f["rule"] == "little_content")
        .unwrap();
    for field in ["key", "url", "severity", "evidence", "evidence_items"] {
        let mut changed = original.clone();
        changed["findings"][i][field] = json!("ordinary changed value");
        assert!(!check(&changed), "{field}");
    }
    let mut changed = original.clone();
    changed["findings"][i]["details"]["classification"] = json!("policy_violation");
    assert!(!check(&changed));
    changed = original.clone();
    changed["findings"][i]["details"]["note"] = json!("ordinary retained metadata");
    assert!(check(&changed));
    changed = original.clone();
    changed["findings"].as_array_mut().unwrap().remove(i);
    assert!(!check(&changed));
    changed = original.clone();
    changed["findings"][i]["rule"] = json!("missing_hreflang_xdefault");
    assert!(!check(&changed));
}
#[test]
fn intent_and_observation_are_distinct() {
    let mut report: Value =
        serde_json::from_str(include_str!("fixtures/v4-candidate-complete.json")).unwrap();
    report["pages"][0]["robots"] = json!("noindex");
    assert!(check(&report)); // Observation alone creates no compatibility violation.
    report["policy_guidance"]["config"]["require_indexable"] = json!(true);
    assert!(!check(&report)); // Explicit intent requires the producer finding.
}
