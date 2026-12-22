use super::*;
use axum::{
    Json, Router,
    extract::{Query, State},
    http::StatusCode,
    routing::{get, post},
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};
use uuid::Uuid;

const MINE: &str = "7b0d7f0e-5a43-4c57-9a4e-0d1c2b3a4f5e";
const OFF: &str = "99999999-2222-4333-8444-555555555555";
const THEIRS: &str = "11111111-2222-4333-8444-555555555555";
const RANGE: &str = "from=2026-12-01T00:00:00Z&to=2026-12-08T00:00:00Z";

fn mine() -> Uuid {
    MINE.parse().unwrap()
}

/// How the stand-in store answers: 0 rows by query, 1 no data yet, 2 a fault.
#[derive(Clone, Default)]
struct Store {
    mode: Arc<AtomicUsize>,
    seen: Arc<Mutex<Vec<Value>>>,
    rows: Arc<Mutex<HashMap<String, Value>>>,
}

async fn serve(app: Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    url
}

struct Harness {
    url: String,
    store: Store,
    http: reqwest::Client,
}

async fn harness(configured: bool) -> Harness {
    let store = Store::default();
    let o2 = serve(
        Router::new()
            .route(
                "/api/default/_search",
                post(
                    |State(store): State<Store>, Json(body): Json<Value>| async move {
                        store.seen.lock().unwrap().push(body.clone());
                        match store.mode.load(Ordering::SeqCst) {
                            1 => (
                                StatusCode::BAD_REQUEST,
                                Json(json!({"code": 20004, "message": "unknown field 'htp_path'"})),
                            ),
                            2 => (
                                StatusCode::INTERNAL_SERVER_ERROR,
                                Json(json!({"message": "secret upstream detail"})),
                            ),
                            _ => {
                                let sql = body["query"]["sql"].as_str().unwrap().to_owned();
                                let rows = store.rows.lock().unwrap().get(&sql).cloned();
                                (
                                    StatusCode::OK,
                                    Json(json!({"hits": rows.unwrap_or(json!([]))})),
                                )
                            }
                        }
                    },
                ),
            )
            .with_state(store.clone()),
    )
    .await;
    let data = serve(Router::new().route(
        "/rest/v1/websites",
        get(|Query(query): Query<HashMap<String, String>>| async move {
            let id = query["id"].trim_start_matches("eq.").to_owned();
            Json(match id.as_str() {
                MINE => json!([{"id": MINE, "fqdn": "www.example.com", "rum_enabled": true, "rum_key": "k"}]),
                OFF => json!([{"id": OFF, "fqdn": "off.example.com", "rum_enabled": false, "rum_key": null}]),
                _ => json!([]),
            })
        }),
    ))
    .await;
    let websites = crate::websites::WebsiteStore::new(&data, "publishable");
    let client = configured.then(|| crate::o2::O2Client::for_test(&o2));
    Harness {
        url: serve(router(websites, client)).await,
        store,
        http: reqwest::Client::new(),
    }
}

impl Harness {
    async fn get(&self, path: &str) -> (StatusCode, Value, String) {
        let response = self
            .http
            .get(format!("{}{path}", self.url))
            .bearer_auth("user-token")
            .send()
            .await
            .unwrap();
        let status = response.status();
        let text = response.text().await.unwrap();
        (
            status,
            serde_json::from_str(&text).unwrap_or(Value::Null),
            text,
        )
    }
    fn rows(&self, sql: String, rows: Value) {
        self.store.rows.lock().unwrap().insert(sql, rows);
    }
    fn calls(&self) -> usize {
        self.store.seen.lock().unwrap().len()
    }
}

#[test]
fn sql_always_filters_on_website() {
    let id = mine();
    let all = [
        sql::counts(id),
        sql::vitals(id),
        sql::error_count(id),
        sql::daily(id),
        sql::pages(id),
        sql::error_groups(id),
        sql::recent_errors(id),
        sql::forms(id),
    ];
    for query in &all {
        assert!(
            query.contains(&format!("htp_website_id = '{MINE}'")),
            "{query}"
        );
        assert!(query.contains("FROM \"_rumdata\""), "{query}");
        assert!(!query.contains(';'), "{query}");
        assert!(!query.contains("--"), "{query}");
        // The filter sits beside the table, so a subquery cannot escape it.
        assert_eq!(
            query.matches("FROM \"_rumdata\"").count(),
            query.matches("htp_website_id = ").count()
        );
    }
    let other = sql::counts(THEIRS.parse().unwrap());
    assert!(!other.contains(MINE));
}

