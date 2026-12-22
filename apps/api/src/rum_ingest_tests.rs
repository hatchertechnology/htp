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
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
};

const KEY: &str = "0123456789abcdef0123456789abcdef";
const SITE_ID: &str = "7b0d7f0e-5a43-4c57-9a4e-0d1c2b3a4f5e";
const FORWARD: &str =
    "/rum/v1/default/rum?o2source=browser&o2-api-key=htp&batch_time=1&o2-request-id=r1";

fn site() -> Site {
    Site {
        id: SITE_ID.parse().unwrap(),
        fqdn: "www.example.com".to_owned(),
    }
}

fn rewrite(body: &str, site: &Site, country: Option<&str>) -> (String, usize) {
    rewrite_batch(body, site, country, &FieldRegistry::new(FIELD_CAP))
}

#[test]
fn origin_matches_apex_and_www() {
    for (origin, fqdn) in [
        ("https://www.example.com", "www.example.com"),
        ("https://example.com", "www.example.com"),
        ("https://www.example.com", "example.com"),
        ("https://EXAMPLE.com:443", "example.com"),
    ] {
        assert!(origin_allowed(origin, fqdn), "{origin} for {fqdn}");
    }
    for origin in [
        "http://example.com",
        "https://evil-example.com",
        "https://example.com.evil.net",
        "https://a.www.example.com",
        "https://example.com:8443",
        "https://example.com/path",
        "https://user@example.com",
        "null",
        "",
    ] {
        assert!(!origin_allowed(origin, "example.com"), "{origin}");
    }
    assert!(!origin_allowed(
        "https://www.www.example.com",
        "www.example.com"
    ));
}

#[test]
fn forward_accepts_only_the_rum_track() {
    assert!(parse_forward("/rum/v1/default/rum?o2source=browser&batch_time=1").is_some());
    assert!(parse_forward("/rum/v1/default/rum").is_some());
    for refused in [
        "/rum/v1/default/replay",
        "/rum/v1/default/logs",
        "/api/default/_search",
        "//evil/rum/v1/x/rum",
        "/rum/v1/default/rum/extra",
        "/rum/v1//rum",
        "/rum/v1/../rum",
        "https://evil.example/rum/v1/default/rum",
        "",
    ] {
        assert!(parse_forward(refused).is_none(), "{refused}");
    }
}

#[test]
fn forward_drops_client_keys() {
    let forward = parse_forward(
        "/rum/v1/default/rum?o2-api-key=abc&oo-api-key=def&x=1&o2source=browser&_o2.api=fetch&o2-evp-origin=browser&o2-evp-origin-version=0.4.4&o2-request-id=r&batch_time=5",
    )
    .unwrap();
    let names: Vec<&str> = forward
        .params
        .iter()
        .map(|(name, _)| name.as_str())
        .collect();
    assert_eq!(
        names,
        [
            "o2source",
            "_o2.api",
            "o2-evp-origin",
            "o2-evp-origin-version",
            "o2-request-id",
            "batch_time"
        ]
    );
}

#[test]
fn rewrite_overwrites_identity() {
    let line = json!({
        "type": "view",
        "application": {"id": "attacker"},
        "service": "attacker",
        "htp_website_id": "attacker",
        "htp": {"website_id": "attacker"},
        "HTP-Website-Id": "attacker",
        "view": {"url": "https://www.example.com/pricing?x=1#top"}
    })
    .to_string();
    let (out, kept) = rewrite(&line, &site(), Some("US"));
    assert_eq!(kept, 1);
    let value: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(value["application"]["id"], SITE_ID);
    assert_eq!(value["htp_website_id"], SITE_ID);
    assert_eq!(value["service"], "www.example.com");
    assert_eq!(value["htp_country"], "US");
    assert_eq!(value["htp_path"], "/pricing");
    assert!(value.get("htp").is_none());
    assert!(value.get("HTP-Website-Id").is_none());
    assert!(!out.contains("attacker"));
}

