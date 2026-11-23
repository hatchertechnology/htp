use htp_s14_receiver::{InspectionError, check_reconstructed_rules};
use std::time::{Duration, Instant};
fn check(v: &serde_json::Value) -> Result<(), InspectionError> {
    check_reconstructed_rules(
        &serde_json::to_vec(v).unwrap(),
        Instant::now() + Duration::from_secs(30),
    )
}
fn fixture(name: &str) -> serde_json::Value {
    let p = format!(
        "{}/tests/fixtures/v4-candidate-{name}.json",
        env!("CARGO_MANIFEST_DIR")
    );
    serde_json::from_slice(&std::fs::read(p).unwrap()).unwrap()
}
#[test]
fn fixtures_and_inconsistencies() {
    for name in ["intent", "complete", "partial", "mixed-omitted"] {
        let v = fixture(name);
        assert_eq!(check(&v), Ok(()), "{name}");
        let mut x = v.clone();
        x["policy_guidance"]["candidate"]["coverage"][8]["omitted"] = 999.into();
        assert_eq!(check(&x), Err(InspectionError::SemanticMismatch));
        let mut x = v.clone();
        x["policy_guidance"]["manifest"][12]["candidates"] = serde_json::json!([]);
        assert_eq!(check(&x), Err(InspectionError::SemanticMismatch));
        let mut x = v.clone();
        x["policy_guidance"]["candidate"]["records"]
            .as_array_mut()
            .unwrap()
            .reverse();
        assert_eq!(check(&x), Err(InspectionError::SemanticMismatch));
    }
}
#[test]
fn synthetic_noindex_fact_and_target_status() {
    let mut v = fixture("complete");
    v["pages"][0]["robots"] = "noindex".into();
    let records = v["policy_guidance"]["candidate"]["records"]
        .as_array_mut()
        .unwrap();
    let r = records
        .iter_mut()
        .find(|r| {
            r["category"] == "observation"
                && r["rule_id"] == "noindex"
                && r["source_locator"] == "/pages/0/robots"
        })
        .unwrap();
    r["observed_fact"] = true.into();
    assert_eq!(check(&v), Ok(()));
    let mut changed = v.clone();
    let records = changed["policy_guidance"]["candidate"]["records"]
        .as_array_mut()
        .unwrap();
    let r = records
        .iter_mut()
        .find(|r| {
            r["category"] == "observation"
                && r["rule_id"] == "noindex"
                && r["source_locator"] == "/pages/0/robots"
        })
        .unwrap();
    r["observed_fact"] = false.into();
    assert_eq!(check(&changed), Err(InspectionError::SemanticMismatch));
    let mut changed = v.clone();
    changed["pages"][3]["status"] = 404.into();
    assert_eq!(check(&changed), Err(InspectionError::SemanticMismatch));
}
#[test]
fn advisory_row_order_is_global() {
    let mut v = fixture("complete");
    let records = v["policy_guidance"]["candidate"]["records"]
        .as_array_mut()
        .unwrap();
    records.swap(0, 4);
    assert_eq!(check(&v), Err(InspectionError::SemanticMismatch));
}