#[tokio::test]
async fn summary_maps_units_to_ms() {
    let h = harness(true).await;
    h.rows(sql::counts(mine()), json!([{"views": 12, "sessions": 5}]));
    h.rows(
        sql::vitals(mine()),
        json!([{"lcp": 2_500_000_000.0_f64, "inp": 140_000_000.0_f64, "cls": 0.04, "fcp": 1_200_000_000.0_f64, "ttfb": 300_500_000.0_f64}]),
    );
    h.rows(sql::error_count(mine()), json!([{"errors": 3}]));
    h.rows(
        sql::daily(mine()),
        json!([{"day": "2026-12-01T00:00:00", "views": 7, "lcp": 2_000_000_000.0_f64}, {"day": "2026-12-02T00:00:00", "views": 5, "lcp": null}]),
    );
    let (status, body, _) = h
        .get(&format!("/websites/{MINE}/rum/summary?{RANGE}"))
        .await;
    assert_eq!(status, 200);
    assert_eq!(
        body,
        json!({
            "available": true, "enabled": true,
            "views": 12, "sessions": 5, "errors": 3,
            "vitals": {"lcp_ms": 2500.0, "inp_ms": 140.0, "cls": 0.04, "fcp_ms": 1200.0, "ttfb_ms": 300.5},
            "daily": [{"date": "2026-12-01", "views": 7, "lcp_ms": 2000.0}, {"date": "2026-12-02", "views": 5, "lcp_ms": null}]
        })
    );
    let seen = h.store.seen.lock().unwrap();
    for call in seen.iter() {
        assert_eq!(call["query"]["start_time"], 1_796_083_200_000_000_i64);
        assert_eq!(call["query"]["end_time"], 1_796_688_000_000_000_i64);
    }
}

#[tokio::test]
async fn empty_stream_is_available_with_zeros() {
    let h = harness(true).await;
    h.store.mode.store(1, Ordering::SeqCst);
    let (status, body, _) = h
        .get(&format!("/websites/{MINE}/rum/summary?{RANGE}"))
        .await;
    assert_eq!(status, 200);
    assert_eq!(
        body,
        json!({
            "available": true, "enabled": true, "views": 0, "sessions": 0, "errors": 0,
            "vitals": {"lcp_ms": null, "inp_ms": null, "cls": null, "fcp_ms": null, "ttfb_ms": null},
            "daily": []
        })
    );
    for (path, key) in [("pages", "pages"), ("forms", "forms")] {
        let (_, body, _) = h.get(&format!("/websites/{MINE}/rum/{path}?{RANGE}")).await;
        assert_eq!(body, json!({"available": true, "enabled": true, key: []}));
    }
    let (_, body, _) = h.get(&format!("/websites/{MINE}/rum/errors?{RANGE}")).await;
    assert_eq!(
        body,
        json!({"available": true, "enabled": true, "groups": [], "recent": []})
    );
    // "No data yet" is an answer, not a fault: the breaker stays closed.
    h.store.mode.store(0, Ordering::SeqCst);
    let (_, body, _) = h
        .get(&format!(
            "/websites/{MINE}/rum/summary?from=2026-12-02T00:00:00Z&to=2026-12-03T00:00:00Z"
        ))
        .await;
    assert_eq!(body["available"], true);
}