#[test]
fn rewrite_drops_bad_lines() {
    let body = "{\"type\":\"view\"}\nnot json\n[1,2]\n\n{\"type\":\"error\"}\n";
    let (out, kept) = rewrite(body, &site(), None);
    assert_eq!(kept, 2);
    assert_eq!(out.lines().count(), 2);
    for line in out.lines() {
        assert!(serde_json::from_str::<Value>(line).unwrap().is_object());
    }
}

#[test]
fn rewrite_adds_country_only_when_valid() {
    let with = |country| {
        let (out, _) = rewrite("{\"type\":\"view\"}", &site(), country);
        serde_json::from_str::<Value>(&out).unwrap()
    };
    assert_eq!(with(Some("US"))["htp_country"], "US");
    for absent in [
        Some("XX1"),
        Some("u"),
        Some("T1"),
        Some("XX"),
        Some("us\n"),
        None,
    ] {
        assert!(with(absent).get("htp_country").is_none(), "{absent:?}");
    }
}

#[test]
fn rewrite_bounds_the_path() {
    let long = format!("https://www.example.com/{}", "a".repeat(2000));
    let line = json!({"type": "view", "view": {"url": long}}).to_string();
    let (out, _) = rewrite(&line, &site(), None);
    let value: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(value["htp_path"].as_str().unwrap().len(), 512);
    let (out, _) = rewrite("{\"view\":{\"url\":\"not a url\"}}", &site(), None);
    assert!(
        serde_json::from_str::<Value>(&out)
            .unwrap()
            .get("htp_path")
            .is_none()
    );
}

#[derive(Clone, Default)]
struct Fakes {
    lookups: Arc<AtomicUsize>,
    batches: Arc<Mutex<Vec<(HashMap<String, String>, HeaderMap, String)>>>,
    o2_status: Arc<AtomicUsize>,
    db_delay_ms: Arc<AtomicUsize>,
    db_active: Arc<AtomicUsize>,
    db_peak: Arc<AtomicUsize>,
}

struct Harness {
    url: String,
    fakes: Fakes,
    http: reqwest::Client,
    tasks: Vec<tokio::task::JoinHandle<()>>,
}

impl Drop for Harness {
    fn drop(&mut self) {
        for task in &self.tasks {
            task.abort();
        }
    }
}

async fn serve(app: Router) -> (String, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    (
        url,
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() }),
    )
}

async fn harness() -> Harness {
    harness_tuned(BODY_TIMEOUT, LOOKUP_CAP).await
}

async fn harness_tuned(body_timeout: std::time::Duration, lookup_cap: usize) -> Harness {
    let fakes = Fakes::default();
    fakes.o2_status.store(202, Ordering::SeqCst);
    let (o2_url, o2) = serve(
        Router::new()
            .route(
                "/rum/v1/default/rum",
                post(
                    |State(fakes): State<Fakes>,
                     Query(query): Query<HashMap<String, String>>,
                     headers: HeaderMap,
                     body: String| async move {
                        fakes.batches.lock().unwrap().push((query, headers, body));
                        StatusCode::from_u16(
                            u16::try_from(fakes.o2_status.load(Ordering::SeqCst)).unwrap(),
                        )
                        .unwrap()
                    },
                ),
            )
            .with_state(fakes.clone()),
    )
    .await;
    let (db_url, db) =
        serve(
            Router::new()
                .route(
                    "/rest/v1/rpc/rum_site",
                    post(
                        |State(fakes): State<Fakes>,
                         headers: HeaderMap,
                         Json(args): Json<Value>| async move {
                            fakes.lookups.fetch_add(1, Ordering::SeqCst);
                            let active = fakes.db_active.fetch_add(1, Ordering::SeqCst) + 1;
                            fakes.db_peak.fetch_max(active, Ordering::SeqCst);
                            let delay = fakes.db_delay_ms.load(Ordering::SeqCst) as u64;
                            if delay > 0 {
                                tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
                            }
                            fakes.db_active.fetch_sub(1, Ordering::SeqCst);
                            assert_eq!(headers["authorization"], "Bearer service-fixture");
                            if args["p_key"] == KEY {
                                Json(json!([{"id": SITE_ID, "fqdn": "www.example.com"}]))
                            } else {
                                Json(json!([]))
                            }
                        },
                    ),
                )
                .with_state(fakes.clone()),
        )
        .await;
    let state = IngestState::new(
        crate::o2::O2Client::for_test(&o2_url),
        Lookup::new(&db_url, "service-fixture").with_cap(lookup_cap),
        "https://api.example.test",
    )
    .with_body_timeout(body_timeout);
    let (url, app) = serve(router_with(state)).await;
    Harness {
        url,
        fakes,
        http: reqwest::Client::new(),
        tasks: vec![o2, db, app],
    }
}

