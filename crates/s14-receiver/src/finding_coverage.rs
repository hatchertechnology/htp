//! Conservative, local verification of a versioned finding-coverage claim.
//!
//! The top-level `finding_coverage` extension is a producer *declaration*. The
//! receiver independently recomputes the pinned audit + policy finding
//! population for the retained pages and compares it, including multiplicity.
//! An absent extension, an unsupported version, an absent check or an
//! unverifiable prerequisite means the corresponding absence claim is unknown;
//! positive observations always stay visible. A verified `complete` check whose
//! expected population is empty is the only route to a clean rule result, and a
//! globally `complete` audit never implies a globally clean report.
use crate::{InspectionError as E, full_population, inspect, projection};
use serde::Deserialize;
use serde_json::{Value, value::RawValue};
use std::time::Instant;

/// Result of verifying one absence claim.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Coverage {
    /// The pinned expected population for the rule/audit was independently
    /// reproduced from retained source and the claim matches.
    CompleteVerified,
    /// No verified complete claim exists; absence is unknown.
    UnknownPartial,
}
/// Verified per-rule coverage plus the verified global audit state.
#[derive(Debug, PartialEq, Eq)]
pub struct FindingCoverage {
    /// Retained observations for the selected rule; never hidden by coverage.
    pub reported_findings: usize,
    /// Per-rule coverage for the requested rule.
    pub coverage: Coverage,
    /// Global population coverage. `CompleteVerified` means the full pinned
    /// population was reproduced, not that the report has no findings.
    pub audit: Coverage,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Extension {
    version: u64,
    audit: String,
    checks: Vec<Check>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Check {
    rule_id: String,
    status: String,
}
#[derive(Deserialize)]
struct Report<'a> {
    #[serde(borrow)]
    findings: Vec<&'a RawValue>,
    #[serde(default, deserialize_with = "present_extension")]
    finding_coverage: Option<Extension>,
}
fn present_extension<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<Extension>, D::Error> {
    Extension::deserialize(d).map(Some)
}
#[derive(Deserialize)]
struct Rule<'a> {
    #[serde(borrow)]
    rule: &'a str,
}

/// Rules whose expected population depends on other retained pages or edges.
/// Mirrors the pinned producer's `GRAPH_RULES`; every other catalogue rule is
/// treated as item-local. A graph rule is complete only when the retained graph
/// is complete and every required target is observed.
const GRAPH_RULES: &[&str] = &[
    "broken_resource",
    "insecure_resource",
    "external_link_broken",
    "external_link_redirect",
    "external_link",
    "external_target",
    "duplicate_title",
    "duplicate_description",
    "duplicate_content",
    "broken_internal_link",
    "redirect_chain",
    "redirect_loop",
    "orphan_page",
    "mixed_incoming_rel",
    "nofollow_indexable",
    "canonical_to_error",
    "canonical_to_redirect",
    "canonical_to_noindex",
    "canonical_chain",
    "hreflang_return_missing",
    "hreflang_to_error",
    "hreflang_to_redirect",
    "hreflang_to_noindex",
    "hreflang_noncanonical",
    "pagination_not_linked",
];

fn html(p: &Value) -> bool {
    p["content_type"].as_str().is_some_and(|c| {
        matches!(
            c.split(';')
                .next()
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase()
                .as_str(),
            "text/html" | "application/xhtml+xml" | "application/vnd.wap.xhtml+xml"
        )
    })
}

/// Strict successful-HTML observation used for graph targets and the seed.
fn page_observable(p: &Value) -> bool {
    p["is_resource"].as_bool() == Some(false)
        && p["status"]
            .as_u64()
            .is_some_and(|s| (200..300).contains(&s))
        && html(p)
        && p["extraction_truncated"].as_bool() == Some(false)
        && p["blocked_by_robots"].as_bool() == Some(false)
        && p["error"].is_null()
}

/// Any observed non-resource response (successful HTML or not).
fn page_observed(p: &Value) -> bool {
    p["is_resource"].as_bool() == Some(false)
        && p["status"].as_u64().is_some()
        && p["error"].is_null()
        && p["blocked_by_robots"].as_bool() == Some(false)
}