#[tokio::test]
async fn views_survive_a_missing_vitals_column() {
    let h = harness(true).await;
    h.rows(sql::counts(mine()), json!([{"views": 4, "sessions": 2}]));
    // Only the vitals query fails, as it would before any page reported one.
    let o2 = serve(Router::new().route(
        "/api/default/_search",
        post(|Json(body): Json<Value>| async move {
            let sql = body["query"]["sql"].as_str().unwrap().to_owned();
            if sql == sql::counts(mine()) {
                (
                    StatusCode::OK,
                    Json(json!({"hits": [{"views": 4, "sessions": 2}]})),
                )
            } else if sql == sql::vitals(mine()) {
                (
                    StatusCode::BAD_REQUEST,
                    Json(json!({"code": 20004, "message": "unknown field"})),
                )
            } else {
                (StatusCode::OK, Json(json!({"hits": []})))
            }
        }),
    ))
    .await;
    let data = serve(Router::new().route(
        "/rest/v1/websites",
        get(|| async { Json(json!([{"id": MINE, "fqdn": "www.example.com", "rum_enabled": true, "rum_key": "k"}])) }),
    ))
    .await;
    let url = serve(router(
        crate::websites::WebsiteStore::new(&data, "publishable"),
        Some(crate::o2::O2Client::for_test(&o2)),
    ))
    .await;
    let body: Value = reqwest::Client::new()
        .get(format!("{url}/websites/{MINE}/rum/summary?{RANGE}"))
        .bearer_auth("user-token")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(body["views"], 4);
    assert_eq!(body["vitals"]["lcp_ms"], Value::Null);
}

#[tokio::test]
async fn upstream_500_is_unavailable_200() {
    let h = harness(true).await;
    h.store.mode.store(2, Ordering::SeqCst);
    for path in ["summary", "pages", "errors", "forms"] {
        let (status, body, text) = h.get(&format!("/websites/{MINE}/rum/{path}?{RANGE}")).await;
        assert_eq!(status, 200, "{path}");
        assert_eq!(
            body,
            json!({"available": false, "reason": "unavailable"}),
            "{path}"
        );
        assert!(!text.contains("secret"));
    }
}

#[tokio::test]
async fn open_breaker_answers_fast() {
    let h = harness(true).await;
    h.store.mode.store(2, Ordering::SeqCst);
    for day in 1..=3 {
        h.get(&format!(
            "/websites/{MINE}/rum/forms?from=2026-12-0{day}T00:00:00Z&to=2026-12-0{day}T12:00:00Z"
        ))
        .await;
    }
    let before = h.calls();
    let started = Instant::now();
    let (status, body, _) = h.get(&format!("/websites/{MINE}/rum/forms?{RANGE}")).await;
    assert!(
        started.elapsed() < Duration::from_millis(50),
        "{:?}",
        started.elapsed()
    );
    assert_eq!(status, 200);
    assert_eq!(body, json!({"available": false, "reason": "unavailable"}));
    assert_eq!(h.calls(), before);
}

#[tokio::test]
async fn disabled_site_says_disabled() {
    let h = harness(true).await;
    let (status, body, _) = h.get(&format!("/websites/{OFF}/rum/summary?{RANGE}")).await;
    assert_eq!(status, 200);
    assert_eq!(body, json!({"available": false, "reason": "disabled"}));
    assert_eq!(h.calls(), 0);
}

#[tokio::test]
async fn feature_off_says_not_configured() {
    let h = harness(false).await;
    for path in ["summary", "pages", "errors", "forms"] {
        let (status, body, _) = h.get(&format!("/websites/{MINE}/rum/{path}?{RANGE}")).await;
        assert_eq!(status, 200);
        assert_eq!(
            body,
            json!({"available": false, "reason": "not_configured"})
        );
    }
}

#[tokio::test]
async fn other_owner_is_404_and_never_queries_o2() {
    let h = harness(true).await;
    // Warm the cache as the owner, then ask for a website the caller cannot see.
    h.get(&format!("/websites/{MINE}/rum/summary?{RANGE}"))
        .await;
    let before = h.calls();
    for path in ["summary", "pages", "errors", "forms"] {
        let (status, body, _) = h
            .get(&format!("/websites/{THEIRS}/rum/{path}?{RANGE}"))
            .await;
        assert_eq!(status, 404, "{path}");
        assert!(body.get("available").is_none());
    }
    assert_eq!(h.calls(), before);
}