impl Harness {
    fn post(
        &self,
        key: &str,
        origin: Option<&str>,
        body: impl Into<reqwest::Body>,
    ) -> reqwest::RequestBuilder {
        let mut request = self
            .http
            .post(format!("{}/rum/i/{key}", self.url))
            .query(&[("o2forward", FORWARD)])
            .header("content-type", "text/plain;charset=UTF-8")
            .header("user-agent", "Browser/9")
            .header("cf-ipcountry", "DE")
            .header("cf-connecting-ip", "203.0.113.9")
            .header("x-forwarded-for", "203.0.113.9")
            .body(body);
        if let Some(origin) = origin {
            request = request.header("origin", origin);
        }
        request
    }
    fn batches(&self) -> usize {
        self.fakes.batches.lock().unwrap().len()
    }
}

const ORIGIN: &str = "https://www.example.com";
const LINE: &str = "{\"type\":\"view\",\"application\":{\"id\":\"client\"},\"view\":{\"url\":\"https://www.example.com/a\"}}";

#[tokio::test]
async fn unknown_key_is_404() {
    let h = harness().await;
    let unknown = "f".repeat(32);
    assert_eq!(
        h.post(&unknown, Some(ORIGIN), LINE)
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
    // A key of the wrong shape is refused without asking the database.
    let before = h.fakes.lookups.load(Ordering::SeqCst);
    assert_eq!(
        h.post("short", Some(ORIGIN), LINE)
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
    assert_eq!(h.fakes.lookups.load(Ordering::SeqCst), before);
    assert_eq!(h.batches(), 0);
}

#[tokio::test]
async fn missing_origin_is_403() {
    let h = harness().await;
    assert_eq!(h.post(KEY, None, LINE).send().await.unwrap().status(), 403);
    assert_eq!(h.batches(), 0);
}

#[tokio::test]
async fn wrong_origin_is_403() {
    let h = harness().await;
    let response = h
        .post(KEY, Some("https://evil.example"), LINE)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 403);
    assert!(
        response
            .headers()
            .get("access-control-allow-origin")
            .is_none()
    );
    assert_eq!(h.batches(), 0);
}

#[tokio::test]
async fn body_over_256_kib_is_413() {
    let h = harness().await;
    let body = format!(
        "{{\"type\":\"view\",\"pad\":\"{}\"}}",
        "a".repeat(256 * 1024)
    );
    assert_eq!(
        h.post(KEY, Some(ORIGIN), body)
            .send()
            .await
            .unwrap()
            .status(),
        413
    );
    assert_eq!(h.batches(), 0);
}

#[tokio::test]
async fn over_500_lines_is_413() {
    let h = harness().await;
    let body = vec!["{\"type\":\"view\"}"; 501].join("\n");
    assert_eq!(
        h.post(KEY, Some(ORIGIN), body)
            .send()
            .await
            .unwrap()
            .status(),
        413
    );
    let body = vec!["{\"type\":\"view\"}"; 500].join("\n");
    assert_eq!(
        h.post(KEY, Some(ORIGIN), body)
            .send()
            .await
            .unwrap()
            .status(),
        202
    );
    assert_eq!(h.batches(), 1);
}

#[tokio::test]
async fn accepted_batch_is_202_with_cors() {
    let h = harness().await;
    let response = h.post(KEY, Some(ORIGIN), LINE).send().await.unwrap();
    assert_eq!(response.status(), 202);
    assert_eq!(response.headers()["access-control-allow-origin"], ORIGIN);
    assert_eq!(response.headers()["vary"], "Origin");
    assert!(response.text().await.unwrap().is_empty());
    let batches = h.fakes.batches.lock().unwrap();
    let (query, headers, body) = &batches[0];
    let sent: Value = serde_json::from_str(body).unwrap();
    assert_eq!(sent["application"]["id"], SITE_ID);
    assert_eq!(sent["htp_website_id"], SITE_ID);
    assert_eq!(sent["htp_country"], "DE");
    assert_eq!(sent["htp_path"], "/a");
    assert_eq!(query["o2-api-key"], "test-rum-token");
    assert_eq!(query["o2source"], "browser");
    assert_eq!(query["o2-request-id"], "r1");
    assert_eq!(headers["user-agent"], "Browser/9");
    for private in [
        "x-forwarded-for",
        "cf-connecting-ip",
        "forwarded",
        "origin",
        "cookie",
    ] {
        assert!(headers.get(private).is_none(), "{private}");
    }
}

#[tokio::test]
async fn preflight_is_answered_for_the_site_only() {
    let h = harness().await;
    let options = |origin: &'static str| {
        h.http
            .request(reqwest::Method::OPTIONS, format!("{}/rum/i/{KEY}", h.url))
            .header("origin", origin)
            .header("access-control-request-method", "POST")
            .send()
    };
    let allowed = options(ORIGIN).await.unwrap();
    assert_eq!(allowed.status(), 204);
    assert_eq!(allowed.headers()["access-control-allow-origin"], ORIGIN);
    assert_eq!(allowed.headers()["access-control-allow-methods"], "POST");
    assert_eq!(allowed.headers()["access-control-max-age"], "600");
    assert_eq!(options("https://evil.example").await.unwrap().status(), 403);
}

