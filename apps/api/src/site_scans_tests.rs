use super::*;
use crate::worker_auth::WorkerAuth;
use axum::{
    Json, Router,
    extract::{Path, RawQuery, State},
    http::{HeaderMap, StatusCode},
    routing::{get, post},
};
use serde_json::{Value, json};
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

const SERVICE_KEY: &str = "service-key-never-on-user-routes";
const WORKER: &str = "worker-credential-xxxxxxxxxxxxxxxx";
const SITE: &str = "7b0d7f0e-5a43-4c57-9a4e-0d1c2b3a4f5e";
const SCAN: &str = "11111111-2222-4333-8444-555555555555";

/// A data API stand-in: records each RPC and worker lookup, and answers with
/// what the test set.
#[derive(Clone)]
struct Upstream {
    calls: Arc<Mutex<Vec<(String, HeaderMap, Value)>>>,
    reply: Arc<Mutex<(u16, Value)>>,
    lookups: Arc<Mutex<Vec<(HeaderMap, String)>>>,
    worker: Arc<Mutex<(u16, Value)>>,
}

impl Upstream {
    fn replying(body: Value) -> Self {
        Self {
            calls: Arc::default(),
            reply: Arc::new(Mutex::new((200, body))),
            lookups: Arc::default(),
            worker: Arc::new(Mutex::new((200, json!([{"id": SCAN}])))),
        }
    }

    fn set(&self, status: u16, body: Value) {
        *self.reply.lock().unwrap() = (status, body);
    }

    async fn serve(&self) -> String {
        serve(
            Router::new()
                .route(
                    "/rest/v1/rpc/{name}",
                    post(
                        |State(me): State<Upstream>,
                         Path(name): Path<String>,
                         headers: HeaderMap,
                         Json(body): Json<Value>| async move {
                            me.calls.lock().unwrap().push((name, headers, body));
                            let (status, body) = me.reply.lock().unwrap().clone();
                            (StatusCode::from_u16(status).unwrap(), Json(body))
                        },
                    ),
                )
                .route(
                    "/rest/v1/seosmith_workers",
                    get(
                        |State(me): State<Upstream>,
                         headers: HeaderMap,
                         RawQuery(query): RawQuery| async move {
                            me.lookups
                                .lock()
                                .unwrap()
                                .push((headers, query.unwrap_or_default()));
                            let (status, body) = me.worker.lock().unwrap().clone();
                            (StatusCode::from_u16(status).unwrap(), Json(body))
                        },
                    ),
                )
                .with_state(self.clone()),
        )
        .await
    }

    fn calls(&self) -> Vec<(String, HeaderMap, Value)> {
        self.calls.lock().unwrap().clone()
    }

    fn lookup_count(&self) -> usize {
        self.lookups.lock().unwrap().len()
    }
}

async fn serve(app: Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    url
}

fn store(data: &str) -> WebsiteStore {
    WebsiteStore::new(data, "publishable")
}

/// The signed-in routes alone, over the stand-in.
async fn owner(upstream: &Upstream) -> String {
    serve(router(store(&upstream.serve().await))).await
}

/// The scanner routes alone; `None` is a closed gate.
async fn scanner(upstream: &Upstream, key: Option<&str>) -> String {
    let store = store(&upstream.serve().await);
    let auth = Arc::new(WorkerAuth::new(store.clone(), key.map(str::to_owned)));
    serve(worker_router(store, auth)).await
}

async fn send(request: reqwest::RequestBuilder) -> (u16, reqwest::header::HeaderMap, String) {
    let response = request.send().await.unwrap();
    let status = response.status().as_u16();
    let headers = response.headers().clone();
    let body = response.text().await.unwrap();
    (status, headers, body)
}

fn parsed(body: &str) -> Value {
    serde_json::from_str(body).unwrap()
}

fn user(method: reqwest::Method, url: &str) -> reqwest::RequestBuilder {
    reqwest::Client::new()
        .request(method, format!("{url}/websites/{SITE}/scans"))
        .bearer_auth("user-token")
}

fn worker(url: &str, path: &str) -> reqwest::RequestBuilder {
    reqwest::Client::new()
        .post(format!("{url}/integrations/seosmith/scans/{path}"))
        .bearer_auth(WORKER)
}

fn requested(outcome: &str, available_at: &Value) -> Value {
    json!({"outcome": outcome, "available_at": available_at, "scan": {"active": null}})
}