fn page_target_observed(pages: &[Value], url: &str) -> bool {
    pages
        .iter()
        .any(|t| t["url"].as_str() == Some(url) && page_observable(t))
}

fn resource_target_observed(pages: &[Value], url: &str) -> bool {
    pages.iter().any(|t| {
        t["url"].as_str() == Some(url)
            && t["is_resource"].as_bool() == Some(true)
            && t["status"].as_u64().is_some()
            && t["error"].is_null()
            && t["blocked_by_robots"].as_bool() == Some(false)
    })
}

/// A policy coverage row is complete only when the retained declaration says so
/// and the omitted count is present and exactly zero. A missing or malformed
/// omitted count is never treated as zero.
fn row_complete(row: &Value) -> bool {
    row.get("complete").and_then(Value::as_bool) == Some(true)
        && row.get("omitted").and_then(Value::as_u64) == Some(0)
}

fn coverage_rows(v: &Value) -> Result<&Vec<Value>, E> {
    v["policy_guidance"]["candidate"]["coverage"]
        .as_array()
        .ok_or(E::Shape)
}

/// Item-local prerequisite: retained pages are observed and at least one
/// successful HTML page and the usable seed are present. It deliberately does
/// not require a completed crawl: the claim is scoped to the retained pages and
/// a partial audit still leaves global absence unknown. A truncated 2xx HTML
/// page withholds the claim because item-local extraction may be incomplete.
fn item_sources_adequate(v: &Value, deadline: Instant) -> Result<bool, E> {
    let pages = v["pages"].as_array().ok_or(E::Shape)?;
    let seed = v["request"]["url"].as_str().ok_or(E::Shape)?;
    let mut html_observed = false;
    for p in pages {
        if Instant::now() >= deadline {
            return Err(E::Deadline);
        }
        if p["is_resource"].as_bool().ok_or(E::Shape)? {
            continue;
        }
        if !page_observed(p) {
            return Ok(false);
        }
        if html(p) {
            if p["extraction_truncated"].as_bool() != Some(false) {
                return Ok(false);
            }
            html_observed = true;
        }
    }
    Ok(html_observed
        && pages
            .iter()
            .any(|p| p["url"].as_str() == Some(seed) && page_observable(p)))
}

/// Any URL retained twice, or as both a page and a resource, is ambiguous for
/// the retained graph; a graph/global absence claim cannot rely on it.
fn unique_pages(pages: &[Value]) -> Result<bool, E> {
    let mut seen = std::collections::HashSet::new();
    for p in pages {
        let url = p["url"].as_str().ok_or(E::Shape)?;
        if !seen.insert(url.to_owned()) {
            return Ok(false);
        }
    }
    Ok(true)
}