#[tokio::test]
async fn other_tracks_are_dropped_with_202() {
    let h = harness().await;
    for forward in ["/rum/v1/default/replay?x=1", "/rum/v1/default/logs", ""] {
        let response = h
            .http
            .post(format!("{}/rum/i/{KEY}", h.url))
            .query(&[("o2forward", forward)])
            .header("origin", ORIGIN)
            .body(LINE)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 202, "{forward}");
    }
    assert_eq!(h.batches(), 0);
}

#[tokio::test]
async fn upstream_failure_is_still_202() {
    let h = harness().await;
    h.fakes.o2_status.store(500, Ordering::SeqCst);
    let response = h.post(KEY, Some(ORIGIN), LINE).send().await.unwrap();
    assert_eq!(response.status(), 202);
    assert_eq!(response.headers()["access-control-allow-origin"], ORIGIN);
}

#[tokio::test]
async fn open_breaker_skips_upstream() {
    let h = harness().await;
    h.fakes.o2_status.store(503, Ordering::SeqCst);
    for _ in 0..3 {
        assert_eq!(
            h.post(KEY, Some(ORIGIN), LINE)
                .send()
                .await
                .unwrap()
                .status(),
            202
        );
    }
    assert_eq!(h.batches(), 3);
    assert_eq!(
        h.post(KEY, Some(ORIGIN), LINE)
            .send()
            .await
            .unwrap()
            .status(),
        202
    );
    assert_eq!(h.batches(), 3);
}

#[tokio::test]
async fn rate_limit_drops_with_202() {
    let h = harness().await;
    for _ in 0..125 {
        assert_eq!(
            h.post(KEY, Some(ORIGIN), LINE)
                .send()
                .await
                .unwrap()
                .status(),
            202
        );
    }
    let forwarded = h.batches();
    assert!((120..=122).contains(&forwarded), "{forwarded}");
}