#[tokio::test]
async fn bad_ranges_are_400() {
    let h = harness(true).await;
    for query in [
        "from=2026-11-01T00:00:00Z&to=2026-12-08T00:00:00Z", // over 31 days
        "from=2026-12-08T00:00:00Z&to=2026-12-01T00:00:00Z", // reversed
        "from=2026-12-01T00:00:00Z&to=2026-12-01T00:00:00Z", // empty
        "from=yesterday&to=2026-12-01T00:00:00Z",
        "from=2026-12-01&to=2026-12-02",
    ] {
        let (status, _, _) = h
            .get(&format!("/websites/{MINE}/rum/summary?{query}"))
            .await;
        assert_eq!(status, 400, "{query}");
    }
    assert_eq!(h.calls(), 0);
    let (status, _, _) = h
        .get(&format!(
            "/websites/{MINE}/rum/summary?from=2026-11-07T00:00:00Z&to=2026-12-08T00:00:00Z"
        ))
        .await;
    assert_eq!(status, 200, "exactly 31 days is allowed");
}

#[tokio::test]
async fn default_range_is_7_days() {
    let h = harness(true).await;
    h.get(&format!("/websites/{MINE}/rum/forms")).await;
    let seen = h.store.seen.lock().unwrap();
    let query = &seen[0]["query"];
    assert_eq!(
        query["end_time"].as_i64().unwrap() - query["start_time"].as_i64().unwrap(),
        7 * 24 * 3600 * 1_000_000_i64
    );
    let now = chrono::Utc::now().timestamp_micros();
    assert!((now - query["end_time"].as_i64().unwrap()).abs() < 120 * 1_000_000);
}

#[tokio::test]
async fn pages_are_listed_with_vitals() {
    let h = harness(true).await;
    h.rows(
        sql::pages(mine()),
        json!([{"path": "/pricing", "views": 212, "lcp": 3_400_000_000.0_f64, "inp": 180_000_000.0_f64, "cls": 0.02}, {"path": null, "views": 1, "lcp": null, "inp": null, "cls": null}]),
    );
    let (_, body, _) = h.get(&format!("/websites/{MINE}/rum/pages?{RANGE}")).await;
    assert_eq!(
        body["pages"],
        json!([
            {"path": "/pricing", "views": 212, "lcp_ms": 3400.0, "inp_ms": 180.0, "cls": 0.02},
            {"path": null, "views": 1, "lcp_ms": null, "inp_ms": null, "cls": null}
        ])
    );
}

#[tokio::test]
async fn forms_rate_is_null_without_starts() {
    let h = harness(true).await;
    h.rows(
        sql::forms(mine()),
        json!([{"form": "contact", "path": "/contact", "started": 41, "submitted": 17}, {"form": "search", "path": "/", "started": 0, "submitted": 2}]),
    );
    let (_, body, _) = h.get(&format!("/websites/{MINE}/rum/forms?{RANGE}")).await;
    assert_eq!(
        body["forms"],
        json!([
            {"form": "contact", "path": "/contact", "started": 41, "submitted": 17, "rate": 0.4146},
            {"form": "search", "path": "/", "started": 0, "submitted": 2, "rate": null}
        ])
    );
}

#[tokio::test]
async fn errors_truncates_long_fields() {
    let h = harness(true).await;
    h.rows(
        sql::error_groups(mine()),
        json!([{"message": "m".repeat(900), "n": 4, "pages": 2, "last_seen": 1_796_100_000_000_000_i64}]),
    );
    h.rows(
        sql::recent_errors(mine()),
        json!([{"time": 1_796_100_000_000_000_i64, "message": "boom", "stack": "s".repeat(20_000), "source": "source", "path": "/a", "browser": "Firefox"}]),
    );
    let (_, body, _) = h.get(&format!("/websites/{MINE}/rum/errors?{RANGE}")).await;
    let group = &body["groups"][0];
    assert_eq!(group["message"].as_str().unwrap().chars().count(), 500);
    assert_eq!(group["count"], 4);
    assert_eq!(group["pages"], 2);
    assert_eq!(group["last_seen"], "2026-12-01T04:40:00Z");
    let recent = &body["recent"][0];
    assert_eq!(recent["stack"].as_str().unwrap().chars().count(), 8000);
    assert_eq!(
        json!({"time": recent["time"], "message": recent["message"], "source": recent["source"], "path": recent["path"], "browser": recent["browser"]}),
        json!({"time": "2026-12-01T04:40:00Z", "message": "boom", "source": "source", "path": "/a", "browser": "Firefox"})
    );
}

