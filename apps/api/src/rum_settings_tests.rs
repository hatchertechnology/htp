use super::*;
use axum::{
    Json, Router,
    extract::{Query, State},
    http::HeaderMap,
    routing::{get, post},
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

const KEY: &str = "0123456789abcdef0123456789abcdef";
const MINE: &str = "7b0d7f0e-5a43-4c57-9a4e-0d1c2b3a4f5e";
const THEIRS: &str = "11111111-2222-4333-8444-555555555555";

#[derive(Clone, Default)]
struct Calls(Arc<Mutex<Vec<Value>>>);

async fn serve(app: Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    url
}

/// A data API that knows one website, owned by whoever calls.
async fn app(api_base: Option<&str>) -> (String, Calls) {
    let calls = Calls::default();
    let data = serve(
        Router::new()
            .route(
                "/rest/v1/websites",
                get(|Query(query): Query<HashMap<String, String>>, headers: HeaderMap| async move {
                    assert_eq!(headers["authorization"], "Bearer user-token");
                    assert_eq!(query["select"], "id,fqdn,rum_enabled,rum_key");
                    if query["id"] == format!("eq.{MINE}") {
                        Json(json!([{"id": MINE, "fqdn": "www.example.com", "rum_enabled": true, "rum_key": KEY}]))
                    } else {
                        Json(json!([]))
                    }
                }),
            )
            .route(
                "/rest/v1/rpc/set_website_rum",
                post(|State(calls): State<Calls>, headers: HeaderMap, Json(args): Json<Value>| async move {
                    assert_eq!(headers["authorization"], "Bearer user-token");
                    calls.0.lock().unwrap().push(args.clone());
                    if args["p_website_id"] == MINE {
                        Json(json!([{"enabled": args["p_enabled"], "key": KEY}]))
                    } else {
                        Json(json!([]))
                    }
                }),
            )
            .with_state(calls.clone()),
    )
    .await;
    let store = crate::websites::WebsiteStore::new(&data, "publishable");
    (
        serve(router(store, api_base.map(str::to_owned))).await,
        calls,
    )
}

fn client() -> reqwest::Client {
    reqwest::Client::new()
}

#[tokio::test]
async fn settings_enable_returns_snippet() {
    let (url, calls) = app(Some("https://api.example.test")).await;
    let response = client()
        .put(format!("{url}/websites/{MINE}/rum"))
        .bearer_auth("user-token")
        .json(&json!({"enabled": true}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(
        response.json::<Value>().await.unwrap(),
        json!({
            "enabled": true,
            "key": KEY,
            "snippet": format!("<script async src=\"https://api.example.test/rum/s/{KEY}.js\"></script>")
        })
    );
    assert_eq!(
        *calls.0.lock().unwrap(),
        vec![json!({"p_website_id": MINE, "p_enabled": true})]
    );
}

#[tokio::test]
async fn settings_disable_keeps_the_key_and_hides_the_snippet() {
    let (url, _) = app(Some("https://api.example.test")).await;
    let body: Value = client()
        .put(format!("{url}/websites/{MINE}/rum"))
        .bearer_auth("user-token")
        .json(&json!({"enabled": false}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(body, json!({"enabled": false, "key": KEY, "snippet": null}));
}

#[tokio::test]
async fn settings_read_returns_the_saved_state() {
    let (url, _) = app(Some("https://api.example.test")).await;
    let body: Value = client()
        .get(format!("{url}/websites/{MINE}/rum"))
        .bearer_auth("user-token")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(body["enabled"], true);
    assert_eq!(body["key"], KEY);
    assert!(
        body["snippet"]
            .as_str()
            .unwrap()
            .contains(&format!("/rum/s/{KEY}.js"))
    );
}

#[tokio::test]
async fn settings_other_owner_is_404() {
    let (url, _) = app(Some("https://api.example.test")).await;
    let put = client()
        .put(format!("{url}/websites/{THEIRS}/rum"))
        .bearer_auth("user-token")
        .json(&json!({"enabled": true}))
        .send()
        .await
        .unwrap();
    assert_eq!(put.status(), 404);
    let get = client()
        .get(format!("{url}/websites/{THEIRS}/rum"))
        .bearer_auth("user-token")
        .send()
        .await
        .unwrap();
    assert_eq!(get.status(), 404);
}

#[tokio::test]
async fn settings_404_when_feature_off() {
    let (url, calls) = app(None).await;
    let get = client()
        .get(format!("{url}/websites/{MINE}/rum"))
        .bearer_auth("user-token")
        .send()
        .await
        .unwrap();
    assert_eq!(get.status(), 404);
    let put = client()
        .put(format!("{url}/websites/{MINE}/rum"))
        .bearer_auth("user-token")
        .json(&json!({"enabled": true}))
        .send()
        .await
        .unwrap();
    assert_eq!(put.status(), 404);
    assert!(calls.0.lock().unwrap().is_empty());
}

#[tokio::test]
async fn settings_refuse_a_body_that_is_not_a_switch() {
    let (url, calls) = app(Some("https://api.example.test")).await;
    let put = client()
        .put(format!("{url}/websites/{MINE}/rum"))
        .bearer_auth("user-token")
        .json(&json!({"enabled": "yes"}))
        .send()
        .await
        .unwrap();
    assert!(put.status().is_client_error());
    assert!(calls.0.lock().unwrap().is_empty());
}