#[tokio::test]
async fn lookup_is_cached() {
    let h = harness().await;
    for _ in 0..2 {
        assert_eq!(
            h.post(KEY, Some(ORIGIN), LINE)
                .send()
                .await
                .unwrap()
                .status(),
            202
        );
    }
    assert_eq!(h.fakes.lookups.load(Ordering::SeqCst), 1);
    let unknown = "e".repeat(32);
    for _ in 0..2 {
        assert_eq!(
            h.post(&unknown, Some(ORIGIN), LINE)
                .send()
                .await
                .unwrap()
                .status(),
            404
        );
    }
    assert_eq!(h.fakes.lookups.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn a_batch_with_no_usable_line_is_not_forwarded() {
    let h = harness().await;
    assert_eq!(
        h.post(KEY, Some(ORIGIN), "not json\n")
            .send()
            .await
            .unwrap()
            .status(),
        202
    );
    assert_eq!(h.batches(), 0);
}

#[tokio::test]
async fn feature_off_is_404() {
    let (url, app) = serve(router(None)).await;
    let response = reqwest::Client::new()
        .post(format!("{url}/rum/i/{KEY}"))
        .header("origin", ORIGIN)
        .body(LINE)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 404);
    app.abort();
}

#[test]
fn limits_match_the_design() {
    assert_eq!(MAX_BODY, 256 * 1024);
    assert_eq!(MAX_LINES, 500);
    assert_eq!(BURST, 120.0);
    assert_eq!(PER_MINUTE, 60.0);
    assert_eq!(IN_FLIGHT, 64);
    assert_eq!(LOOKUP_TTL, std::time::Duration::from_secs(60));
}

#[test]
fn public_address_must_be_https_or_loopback() {
    let mcp = "https://api.example.test/mcp/secured";
    assert_eq!(
        public_base(None, mcp).as_deref(),
        Some("https://api.example.test")
    );
    assert_eq!(
        public_base(Some("https://other.example.test/".to_owned()), mcp).as_deref(),
        Some("https://other.example.test")
    );
    assert_eq!(
        public_base(None, "http://127.0.0.1:3000/mcp/secured").as_deref(),
        Some("http://127.0.0.1:3000")
    );
    assert_eq!(
        public_base(Some(String::new()), mcp).as_deref(),
        Some("https://api.example.test")
    );
    assert!(public_base(Some("http://api.example.test".to_owned()), mcp).is_none());
    assert!(public_base(Some("https://api.example.test/path".to_owned()), mcp).is_none());
    assert!(public_base(Some("nonsense".to_owned()), mcp).is_none());
}

fn squashed(text: &str) -> String {
    text.chars().filter(|c| !c.is_whitespace()).collect()
}

#[test]
fn script_embeds_values_as_json_strings() {
    let odd = Site {
        id: SITE_ID.parse().unwrap(),
        fqdn: "a\"b</script>".to_owned(),
    };
    let script = render_script("https://api.example.test", KEY, &odd, RUM_SDK_VERSION);
    assert!(script.contains("a\\\"b\\u003c/script>"));
    assert!(!script.contains("</script>"));
    for placeholder in [
        "__API__",
        "__KEY__",
        "__WEBSITE_ID__",
        "__FQDN__",
        "__SDK__",
    ] {
        assert!(!script.contains(placeholder), "{placeholder}");
    }
}

#[test]
fn script_has_required_options() {
    let script = squashed(&render_script(
        "https://api.example.test",
        KEY,
        &site(),
        RUM_SDK_VERSION,
    ));
    for needed in [
        "trackUserInteractions:true",
        "trackResources:false",
        "trackLongTasks:true",
        "sessionReplaySampleRate:0",
        "sessionSampleRate:100",
        "defaultPrivacyLevel:\"mask\"",
        "form_start",
        "form_submit",
        "\"https://api.example.test\"",
        "'/rum/i/'",
        "openobserve-rum-slim.js",
    ] {
        assert!(script.contains(needed), "{needed}");
    }
    assert!(script.contains(&format!("\"{KEY}\"")));
    assert!(script.contains(&format!("\"{RUM_SDK_VERSION}\"")));
    assert_eq!(RUM_SDK_VERSION, "0.4.4");
}

#[test]
fn script_reads_no_field_values() {
    let template = include_str!("rum_script.js");
    for forbidden in [".value", "FormData", "elements"] {
        assert!(!template.contains(forbidden), "{forbidden}");
    }
}

#[tokio::test]
async fn script_route_404_for_disabled_key() {
    let h = harness().await;
    let get = |file: String| h.http.get(format!("{}/rum/s/{file}", h.url)).send();
    assert_eq!(
        get(format!("{}.js", "e".repeat(32)))
            .await
            .unwrap()
            .status(),
        404
    );
    assert_eq!(get(KEY.to_owned()).await.unwrap().status(), 404);
    assert_eq!(get(format!("{KEY}.css")).await.unwrap().status(), 404);
}

#[tokio::test]
async fn script_route_sets_cache_headers() {
    let h = harness().await;
    let response = h
        .http
        .get(format!("{}/rum/s/{KEY}.js", h.url))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    let headers = response.headers().clone();
    assert!(
        headers["content-type"]
            .to_str()
            .unwrap()
            .starts_with("application/javascript")
    );
    assert_eq!(headers["cache-control"], "public, max-age=300");
    assert_eq!(headers["x-content-type-options"], "nosniff");
    assert_eq!(headers["cross-origin-resource-policy"], "cross-origin");
    let body = response.text().await.unwrap();
    assert!(body.contains(&format!("\"{KEY}\"")));
    assert!(body.contains(SITE_ID));
}

#[test]
fn script_checks_the_sdk_it_loads() {
    let script = render_script("https://api.example.test", KEY, &site(), RUM_SDK_VERSION);
    assert!(script.contains(&format!("\"{RUM_SDK_INTEGRITY}\"")));
    assert!(RUM_SDK_INTEGRITY.starts_with("sha384-"));
    assert!(squashed(&script).contains("script.integrity=SRI"));
    assert!(squashed(&script).contains("script.crossOrigin='anonymous'"));
    assert!(!script.contains("__SRI__"));
}

#[tokio::test]
async fn a_flood_of_unknown_keys_is_bounded() {
    let h = harness().await;
    h.fakes.db_delay_ms.store(200, Ordering::SeqCst);
    let mut calls = Vec::new();
    for n in 0..40 {
        let request = h.http.get(format!("{}/rum/s/{n:032x}.js", h.url)).send();
        calls.push(tokio::spawn(request));
    }
    let mut refused = 0;
    for call in calls {
        let status = call.await.unwrap().unwrap().status();
        assert!(status == 404 || status == 503, "{status}");
        refused += usize::from(status == 503);
    }
    assert!(h.fakes.db_peak.load(Ordering::SeqCst) <= LOOKUP_CONCURRENCY);
    assert!(refused > 0);
    assert!(h.fakes.lookups.load(Ordering::SeqCst) < 40);
    assert_eq!(LOOKUP_CONCURRENCY, 8);
}

#[tokio::test]
async fn unknown_keys_do_not_push_a_known_site_out_of_the_cache() {
    let h = harness_tuned(BODY_TIMEOUT, 3).await;
    assert_eq!(
        h.post(KEY, Some(ORIGIN), LINE)
            .send()
            .await
            .unwrap()
            .status(),
        202
    );
    for n in 0..6 {
        let unknown = format!("{n:032x}");
        assert_eq!(
            h.post(&unknown, Some(ORIGIN), LINE)
                .send()
                .await
                .unwrap()
                .status(),
            404
        );
    }
    let before = h.fakes.lookups.load(Ordering::SeqCst);
    assert_eq!(before, 7);
    assert_eq!(
        h.post(KEY, Some(ORIGIN), LINE)
            .send()
            .await
            .unwrap()
            .status(),
        202
    );
    assert_eq!(h.fakes.lookups.load(Ordering::SeqCst), before);
}

#[tokio::test]
async fn a_stalled_body_is_dropped_and_frees_its_slot() {
    use futures_util::StreamExt;
    let h = harness_tuned(std::time::Duration::from_millis(200), LOOKUP_CAP).await;
    let stalled =
        futures_util::stream::once(async { Ok::<_, std::io::Error>(b"{\"type\":".to_vec()) })
            .chain(futures_util::stream::pending());
    let started = std::time::Instant::now();
    let response = h
        .post(KEY, Some(ORIGIN), reqwest::Body::wrap_stream(stalled))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 202);
    assert!(started.elapsed() < std::time::Duration::from_secs(2));
    assert_eq!(h.batches(), 0);
    assert_eq!(BODY_TIMEOUT, std::time::Duration::from_secs(10));
    assert_eq!(
        h.post(KEY, Some(ORIGIN), LINE)
            .send()
            .await
            .unwrap()
            .status(),
        202
    );
    assert_eq!(h.batches(), 1);
}