#[tokio::test]
async fn summary_is_cached_60s() {
    let h = harness(true).await;
    h.rows(sql::counts(mine()), json!([{"views": 1, "sessions": 1}]));
    let (_, first, _) = h
        .get(&format!("/websites/{MINE}/rum/summary?{RANGE}"))
        .await;
    let calls = h.calls();
    assert!(calls > 0);
    let (_, second, _) = h
        .get(&format!("/websites/{MINE}/rum/summary?{RANGE}"))
        .await;
    assert_eq!(h.calls(), calls);
    assert_eq!(first, second);
    assert_eq!(CACHE_TTL, Duration::from_secs(60));
    assert_eq!(MAX_RANGE_DAYS, 31);
}

#[tokio::test]
async fn failures_are_not_cached() {
    let h = harness(true).await;
    h.store.mode.store(2, Ordering::SeqCst);
    let (_, body, _) = h.get(&format!("/websites/{MINE}/rum/forms?{RANGE}")).await;
    assert_eq!(body["available"], false);
    h.store.mode.store(0, Ordering::SeqCst);
    let (_, body, _) = h.get(&format!("/websites/{MINE}/rum/forms?{RANGE}")).await;
    assert_eq!(body["available"], true);
}

/// A store without the named columns, which it reports one at a time, and
/// which fails outright while `down` is set.
async fn sparse_store(absent: &'static [&'static str], down: Arc<AtomicUsize>) -> String {
    serve(Router::new().route(
        "/api/default/_search",
        post(move |Json(body): Json<Value>| {
            let down = down.clone();
            async move {
                if down.load(Ordering::SeqCst) == 1 {
                    return (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({})));
                }
                // Long enough for concurrent queries to overlap.
                tokio::time::sleep(Duration::from_millis(30)).await;
                let sql = body["query"]["sql"].as_str().unwrap().to_owned();
                if let Some(name) = absent.iter().find(|name| sql.contains(**name)) {
                    return (
                        StatusCode::BAD_REQUEST,
                        Json(json!({"code": 20004, "message": format!("unknown field '{name}'")})),
                    );
                }
                let row = json!({"path": "/a", "views": 4, "sessions": 2, "errors": 0,
                    "day": "2026-12-01T00:00:00", "lcp": 1_000_000_000});
                (StatusCode::OK, Json(json!({"hits": [row]})))
            }
        }),
    ))
    .await
}

#[tokio::test]
async fn a_missing_vital_column_leaves_the_rest() {
    let url = sparse_store(
        &["view_interaction_to_next_paint", "view_first_byte"],
        Arc::default(),
    )
    .await;
    let o2 = O2Client::for_test(&url);
    let summary = build_summary(&o2, mine(), 0, 1).await.ok().unwrap();
    assert_eq!(summary["views"], 4);
    assert_eq!(summary["vitals"]["lcp_ms"], 1000.0);
    assert_eq!(summary["vitals"]["inp_ms"], Value::Null);
    let pages = build_pages(&o2, mine(), 0, 1).await.ok().unwrap();
    assert_eq!(pages["pages"][0]["views"], 4);
    assert_eq!(pages["pages"][0]["lcp_ms"], 1000.0);

    let url = sparse_store(&["view_largest_contentful_paint"], Arc::default()).await;
    let summary = build_summary(&O2Client::for_test(&url), mine(), 0, 1)
        .await
        .ok()
        .unwrap();
    assert_eq!(summary["daily"][0]["views"], 4);
}

#[tokio::test]
async fn the_first_load_after_an_outage_succeeds() {
    let down = Arc::new(AtomicUsize::new(1));
    let url = sparse_store(&[], down.clone()).await;
    let o2 = O2Client::for_test(&url).with_open_period(Duration::from_millis(50));
    for build in 0..2 {
        down.store(1, Ordering::SeqCst);
        assert!(build_summary(&o2, mine(), 0, 1).await.is_err());
        assert!(o2.read_breaker_open());
        down.store(0, Ordering::SeqCst);
        tokio::time::sleep(Duration::from_millis(80)).await;
        if build == 0 {
            assert!(build_summary(&o2, mine(), 0, 1).await.is_ok());
        } else {
            assert!(build_errors(&o2, mine(), 0, 1).await.is_ok());
        }
    }
}