/// Graph prerequisite: a completed frontier-exhausted crawl, item sources,
/// unique page identities including the seed, and observed targets for every
/// edge, resource relationship, redirect, canonical and alternate the graph
/// rules consult. Missing or ambiguous targets and unresolved redirects stay
/// unknown. The page-local part is shared with global.
fn graph_sources_adequate(v: &Value, deadline: Instant) -> Result<bool, E> {
    if v["coverage_complete"].as_bool() != Some(true)
        || v["outcome"].as_str() != Some("completed")
        || v["stop_reason"].as_str() != Some("frontier_exhausted")
        || !item_sources_adequate(v, deadline)?
    {
        return Ok(false);
    }
    let pages = v["pages"].as_array().ok_or(E::Shape)?;
    let seed = v["request"]["url"].as_str().ok_or(E::Shape)?;
    let Ok(seed_url) = url::Url::parse(seed) else {
        return Ok(false);
    };
    if !unique_pages(pages)? {
        return Ok(false);
    }
    if !pages
        .iter()
        .any(|p| p["url"].as_str() == Some(seed) && page_observable(p))
    {
        return Ok(false);
    }
    let check_external = v["request"]["check_external_links"].as_bool() == Some(true);
    for p in pages {
        if Instant::now() >= deadline {
            return Err(E::Deadline);
        }
        if p["is_resource"].as_bool() != Some(false) || !html(p) {
            continue;
        }
        let page_url = p["url"].as_str().ok_or(E::Shape)?;
        for link in p["links"].as_array().ok_or(E::Shape)? {
            let target = link["url"].as_str().ok_or(E::Shape)?;
            let external =
                url::Url::parse(target).is_ok_and(|u| u.host_str() != seed_url.host_str());
            let observed = page_target_observed(pages, target);
            if external {
                if !check_external || !observed {
                    return Ok(false);
                }
            } else if !observed {
                return Ok(false);
            }
        }
        for relationship in p["relationships"].as_array().ok_or(E::Shape)? {
            if relationship["resource"].as_bool() == Some(true)
                && !resource_target_observed(pages, relationship["url"].as_str().ok_or(E::Shape)?)
            {
                return Ok(false);
            }
        }
        let redirect = p["redirect"]
            .as_str()
            .or_else(|| p["refresh_target"].as_str());
        if let Some(target) = redirect
            && target != page_url
            && !page_target_observed(pages, target)
        {
            return Ok(false);
        }
        if let Some(canonical) = p["canonical"].as_str()
            && canonical != page_url
            && !page_target_observed(pages, canonical)
        {
            return Ok(false);
        }
        for alternate in p["alternates"].as_array().ok_or(E::Shape)? {
            let target = alternate["url"].as_str().ok_or(E::Shape)?;
            if target != page_url && !page_target_observed(pages, target) {
                return Ok(false);
            }
        }
    }
    Ok(true)
}

/// Per-check prerequisite. Every policy row for the rule must be complete; a
/// rule can carry several rows (for example observation and policy-violation
/// `noindex`). Graph rules additionally need the graph prerequisite; item-local
/// rules need only the page-local prerequisite, so a complete local check
/// survives an unrelated partial edge.
fn check_adequate(v: &Value, rule: &str, deadline: Instant) -> Result<bool, E> {
    let rows = coverage_rows(v)?;
    let mut policy_complete = true;
    for row in rows.iter().filter(|r| r["rule_id"] == rule) {
        policy_complete &= row_complete(row);
    }
    if !policy_complete {
        return Ok(false);
    }
    if GRAPH_RULES.contains(&rule) {
        return graph_sources_adequate(v, deadline);
    }
    item_sources_adequate(v, deadline)
}

/// Global prerequisite: the graph prerequisite plus every policy coverage row
/// complete. A complete audit needs both this and full population equality.
fn global_adequate(v: &Value, deadline: Instant) -> Result<bool, E> {
    if !graph_sources_adequate(v, deadline)? {
        return Ok(false);
    }
    Ok(coverage_rows(v)?.iter().all(row_complete))
}

/// Validate the extension shape before interpreting absence. Returns `false`
/// when the version is not understood (treated as absent = unknown).
///
/// # Errors
/// Rejects malformed members, unknown rule ids, duplicate/unsorted checks,
/// invalid status strings and a `complete` audit that does not cover the full
/// pinned catalogue.
fn validate_extension(extension: &Extension, catalogue: &[String]) -> Result<bool, E> {
    if extension.version != 1 {
        return Ok(false);
    }
    if !matches!(extension.audit.as_str(), "complete" | "partial")
        || extension.checks.len() > catalogue.len()
        || extension
            .checks
            .iter()
            .any(|c| !matches!(c.status.as_str(), "complete" | "unknown"))
        || extension
            .checks
            .windows(2)
            .any(|w| w[0].rule_id >= w[1].rule_id)
        || extension
            .checks
            .iter()
            .any(|c| catalogue.binary_search(&c.rule_id).is_err())
    {
        return Err(E::Shape);
    }
    // A complete audit must enumerate every catalogue rule as complete; a
    // partial audit may omit checks (omitted = unknown).
    if extension.audit == "complete"
        && (extension.checks.len() != catalogue.len()
            || extension.checks.iter().any(|c| c.status != "complete"))
    {
        return Err(E::Shape);
    }
    Ok(true)
}

