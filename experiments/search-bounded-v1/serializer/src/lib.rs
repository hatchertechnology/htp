//! Local serializer experiment, not the HTP endpoint or an admission mechanism.
#![cfg(test)]
use serde::{Deserialize, Serialize};
const REQUEST_MAX: usize = 4096;
const RESPONSE_MAX: usize = 16_384;
const ROW_MAX: usize = 1024;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    version: String,
    website_id: String,
    property: String,
    start_date: String,
    end_date: String,
    snapshot_id: Option<String>,
    projection_id: Option<String>,
    cursor: Option<u32>,
    limit: u8,
}

fn parse_request(bytes: &[u8]) -> Result<Request, &'static str> {
    if bytes.len() > REQUEST_MAX {
        return Err("invalid_request");
    }
    let r: Request = serde_json::from_slice(bytes).map_err(|_| "invalid_request")?;
    // serde Option fields otherwise accept omission; exact-field contract requires presence.
    let value: serde_json::Value = serde_json::from_slice(bytes).map_err(|_| "invalid_request")?;
    let object = value.as_object().ok_or("invalid_request")?;
    if ["snapshot_id", "projection_id", "cursor"]
        .iter()
        .any(|key| !object.contains_key(*key))
    {
        return Err("invalid_request");
    }
    // Full UUID/date/property validation is intentionally not implemented here.
    if r.version != "search_queries_v1"
        || !(1..=25).contains(&r.limit)
        || r.website_id.len() != 36
        || r.property.len() > 300
        || r.start_date.len() != 10
        || r.end_date.len() != 10
        || !(matches!(
            (&r.snapshot_id, &r.projection_id, r.cursor),
            (None, None, None)
        ) || matches!(
            (&r.snapshot_id, &r.projection_id, r.cursor),
            (Some(_), Some(_), Some(0..=5000))
        ))
    {
        return Err("invalid_request");
    }
    Ok(r)
}

const COMPLETION_MAX: usize = 65_536;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Completion {
    rows: Vec<CompletionRow>,
}
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CompletionRow {
    query: String,
    clicks: u64,
    impressions: u64,
    ctr: f64,
    position: f64,
}
fn parse_completion(raw: &[u8]) -> Result<Completion, &'static str> {
    // This check is before serde parsing, but the caller already owns this byte slice.
    if raw.len() > COMPLETION_MAX {
        return Err("input_limit");
    }
    let source: Completion = serde_json::from_slice(raw).map_err(|_| "invalid_source")?;
    if source.rows.len() > 25
        || source.rows.iter().any(|r| {
            r.query.len() > 256
                || r.clicks > 9_007_199_254_740_991
                || r.impressions > 9_007_199_254_740_991
                || !r.ctr.is_finite()
                || !(0.0..=1e9).contains(&r.ctr)
                || !r.position.is_finite()
                || !(0.0..=1e9).contains(&r.position)
        })
    {
        return Err("invalid_source");
    }
    Ok(source)
}

#[derive(Clone, Serialize)]
struct Row {
    query: String,
    clicks: u64,
    impressions: u64,
    ctr: f64,
    position: f64,
}
#[derive(Serialize)]
struct Envelope<'a> {
    version: &'static str,
    state: &'static str,
    reason: Option<&'static str>,
    snapshot_id: &'a str,
    projection_id: &'a str,
    fetched_at: &'a str,
    rows: Vec<Row>,
    examined: usize,
    omitted: usize,
    retained: usize,
    has_more: bool,
    next_cursor: Option<usize>,
}

// Input represents at most a selected bounded page, not raw JSON or DB access.
fn serialize_page(input: &[Option<Row>], cursor: usize, retained: usize) -> Vec<u8> {
    assert!(
        input.len() <= 25
            && cursor <= retained
            && retained <= 5000
            && input.len() <= retained - cursor
    );
    let mut out = Envelope {
        version: "search_queries_v1",
        state: "available",
        reason: None,
        snapshot_id: "9223372036854775807",
        projection_id: "00000000-0000-4000-8000-000000000011",
        fetched_at: "2026-10-27T12:00:00.000000Z",
        rows: Vec::new(),
        examined: 0,
        omitted: 0,
        retained,
        has_more: cursor < retained,
        next_cursor: (cursor < retained).then_some(cursor),
    };
    for entry in input {
        let item = entry.as_ref().filter(|r| {
            r.query.len() <= 256
                && r.clicks <= 9_007_199_254_740_991
                && r.impressions <= 9_007_199_254_740_991
                && r.ctr.is_finite()
                && (0.0..=1e9).contains(&r.ctr)
                && r.position.is_finite()
                && (0.0..=1e9).contains(&r.position)
                && serde_json::to_vec(r).is_ok_and(|v| v.len() <= ROW_MAX)
        });
        if let Some(r) = item {
            out.rows.push(r.clone());
        } else {
            out.omitted += 1;
        }
        out.examined += 1;
        let next = cursor + out.examined;
        out.has_more = next < retained;
        out.next_cursor = out.has_more.then_some(next);
        let encoded = serde_json::to_vec(&out).unwrap();
        if encoded.len() > RESPONSE_MAX {
            if item.is_some() {
                out.rows.pop();
            } else {
                out.omitted -= 1;
            }
            out.examined -= 1;
            out.has_more = true;
            out.next_cursor = Some(cursor + out.examined);
            break;
        }
    }
    let bytes = serde_json::to_vec(&out).unwrap();
    assert!(bytes.len() <= RESPONSE_MAX);
    bytes
}

