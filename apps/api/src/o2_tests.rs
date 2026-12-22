use super::*;
use axum::{
    Json, Router,
    extract::{Query, State},
    http::{HeaderMap, StatusCode},
    routing::post,
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

#[derive(Clone, Default)]
struct Seen(Arc<Mutex<Vec<(HashMap<String, String>, HeaderMap, String)>>>);

async fn fake(app: Router) -> (String, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (url, server)
}

#[test]
fn timeouts_match_the_design() {
    assert_eq!(READ_TIMEOUT, Duration::from_secs(3));
    assert_eq!(INGEST_TIMEOUT, Duration::from_secs(5));
    assert_eq!(BREAKER_THRESHOLD, 3);
    assert_eq!(BREAKER_OPEN_FOR, Duration::from_secs(30));
}

#[test]
fn breaker_opens_after_three_failures() {
    let breaker = Breaker::new(3, Duration::from_secs(30));
    breaker.record(false);
    breaker.record(false);
    assert!(breaker.allow());
    breaker.record(false);
    assert!(!breaker.allow());
    assert!(breaker.is_open());
}

#[test]
fn breaker_half_opens_once() {
    let breaker = Breaker::new(3, Duration::from_millis(50));
    for _ in 0..3 {
        breaker.record(false);
    }
    assert!(!breaker.allow());
    std::thread::sleep(Duration::from_millis(60));
    assert!(breaker.allow());
    assert!(!breaker.allow());
    breaker.record(true);
    assert!(breaker.allow());
    assert!(!breaker.is_open());
}

#[test]
fn a_failed_probe_reopens_the_breaker() {
    let breaker = Breaker::new(3, Duration::from_millis(50));
    for _ in 0..3 {
        breaker.record(false);
    }
    std::thread::sleep(Duration::from_millis(60));
    assert!(breaker.allow());
    breaker.record(false);
    assert!(!breaker.allow());
}

#[test]
fn an_abandoned_probe_does_not_hold_the_breaker_open_forever() {
    let breaker = Breaker::new(3, Duration::from_millis(50));
    for _ in 0..3 {
        breaker.record(false);
    }
    std::thread::sleep(Duration::from_millis(60));
    assert!(breaker.allow()); // probe starts and is never recorded
    std::thread::sleep(Duration::from_millis(60));
    assert!(breaker.allow());
}

#[test]
fn success_resets_the_count() {
    let breaker = Breaker::new(3, Duration::from_secs(30));
    breaker.record(false);
    breaker.record(false);
    breaker.record(true);
    breaker.record(false);
    breaker.record(false);
    assert!(breaker.allow());
    assert!(!breaker.is_open());
}

#[tokio::test]
async fn search_times_out_and_counts() {
    let (url, server) = fake(Router::new().route(
        "/api/default/_search",
        post(|| async {
            tokio::time::sleep(Duration::from_secs(5)).await;
            Json(json!({"hits": []}))
        }),
    ))
    .await;
    let client = O2Client::for_test(&url).with_timeouts(Duration::from_millis(150));
    for _ in 0..3 {
        let started = Instant::now();
        assert!(matches!(
            client.search("select 1", 0, 1, 1).await,
            Err(O2Error::Timeout)
        ));
        assert!(started.elapsed() < Duration::from_secs(1));
    }
    let started = Instant::now();
    assert!(matches!(
        client.search("select 1", 0, 1, 1).await,
        Err(O2Error::Open)
    ));
    assert!(started.elapsed() < Duration::from_millis(50));
    server.abort();
}

#[tokio::test]
async fn missing_column_is_not_a_failure() {
    let (url, server) = fake(Router::new().route(
        "/api/default/_search",
        post(|| async {
            (
                StatusCode::BAD_REQUEST,
                Json(json!({"code": 20004, "message": "unknown field 'x'"})),
            )
        }),
    ))
    .await;
    let client = O2Client::for_test(&url);
    for _ in 0..5 {
        assert!(matches!(
            client.search("select x", 0, 1, 1).await,
            Err(O2Error::MissingColumn)
        ));
    }
    assert!(!client.read_breaker_open());
    server.abort();
}

#[tokio::test]
async fn missing_stream_is_not_a_failure() {
    let (url, server) = fake(Router::new().route(
        "/api/default/_search",
        post(|| async {
            (
                StatusCode::BAD_REQUEST,
                Json(json!({"code": 20002, "message": "Search stream not found: _rumdata"})),
            )
        }),
    ))
    .await;
    let client = O2Client::for_test(&url);
    assert!(matches!(
        client.search("select x", 0, 1, 1).await,
        Err(O2Error::MissingColumn)
    ));
    server.abort();
}

#[tokio::test]
async fn search_sends_the_query_and_returns_hits() {
    let seen = Seen::default();
    let (url, server) = fake(
        Router::new()
            .route(
                "/api/default/_search",
                post(
                    |State(seen): State<Seen>,
                     Query(query): Query<HashMap<String, String>>,
                     headers: HeaderMap,
                     body: String| async move {
                        seen.0.lock().unwrap().push((query, headers, body));
                        Json(json!({"hits": [{"views": 2}]}))
                    },
                ),
            )
            .with_state(seen.clone()),
    )
    .await;
    let client = O2Client::for_test(&url);
    let hits = client.search("select 1", 10, 20, 7).await.unwrap();
    assert_eq!(hits, vec![json!({"views": 2})]);
    let seen = seen.0.lock().unwrap();
    assert_eq!(seen[0].0.get("type").map(String::as_str), Some("logs"));
    assert!(
        seen[0].1["authorization"]
            .to_str()
            .unwrap()
            .starts_with("Basic ")
    );
    let body: Value = serde_json::from_str(&seen[0].2).unwrap();
    assert_eq!(
        body,
        json!({"query": {"sql": "select 1", "start_time": 10, "end_time": 20, "from": 0, "size": 7}})
    );
    drop(seen);
    server.abort();
}

#[tokio::test]
async fn ingest_sends_token_and_user_agent() {
    let seen = Seen::default();
    let (url, server) = fake(
        Router::new()
            .route(
                "/rum/v1/default/rum",
                post(
                    |State(seen): State<Seen>,
                     Query(query): Query<HashMap<String, String>>,
                     headers: HeaderMap,
                     body: String| async move {
                        seen.0.lock().unwrap().push((query, headers, body));
                        StatusCode::ACCEPTED
                    },
                ),
            )
            .with_state(seen.clone()),
    )
    .await;
    let client = O2Client::for_test(&url);
    client
        .ingest(
            &[("o2source".to_owned(), "browser".to_owned())],
            Some("Browser/1.0"),
            "{\"a\":1}".to_owned(),
        )
        .await
        .unwrap();
    let seen = seen.0.lock().unwrap();
    let (query, headers, body) = &seen[0];
    assert_eq!(
        query.get("o2-api-key").map(String::as_str),
        Some("test-rum-token")
    );
    assert_eq!(query.get("o2source").map(String::as_str), Some("browser"));
    assert_eq!(headers["user-agent"], "Browser/1.0");
    assert!(headers.get("x-forwarded-for").is_none());
    assert!(headers.get("forwarded").is_none());
    assert!(headers.get("authorization").is_none());
    assert_eq!(body, "{\"a\":1}");
    drop(seen);
    server.abort();
}

#[tokio::test]
async fn search_never_exposes_upstream_text() {
    let (url, server) = fake(Router::new().route(
        "/api/default/_search",
        post(|| async { (StatusCode::INTERNAL_SERVER_ERROR, "secret detail") }),
    ))
    .await;
    let client = O2Client::for_test(&url);
    let error = client.search("select 1", 0, 1, 1).await.unwrap_err();
    assert!(matches!(error, O2Error::Status(500)));
    assert!(!format!("{error:?}").contains("secret"));
    server.abort();
}

#[tokio::test]
async fn a_rejected_batch_does_not_open_the_ingest_breaker() {
    // A 400 means the server answered; one site's bad batch must not stop the rest.
    let (url, server) = fake(Router::new().route(
        "/rum/v1/default/rum",
        post(|| async { StatusCode::BAD_REQUEST }),
    ))
    .await;
    let client = O2Client::for_test(&url);
    for _ in 0..5 {
        assert!(matches!(
            client.ingest(&[], None, "{}".to_owned()).await,
            Err(O2Error::Status(400))
        ));
    }
    assert!(!client.ingest_breaker_open());
    server.abort();
}

#[tokio::test]
async fn refused_credentials_open_the_ingest_breaker() {
    let (url, server) = fake(Router::new().route(
        "/rum/v1/default/rum",
        post(|| async { StatusCode::FORBIDDEN }),
    ))
    .await;
    let client = O2Client::for_test(&url);
    for _ in 0..3 {
        let _ = client.ingest(&[], None, "{}".to_owned()).await;
    }
    assert!(matches!(
        client.ingest(&[], None, "{}".to_owned()).await,
        Err(O2Error::Open)
    ));
    server.abort();
}

#[test]
fn config_needs_every_setting() {
    fn full(skip: &'static str) -> impl Fn(&str) -> Option<String> {
        move |name: &str| {
            (name != skip).then(|| match name {
                "HTP_RUM_O2_URL" => "https://o2.internal.example".to_owned(),
                _ => "value".to_owned(),
            })
        }
    }
    assert!(O2Client::from_lookup(full("HTP_RUM_O2_TLS_NAME")).is_some());
    for required in [
        "HTP_RUM_O2_URL",
        "HTP_RUM_O2_ORG",
        "HTP_RUM_INGEST_TOKEN",
        "HTP_RUM_QUERY_USER",
        "HTP_RUM_QUERY_TOKEN",
    ] {
        assert!(
            O2Client::from_lookup(full(required)).is_none(),
            "{required}"
        );
    }
    assert!(O2Client::from_lookup(|_| None).is_none());
}

#[test]
fn tls_name_replaces_the_host_but_keeps_the_port() {
    assert_eq!(
        endpoint("https://o2.cluster.internal:8443/", Some("o2.example.net")).unwrap(),
        (
            "https://o2.example.net:8443".to_owned(),
            Some((
                "o2.example.net".to_owned(),
                "o2.cluster.internal:8443".to_owned()
            ))
        )
    );
    assert_eq!(
        endpoint("https://o2.cluster.internal", Some("o2.example.net")).unwrap(),
        (
            "https://o2.example.net".to_owned(),
            Some((
                "o2.example.net".to_owned(),
                "o2.cluster.internal:443".to_owned()
            ))
        )
    );
    assert_eq!(
        endpoint("https://o2.cluster.internal/", None).unwrap(),
        ("https://o2.cluster.internal".to_owned(), None)
    );
    assert!(endpoint("not a url", None).is_none());
    assert!(endpoint("ftp://x", None).is_none());
}

#[test]
fn plain_http_is_for_this_machine_only() {
    assert!(endpoint("http://o2.example.test:5080", None).is_none());
    assert!(endpoint("http://o2.example.test", Some("o2.example.test")).is_none());
    assert!(endpoint("http://127.0.0.1:5080", None).is_some());
    assert!(endpoint("http://localhost:5080", None).is_some());
    assert!(endpoint("https://o2.example.test", None).is_some());
}