#[test]
fn rewrite_keeps_only_what_the_sdk_sends() {
    let line = json!({
        "type": "action",
        "date": 1,
        "evil": {"a": 1},
        "x_custom_column": "y",
        "view": {"url": "https://www.example.com/a", "bad key;": 1, "id": "v"},
        "context": {"form": "contact", "path": "/a", "other": "x", "nested": {"deep": 1}},
        "usr": {"anonymous_id": "anon", "id": "u1", "email": "someone@example.com", "name": "N"},
        "action": {"type": "custom", "target": {"name": "form_start"}}
    })
    .to_string();
    let (out, kept) = rewrite(&line, &site(), None);
    assert_eq!(kept, 1);
    let value: Value = serde_json::from_str(&out).unwrap();
    assert!(value.get("evil").is_none());
    assert!(value.get("x_custom_column").is_none());
    assert_eq!(
        value["view"],
        json!({"url": "https://www.example.com/a", "id": "v"})
    );
    assert_eq!(value["context"], json!({"form": "contact", "path": "/a"}));
    assert_eq!(value["usr"], json!({"anonymous_id": "anon", "id": "u1"}));
    assert_eq!(value["action"]["target"]["name"], "form_start");
    assert!(!out.contains("someone@example.com"));
}

#[test]
fn rewrite_drops_lines_that_are_too_wide_or_too_deep() {
    let wide: serde_json::Map<String, Value> = (0..=MAX_LEAVES)
        .map(|n| (format!("k{n}"), json!(n)))
        .collect();
    let wide = json!({"type": "view", "view": wide}).to_string();
    let mut deep = json!(1);
    for _ in 0..=MAX_DEPTH {
        deep = json!({"d": deep});
    }
    let deep = json!({"type": "view", "view": deep}).to_string();
    let body = format!("{wide}\n{{\"type\":\"view\"}}\n{deep}");
    let (out, kept) = rewrite(&body, &site(), None);
    assert_eq!(kept, 1);
    assert_eq!(out.lines().count(), 1);
    assert_eq!((MAX_LEAVES, MAX_DEPTH, FIELD_CAP), (200, 8, 1000));
}

