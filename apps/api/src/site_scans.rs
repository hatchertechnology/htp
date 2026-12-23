//! Site scans: the owner's "Scan now" and status, and the routes the scanner
//! takes its work from.
//!
//! Owner routes call the database with the caller's token. Scanner routes use
//! the service key, after `worker_auth` has accepted the worker token.
#![expect(clippy::result_large_err, reason = "the error is the HTTP answer")]
use crate::{
    websites::{CommitV4Error, WebsiteError, WebsiteStore},
    worker_auth::{TOKEN_CHECK_TIMEOUT, WorkerAuth, error, reply},
};
use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, FromRequest, Path, Request, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;
use uuid::Uuid;

/// The body of a failure report is one short code.
const FAIL_BODY_LIMIT: usize = 1024;

/// Every answer, refusals included, is for this caller only.
fn no_store<S: Clone + Send + Sync + 'static>(router: Router<S>) -> Router<S> {
    router.route_layer(axum::middleware::map_response(
        async |mut response: Response| {
            response
                .headers_mut()
                .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            response
        },
    ))
}

/// Mounted behind user sign-in.
pub(crate) fn router(store: WebsiteStore) -> Router {
    no_store(Router::new().route("/websites/{id}/scans", get(status).post(request)))
        .with_state(store)
}

/// Seconds until `available_at`, within the hour the database can ask for.
fn retry_after(available_at: &Value) -> Option<i64> {
    let at = DateTime::parse_from_rfc3339(available_at.as_str()?).ok()?;
    let millis = at.signed_duration_since(Utc::now()).num_milliseconds();
    Some((millis.saturating_add(999) / 1000).clamp(1, 3600))
}

async fn request(
    State(store): State<WebsiteStore>,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
) -> Result<Response, WebsiteError> {
    let mut result = store
        .rpc(&headers, "request_site_scan", json!({"p_website_id": id}))
        .await?;
    if result.is_null() {
        return Err(WebsiteError::NotFound);
    }
    Ok(match result["outcome"].as_str() {
        Some("created") => (StatusCode::ACCEPTED, Json(result)).into_response(),
        Some("active") => Json(result).into_response(),
        Some("too_soon") => {
            let wait = retry_after(&result["available_at"]).ok_or(WebsiteError::Unavailable)?;
            result["error"] = json!("This site was scanned less than an hour ago.");
            (
                StatusCode::TOO_MANY_REQUESTS,
                [(header::RETRY_AFTER, wait.to_string())],
                Json(result),
            )
                .into_response()
        }
        _ => return Err(WebsiteError::Unavailable),
    })
}

async fn status(
    State(store): State<WebsiteStore>,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
) -> Result<Json<Value>, WebsiteError> {
    let result = store
        .rpc(&headers, "site_scan_status", json!({"p_website_id": id}))
        .await?;
    if result.is_null() {
        return Err(WebsiteError::NotFound);
    }
    Ok(Json(result))
}

#[derive(Clone)]
struct Scanner {
    store: WebsiteStore,
    auth: Arc<WorkerAuth>,
}

/// Mounted outside user sign-in: the worker token is the only credential.
pub(crate) fn worker_router(store: WebsiteStore, auth: Arc<WorkerAuth>) -> Router {
    no_store(
        Router::new()
            .route("/integrations/seosmith/scans/claim", post(claim))
            .route("/integrations/seosmith/scans/{id}/report", post(report))
            .route(
                "/integrations/seosmith/scans/{id}/fail",
                post(fail).layer(DefaultBodyLimit::max(FAIL_BODY_LIMIT)),
            ),
    )
    .with_state(Scanner { store, auth })
}

/// Checks the credential, then makes one RPC with `args` and the worker token.
async fn call(
    scanner: &Scanner,
    headers: &HeaderMap,
    name: &str,
    args: Value,
) -> Result<Value, Response> {
    let credential = scanner.auth.check(headers, TOKEN_CHECK_TIMEOUT).await?;
    rpc(scanner, credential, name, args).await
}

/// One RPC with `args` and the worker token, for a credential already checked.
async fn rpc(
    scanner: &Scanner,
    (service_key, token): (&str, String),
    name: &str,
    mut args: Value,
) -> Result<Value, Response> {
    args["p_token"] = Value::String(token);
    scanner
        .store
        .scan_rpc(service_key, name, &args)
        .await
        .map_err(|failure| match failure {
            CommitV4Error::InvalidWorker => error(StatusCode::FORBIDDEN, "invalid_worker"),
            _ => unavailable(),
        })
}

fn unavailable() -> Response {
    error(StatusCode::SERVICE_UNAVAILABLE, "unavailable")
}

async fn claim(State(scanner): State<Scanner>, headers: HeaderMap) -> Result<Response, Response> {
    let scan = call(&scanner, &headers, "claim_site_scan", json!({})).await?;
    Ok(match scan {
        Value::Null => StatusCode::NO_CONTENT.into_response(),
        scan if scan.is_object() => reply(StatusCode::OK, scan),
        _ => unavailable(),
    })
}

async fn report(
    State(scanner): State<Scanner>,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
) -> Result<Response, Response> {
    let result = call(&scanner, &headers, "report_site_scan", json!({"p_id": id})).await?;
    let go_on = result["continue"].as_bool().ok_or_else(unavailable)?;
    Ok(reply(StatusCode::OK, json!({"continue": go_on})))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Failure {
    code: String,
}

/// The code, if the body is `{"code":"…"}` with `^[a-z0-9_]{1,64}$`.
fn failure_code(body: &[u8]) -> Option<String> {
    let Failure { code } = serde_json::from_slice(body).ok()?;
    let fixed_word = (1..=64).contains(&code.len())
        && code
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_');
    fixed_word.then_some(code)
}

async fn fail(
    State(scanner): State<Scanner>,
    Path(id): Path<Uuid>,
    request: Request,
) -> Result<Response, Response> {
    // The credential first: the body of an unknown caller is not read.
    let credential = scanner
        .auth
        .check(request.headers(), TOKEN_CHECK_TIMEOUT)
        .await?;
    let body = Bytes::from_request(request, &())
        .await
        .map_err(IntoResponse::into_response)?;
    let code = failure_code(&body).ok_or_else(|| error(StatusCode::BAD_REQUEST, "invalid_code"))?;
    let args = json!({"p_id": id, "p_code": code});
    let result = rpc(&scanner, credential, "fail_site_scan", args).await?;
    if result["ok"] != true {
        return Err(unavailable());
    }
    Ok(reply(StatusCode::OK, json!({"ok": true})))
}

#[cfg(test)]
#[path = "site_scans_tests.rs"]
mod tests;