#[cfg(test)]
mod tests {
    use super::*;
    fn valid() -> String {
        r#"{"version":"search_queries_v1","website_id":"00000000-0000-4000-8000-000000000001","property":"sc-domain:www.example.com","start_date":"2026-10-01","end_date":"2026-10-27","snapshot_id":null,"projection_id":null,"cursor":null,"limit":25}"#.to_owned()
    }
    #[test]
    fn strict_raw_input_is_bounded_before_parsing() {
        let body = valid();
        assert!(parse_request(body.as_bytes()).is_ok());
        let padded = format!("{}{}", body, " ".repeat(REQUEST_MAX - body.len()));
        assert!(parse_request(padded.as_bytes()).is_ok());
        assert!(parse_request(format!("{padded} ").as_bytes()).is_err());
        assert!(
            parse_request(
                body.replace("\"limit\":25", "\"limit\":25,\"limit\":1")
                    .as_bytes()
            )
            .is_err()
        );
        assert!(parse_request(body.replace("\"limit\":25", "\"limit\":true").as_bytes()).is_err());
        assert!(parse_request(body.replace("\"cursor\":null,", "").as_bytes()).is_err());
        assert!(
            parse_request(
                body.replace("\"limit\":25", "\"limit\":25,\"owner\":\"forged\"")
                    .as_bytes()
            )
            .is_err()
        );
        assert!(parse_request(&[0xff]).is_err());
    }
    #[test]
    fn completion_checks_raw_cap_before_parse_and_rejects_duplicate_fields() {
        let body = r#"{"rows":[]}"#;
        let exact = format!("{}{}", body, " ".repeat(COMPLETION_MAX - body.len()));
        assert!(parse_completion(exact.as_bytes()).is_ok());
        assert_eq!(
            parse_completion(format!("{exact} ").as_bytes()).unwrap_err(),
            "input_limit"
        );
        assert!(parse_completion(br#"{"rows":[],"rows":[]}"#).is_err());
        assert!(parse_completion(br#"{"rows":[{"query":"a","query":"b","clicks":1,"impressions":2,"ctr":0.2,"position":1}]}"#).is_err());
        let too_many = format!(
            "{{\"rows\":[{}]}}",
            vec![r#"{"query":"a","clicks":1,"impressions":2,"ctr":0.2,"position":1}"#; 26]
                .join(",")
        );
        assert!(parse_completion(too_many.as_bytes()).is_err());
    }
    #[test]
    fn emitted_serde_json_is_bounded_with_escaping_and_cursor() {
        let row = Row {
            query: "\u{0001}".repeat(150),
            clicks: 9_007_199_254_740_991,
            impressions: 9_007_199_254_740_991,
            ctr: 0.123456,
            position: 1_000_000_000.0,
        };
        let input = vec![Some(row); 25];
        let bytes = serialize_page(&input, 0, 25);
        assert!(bytes.len() <= RESPONSE_MAX);
        let parsed: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        let examined = parsed["examined"].as_u64().unwrap();
        assert!(examined > 0 && examined < 25);
        assert_eq!(parsed["next_cursor"], examined);
        assert_eq!(parsed["has_more"], true);
        assert_eq!(
            parsed["rows"].as_array().unwrap().len() as u64 + parsed["omitted"].as_u64().unwrap(),
            examined
        );
    }
    #[test]
    fn oversized_or_invalid_row_is_omitted_not_zero() {
        let row = Row {
            query: "\u{0001}".repeat(256),
            clicks: 1,
            impressions: 2,
            ctr: 0.2,
            position: 2.0,
        };
        let body = serialize_page(&[Some(row), None], 0, 2);
        let p: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(p["rows"].as_array().unwrap().len(), 0);
        assert_eq!(p["omitted"], 2);
        assert_eq!(p["next_cursor"], serde_json::Value::Null);
        let error = serde_json::to_vec(&serde_json::json!({"error":"invalid_request"})).unwrap();
        assert!(error.len() <= RESPONSE_MAX);
    }
}