#[test]
fn rewrite_stops_inventing_columns_once_the_registry_is_full() {
    let registry = FieldRegistry::new(4);
    let first = json!({"type": "view", "view": {"a": 1, "b": 2, "c": 3}}).to_string();
    let (out, _) = rewrite_batch(&first, &site(), None, &registry);
    let value: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(value["view"], json!({"a": 1, "b": 2, "c": 3}));
    // Four field names are known now (type, view.a, view.b, view.c).
    let second = json!({"type": "view", "view": {"a": 9, "junk1": 1, "junk2": 2}}).to_string();
    let (out, kept) = rewrite_batch(&second, &site(), None, &registry);
    assert_eq!(kept, 1);
    let value: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(value["view"], json!({"a": 9}));
    assert_eq!(value["htp_website_id"], SITE_ID);
}

#[test]
fn rejected_events_do_not_use_up_field_names() {
    let registry = FieldRegistry::new(300);
    let junk: Vec<String> = (0..6)
        .map(|line| {
            let keys: serde_json::Map<String, Value> = (0..=MAX_LEAVES)
                .map(|n| (format!("junk_{line}_{n}"), json!(n)))
                .collect();
            json!({"type": "view", "view": keys}).to_string()
        })
        .collect();
    let (_, kept) = rewrite_batch(&junk.join("\n"), &site(), None, &registry);
    assert_eq!(kept, 0);
    let real = json!({"type": "view", "view": {"id": "v", "url": "https://www.example.com/a"}});
    let (out, _) = rewrite_batch(&real.to_string(), &site(), None, &registry);
    let value: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(value["view"], real["view"]);
}

#[test]
fn arrays_cannot_carry_field_names_past_the_checks() {
    let line = json!({"type": "action", "action": {
        "frustration": {"type": ["dead_click", "rage_click"]},
        "list": [{"bad key;": 1}],
        "nested": [[{"x": 1}]]
    }})
    .to_string();
    let (out, kept) = rewrite(&line, &site(), None);
    assert_eq!(kept, 1);
    let value: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(
        value["action"],
        json!({"frustration": {"type": ["dead_click", "rage_click"]}})
    );
}