#[tokio::test]
async fn request_maps_created_active_and_too_soon() {
    let upstream = Upstream::replying(requested("created", &Value::Null));
    let url = owner(&upstream).await;
    for (outcome, want) in [("created", 202), ("active", 200)] {
        upstream.set(200, requested(outcome, &Value::Null));
        let (status, headers, body) = send(user(reqwest::Method::POST, &url)).await;
        assert_eq!(status, want, "{outcome}");
        assert_eq!(headers["cache-control"], "no-store");
        assert!(!headers.contains_key("retry-after"));
        assert_eq!(parsed(&body), requested(outcome, &Value::Null));
    }

    let soon = (chrono::Utc::now() + chrono::Duration::minutes(20)).to_rfc3339();
    upstream.set(200, requested("too_soon", &json!(soon)));
    let (status, headers, body) = send(user(reqwest::Method::POST, &url)).await;
    assert_eq!(status, 429);
    assert_eq!(headers["cache-control"], "no-store");
    let wait: u64 = headers["retry-after"].to_str().unwrap().parse().unwrap();
    assert!((1190..=1200).contains(&wait), "{wait}");
    let mut expected = requested("too_soon", &json!(soon));
    expected["error"] = json!("This site was scanned less than an hour ago.");
    assert_eq!(parsed(&body), expected);

    // The database clock may differ from this one; the wait stays in the hour.
    for (offset, want) in [(-60, "1"), (7200, "3600")] {
        let at = (chrono::Utc::now() + chrono::Duration::seconds(offset)).to_rfc3339();
        upstream.set(200, requested("too_soon", &json!(at)));
        let (_, headers, _) = send(user(reqwest::Method::POST, &url)).await;
        assert_eq!(headers["retry-after"], want);
    }
}

#[tokio::test]
async fn null_from_the_database_is_404_for_both_user_routes() {
    let upstream = Upstream::replying(Value::Null);
    let url = owner(&upstream).await;
    for method in [reqwest::Method::POST, reqwest::Method::GET] {
        let (status, _, body) = send(user(method, &url)).await;
        assert_eq!(status, 404);
        assert_eq!(parsed(&body), json!({"error": "Website not found."}));
    }
}

#[tokio::test]
async fn user_routes_send_the_callers_token_never_the_service_key() {
    let status = json!({"active": null, "last": null, "scanner_offline": true});
    let upstream = Upstream::replying(status.clone());
    let url = owner(&upstream).await;
    let (code, headers, body) = send(user(reqwest::Method::GET, &url)).await;
    assert_eq!(code, 200);
    assert_eq!(headers["cache-control"], "no-store");
    assert_eq!(parsed(&body), status);
    upstream.set(200, requested("created", &Value::Null));
    send(user(reqwest::Method::POST, &url)).await;

    let calls = upstream.calls();
    let names: Vec<_> = calls.iter().map(|call| call.0.as_str()).collect();
    assert_eq!(names, ["site_scan_status", "request_site_scan"]);
    for (_, headers, args) in calls {
        assert_eq!(headers["authorization"], "Bearer user-token");
        assert_eq!(headers["apikey"], "publishable");
        assert_eq!(args, json!({"p_website_id": SITE}));
    }
    assert_eq!(upstream.lookup_count(), 0);
}

#[tokio::test]
async fn claim_is_200_with_the_exact_body_or_204() {
    let request = json!({
        "request_id": SCAN, "website_id": SITE, "binding_generation": 1,
        "url": "https://www.example.com/", "max_pages": 300, "max_resources": 1000,
        "max_duration_seconds": 3600, "delay_ms": 1000, "check_external_links": false
    });
    let upstream = Upstream::replying(request.clone());
    let url = scanner(&upstream, Some(SERVICE_KEY)).await;
    let (status, headers, body) = send(worker(&url, "claim")).await;
    assert_eq!(status, 200);
    assert_eq!(headers["cache-control"], "no-store");
    assert_eq!(parsed(&body), request);

    upstream.set(200, Value::Null);
    let (status, headers, body) = send(worker(&url, "claim")).await;
    assert_eq!((status, body.as_str()), (204, ""));
    assert_eq!(headers["cache-control"], "no-store");

    let (name, headers, args) = upstream.calls()[0].clone();
    assert_eq!(name, "claim_site_scan");
    assert_eq!(headers["apikey"], SERVICE_KEY);
    assert_eq!(headers["authorization"], format!("Bearer {SERVICE_KEY}"));
    assert_eq!(args, json!({"p_token": WORKER}));
}