fn canonical(finding: &full_population::ExpectedFinding) -> Result<String, E> {
    serde_json::to_string(finding).map_err(|_| E::Shape)
}
fn canonical_all(findings: &[full_population::ExpectedFinding]) -> Result<Vec<String>, E> {
    let mut out = findings
        .iter()
        .map(canonical)
        .collect::<Result<Vec<_>, _>>()?;
    out.sort_unstable();
    Ok(out)
}
fn parse_finding(raw: &str) -> Result<full_population::ExpectedFinding, E> {
    serde_json::from_str(raw).map_err(|_| E::Shape)
}
fn retained_matching(
    report: &Report<'_>,
    rule: &str,
) -> Result<Vec<full_population::ExpectedFinding>, E> {
    report
        .findings
        .iter()
        .filter_map(|raw| {
            serde_json::from_str::<Rule<'_>>(raw.get())
                .ok()
                .filter(|r| r.rule == rule)
                .map(|_| raw)
        })
        .map(|raw| parse_finding(raw.get()))
        .collect()
}
fn expected_for(
    expected: &[full_population::ExpectedFinding],
    rule: &str,
) -> Vec<full_population::ExpectedFinding> {
    expected
        .iter()
        .filter(|f| f.rule == rule)
        .cloned()
        .collect()
}

/// Verifies a v1 `finding_coverage` claim for `rule_id` against the pinned
/// audit + policy population recomputed from retained source.
///
/// # Errors
/// Returns inspection errors, a malformed extension (`Shape`) or a `complete`
/// claim contradicted by population equality (`SemanticMismatch`).
pub fn finding_coverage(
    input: &[u8],
    rule_id: &str,
    deadline: Instant,
) -> Result<FindingCoverage, E> {
    inspect(input, deadline)?;
    let report: Report<'_> = serde_json::from_slice(input).map_err(|_| E::Shape)?;
    let catalogue = full_population::catalogue();
    let extension = match &report.finding_coverage {
        Some(extension) if validate_extension(extension, &catalogue)? => Some(extension),
        _ => None,
    };
    let mut reported_findings = 0usize;
    for raw in &report.findings {
        if Instant::now() >= deadline {
            return Err(E::Deadline);
        }
        let rule: Rule<'_> = serde_json::from_str(raw.get()).map_err(|_| E::Shape)?;
        if rule.rule == rule_id {
            reported_findings += 1;
        }
    }
    let mut result = FindingCoverage {
        reported_findings,
        coverage: Coverage::UnknownPartial,
        audit: Coverage::UnknownPartial,
    };
    let Some(extension) = extension else {
        return Ok(result);
    };
    let rule_claimed = extension
        .checks
        .iter()
        .any(|c| c.rule_id == rule_id && c.status == "complete");
    if extension.audit != "complete" && !rule_claimed {
        return Ok(result);
    }
    // Each absence claim needs independent reproduction and its own source
    // prerequisite. Without both the claim stays unverified/unknown.
    // Parse the selected projection once for both prerequisite decisions.
    let projected = projection::project(input)?;
    let rule_adequate = rule_claimed && check_adequate(&projected, rule_id, deadline)?;
    let audit_adequate = extension.audit == "complete" && global_adequate(&projected, deadline)?;
    if !rule_adequate && !audit_adequate {
        return Ok(result);
    }
    let expected = full_population::expected_population(input, deadline)?;
    if rule_adequate {
        let retained = retained_matching(&report, rule_id)?;
        if canonical_all(&retained)? != canonical_all(&expected_for(&expected, rule_id))? {
            return Err(E::SemanticMismatch);
        }
        result.coverage = Coverage::CompleteVerified;
    }
    if audit_adequate {
        let retained = report
            .findings
            .iter()
            .map(|raw| parse_finding(raw.get()))
            .collect::<Result<Vec<_>, _>>()?;
        if canonical_all(&retained)? != canonical_all(&expected)? {
            return Err(E::SemanticMismatch);
        }
        result.audit = Coverage::CompleteVerified;
    }
    Ok(result)
}
