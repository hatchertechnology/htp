//! Owner-scoped provider operations shared with MCP.
use axum::{
    Json, Router,
    extract::Path,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use rmcp::model::CallToolResult;

pub(crate) fn router() -> Router {
    Router::new()
        .route("/websites/{id}/search/owner-inspect", post(owner_inspect))
        .route(
            "/providers/google/connection",
            get(google_status).delete(google_disconnect),
        )
        .route(
            "/providers/bing/connection",
            get(bing_status).delete(bing_disconnect),
        )
}

// The shared caller selects native grants only while the native rollout is enabled.
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct OwnerInspectionInput {
    site_url: String,
    url: String,
}

async fn owner_inspect(
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(input): Json<OwnerInspectionInput>,
) -> Response {
    let Some(id) = uuid::Uuid::parse_str(&id).ok().filter(|_| id.len() == 36) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    rest_response(crate::mcp::owner_inspection_call(&headers, id, input.site_url, input.url).await)
}

async fn google_status(headers: HeaderMap) -> Response {
    connection(headers, "google", false).await
}
async fn google_disconnect(headers: HeaderMap) -> Response {
    connection(headers, "google", true).await
}
async fn bing_status(headers: HeaderMap) -> Response {
    connection(headers, "bing", false).await
}
async fn bing_disconnect(headers: HeaderMap) -> Response {
    connection(headers, "bing", true).await
}

async fn connection(headers: HeaderMap, provider: &'static str, disconnect: bool) -> Response {
    rest_response(crate::mcp::provider_connection_call(&headers, provider, disconnect).await)
}

// Adapt the shared MCP result envelope without changing its error mapping.
fn rest_response(result: CallToolResult) -> Response {
    let failed = result.is_error == Some(true);
    let mut value = result.structured_content.unwrap_or_else(|| {
        serde_json::json!({
            "code": "data_unavailable", "error": "Provider data is temporarily unavailable."
        })
    });
    let status = if failed {
        value
            .get("status")
            .and_then(serde_json::Value::as_u64)
            .and_then(|status| u16::try_from(status).ok())
            .and_then(|status| StatusCode::from_u16(status).ok())
            .unwrap_or_else(|| {
                if value["code"] == "unauthorized" {
                    StatusCode::UNAUTHORIZED
                } else {
                    StatusCode::SERVICE_UNAVAILABLE
                }
            })
    } else {
        StatusCode::OK
    };
    if failed {
        value["status"] = serde_json::json!(status.as_u16());
    }
    let mut response = (status, Json(value)).into_response();
    response
        .headers_mut()
        .insert("cache-control", "private, no-store".parse().unwrap());
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        body::{Body, to_bytes},
        http::Request,
    };
    use tower::ServiceExt;

    #[tokio::test]
    async fn owner_inspection_without_identity_never_forwards() {
        let response = router()
            .oneshot(
                Request::post(
                    "/websites/00000000-0000-0000-0000-000000000001/search/owner-inspect",
                )
                .header("content-type", "application/json")
                .body(Body::from(
                    r#"{"site_url":"sc-domain:example.com","url":"https://example.com/"}"#,
                ))
                .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }

    // HTP_ROLLOUT_PROVIDER_OAUTH is unset under test, so a signed-in request is
    // refused here with an explicit status and no upstream detail.
    #[tokio::test]
    async fn held_provider_routes_answer_503_without_forwarding() {
        for (method, uri) in [
            ("GET", "/providers/google/connection"),
            ("DELETE", "/providers/bing/connection"),
        ] {
            let response = router()
                .oneshot(
                    Request::builder()
                        .method(method)
                        .uri(uri)
                        .header("authorization", "Bearer owner-token")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
            assert_eq!(response.headers()["cache-control"], "private, no-store");
            let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
            let value: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(value["code"], "provider_unavailable");
            assert_eq!(value["status"], 503);
        }
    }

    #[tokio::test]
    async fn missing_identity_and_unsupported_routes_fail_locally() {
        for provider in ["google", "bing"] {
            for method in ["GET", "DELETE", "POST"] {
                let response = router()
                    .oneshot(
                        Request::builder()
                            .method(method)
                            .uri(format!("/providers/{provider}/connection"))
                            .body(Body::empty())
                            .unwrap(),
                    )
                    .await
                    .unwrap();
                assert_eq!(
                    response.status(),
                    if method == "POST" {
                        StatusCode::METHOD_NOT_ALLOWED
                    } else {
                        StatusCode::UNAUTHORIZED
                    }
                );
            }
        }
    }
}