#[tokio::test]
async fn report_and_fail_pass_the_path_id_and_code() {
    let upstream = Upstream::replying(json!({"continue": false, "internal": "must not leak"}));
    let url = scanner(&upstream, Some(SERVICE_KEY)).await;
    let (status, headers, body) = send(worker(&url, &format!("{SCAN}/report"))).await;
    assert_eq!(status, 200);
    assert_eq!(headers["cache-control"], "no-store");
    assert_eq!(parsed(&body), json!({"continue": false}));

    upstream.set(200, json!({"ok": true}));
    let longest = "a".repeat(64);
    for code in ["report_byte_limit", longest.as_str()] {
        let request = worker(&url, &format!("{SCAN}/fail")).json(&json!({"code": code}));
        let (status, headers, body) = send(request).await;
        assert_eq!(status, 200, "{code}");
        assert_eq!(headers["cache-control"], "no-store");
        assert_eq!(parsed(&body), json!({"ok": true}));
    }

    let calls = upstream.calls();
    assert_eq!(calls[0].0, "report_site_scan");
    assert_eq!(calls[0].2, json!({"p_token": WORKER, "p_id": SCAN}));
    assert_eq!(calls[1].0, "fail_site_scan");
    assert_eq!(
        calls[1].2,
        json!({"p_token": WORKER, "p_id": SCAN, "p_code": "report_byte_limit"})
    );
}

#[tokio::test]
async fn malformed_code_is_400_without_an_upstream_call() {
    let upstream = Upstream::replying(json!({"ok": true}));
    let url = scanner(&upstream, Some(SERVICE_KEY)).await;
    let long = json!({"code": "a".repeat(65)}).to_string();
    for body in [
        long.as_str(),
        r#"{"code":""}"#,
        r#"{"code":"Upper"}"#,
        r#"{"code":"a-b"}"#,
        r#"{"code":"https://www.example.com/"}"#,
        r#"{"code":"a\n"}"#,
        r#"{"code":7}"#,
        r#"{"code":"ok","url":"x"}"#,
        "{}",
        "not json",
    ] {
        let request = worker(&url, &format!("{SCAN}/fail")).body(body.to_owned());
        let (status, headers, answer) = send(request).await;
        assert_eq!(status, 400, "{body}");
        assert_eq!(headers["cache-control"], "no-store");
        assert_eq!(parsed(&answer), json!({"error": "invalid_code"}), "{body}");
    }
    let huge = worker(&url, &format!("{SCAN}/fail")).body(" ".repeat(4096));
    assert_eq!(send(huge).await.0, 413);
    assert_eq!(upstream.calls().len(), 0);
}

/// A body the route would refuse says nothing to a caller it does not know.
#[tokio::test]
async fn fail_checks_the_gate_and_the_credential_before_the_body() {
    let upstream = Upstream::replying(json!({"ok": true}));
    *upstream.worker.lock().unwrap() = (200, json!([]));
    let closed = scanner(&upstream, None).await;
    let open = scanner(&upstream, Some(SERVICE_KEY)).await;
    for body in ["not json".to_owned(), " ".repeat(4096)] {
        let fail = |url: &str| {
            reqwest::Client::new()
                .post(format!("{url}/integrations/seosmith/scans/{SCAN}/fail"))
                .body(body.clone())
        };
        let (status, _, answer) = send(fail(&closed).bearer_auth(WORKER)).await;
        assert_eq!(status, 503);
        assert_eq!(
            parsed(&answer),
            json!({"error": "policy_receiver_unavailable"})
        );
        assert_eq!(send(fail(&open)).await.0, 401);
        let (status, _, answer) = send(fail(&open).bearer_auth(WORKER)).await;
        assert_eq!(status, 403);
        assert_eq!(parsed(&answer), json!({"error": "invalid_worker"}));
    }
    assert_eq!(upstream.calls().len(), 0);
}

fn every_worker_request(url: &str) -> Vec<reqwest::RequestBuilder> {
    vec![
        worker(url, "claim"),
        worker(url, &format!("{SCAN}/report")),
        worker(url, &format!("{SCAN}/fail")).json(&json!({"code": "scan_error"})),
    ]
}

#[tokio::test]
async fn unknown_credential_is_403_after_one_lookup_and_no_rpc() {
    let upstream = Upstream::replying(json!(null));
    *upstream.worker.lock().unwrap() = (200, json!([]));
    let url = scanner(&upstream, Some(SERVICE_KEY)).await;
    for (done, request) in every_worker_request(&url).into_iter().enumerate() {
        let (status, headers, body) = send(request).await;
        assert_eq!(status, 403);
        assert_eq!(headers["cache-control"], "no-store");
        assert_eq!(parsed(&body), json!({"error": "invalid_worker"}));
        assert_eq!(upstream.lookup_count(), done + 1);
    }
    assert_eq!(upstream.calls().len(), 0);
    let (headers, query) = upstream.lookups.lock().unwrap()[0].clone();
    assert_eq!(headers["apikey"], SERVICE_KEY);
    assert!(query.contains("select=id"));
    assert!(!query.contains(WORKER));
    // A disabled worker passes this pre-check; the database decides.
    assert!(!query.contains("enabled"));
}

#[tokio::test]
async fn closed_gate_is_503_without_a_lookup() {
    let upstream = Upstream::replying(json!(null));
    let url = scanner(&upstream, None).await;
    for request in every_worker_request(&url) {
        let (status, headers, body) = send(request).await;
        assert_eq!(status, 503);
        assert_eq!(headers["cache-control"], "no-store");
        assert_eq!(
            parsed(&body),
            json!({"error": "policy_receiver_unavailable"})
        );
    }
    assert_eq!(upstream.lookup_count(), 0);
    assert_eq!(upstream.calls().len(), 0);
}

#[tokio::test]
async fn a_missing_or_short_bearer_is_401_without_a_lookup() {
    let upstream = Upstream::replying(json!(null));
    let url = scanner(&upstream, Some(SERVICE_KEY)).await;
    let claim = format!("{url}/integrations/seosmith/scans/claim");
    for request in [
        reqwest::Client::new().post(&claim),
        reqwest::Client::new().post(&claim).bearer_auth("short"),
    ] {
        let (status, headers, _) = send(request).await;
        assert_eq!(status, 401);
        assert_eq!(headers["cache-control"], "no-store");
    }
    assert_eq!(upstream.lookup_count(), 0);
}

#[tokio::test]
async fn upstream_failures_are_503_with_fixed_words() {
    let upstream = Upstream::replying(json!(null));
    let url = scanner(&upstream, Some(SERVICE_KEY)).await;
    // A failing lookup, then a failing RPC, then answers of the wrong shape.
    *upstream.worker.lock().unwrap() = (500, json!({"message": "boom"}));
    let (status, _, body) = send(worker(&url, "claim")).await;
    assert_eq!(status, 503);
    assert_eq!(parsed(&body), json!({"error": "unavailable"}));
    *upstream.worker.lock().unwrap() = (200, json!([{"id": SCAN}]));
    upstream.set(500, json!({"message": "database detail"}));
    for request in every_worker_request(&url) {
        let (status, _, body) = send(request).await;
        assert_eq!(status, 503);
        assert_eq!(parsed(&body), json!({"error": "unavailable"}));
    }
    upstream.set(200, json!({"unexpected": true}));
    for request in every_worker_request(&url).into_iter().skip(1) {
        assert_eq!(send(request).await.0, 503);
    }
    // The database, not the lookup, has the last word on a credential.
    upstream.set(403, json!({"code": "42501", "message": "invalid_worker"}));
    for request in every_worker_request(&url) {
        let (status, _, body) = send(request).await;
        assert_eq!(status, 403);
        assert_eq!(parsed(&body), json!({"error": "invalid_worker"}));
    }
}

#[tokio::test]
async fn a_full_lookup_cap_is_503_busy_without_a_lookup() {
    let upstream = Upstream::replying(json!(null));
    let store = store(&upstream.serve().await);
    let auth = Arc::new(WorkerAuth::new(store.clone(), Some(SERVICE_KEY.to_owned())));
    let slots: Vec<_> = (0..4)
        .map(|_| auth.lookup.clone().try_acquire_owned().unwrap())
        .collect();
    let url = serve(worker_router(store, auth.clone())).await;
    let request = worker(&url, "claim").timeout(Duration::from_secs(5));
    let (status, headers, body) = send(request).await;
    assert_eq!(status, 503);
    assert_eq!(headers["retry-after"], "5");
    assert_eq!(parsed(&body), json!({"error": "busy"}));
    assert_eq!(upstream.lookup_count(), 0);
    drop(slots);
}

#[tokio::test]
async fn a_worker_credential_is_refused_on_user_routes() {
    let upstream = Upstream::replying(requested("created", &Value::Null));
    let data = upstream.serve().await;
    let app = serve(crate::app_with_services(
        crate::auth::SupabaseAuth::new(&data),
        store(&data),
    ))
    .await;
    for method in [reqwest::Method::GET, reqwest::Method::POST] {
        let request = reqwest::Client::new()
            .request(method, format!("{app}/websites/{SITE}/scans"))
            .bearer_auth(WORKER);
        let (status, _, body) = send(request).await;
        assert_eq!(status, 401);
        assert!(!body.contains(WORKER));
    }
    assert_eq!(upstream.calls().len(), 0);
    // The scanner routes are mounted in the application, outside user sign-in;
    // with the gate unset they are closed.
    let (status, _, body) = send(worker(&app, "claim")).await;
    assert_eq!(status, 503);
    assert_eq!(
        parsed(&body),
        json!({"error": "policy_receiver_unavailable"})
    );
}
