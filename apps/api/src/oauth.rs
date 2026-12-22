//! OAuth discovery for the protected MCP resource. The authorization server owns code/PKCE/token handling.
use axum::{Json, Router, routing::get};
use serde_json::json;

pub(crate) fn resource_url() -> String {
    std::env::var("MCP_RESOURCE_URL")
        .unwrap_or_else(|_| "http://127.0.0.1:3000/mcp/secured".to_owned())
}

pub(crate) fn metadata_url() -> String {
    let resource = reqwest::Url::parse(&resource_url()).expect("valid MCP_RESOURCE_URL");
    format!(
        "{}/.well-known/oauth-protected-resource{}",
        resource.origin().ascii_serialization(),
        resource.path()
    )
}

/// The scopes a client must request. With an identity provider that only puts
/// this API in a token's audience when asked, `HTP_IDENTITY_SCOPES` (separated
/// by spaces) names the scope that asks for it.
pub(crate) fn scopes() -> Vec<String> {
    match std::env::var("HTP_IDENTITY_SCOPES") {
        Ok(list) if !list.trim().is_empty() => list.split_whitespace().map(str::to_owned).collect(),
        _ => ["openid", "email", "profile", "offline_access"]
            .map(str::to_owned)
            .to_vec(),
    }
}

/// The scope named in a 401 challenge.
pub(crate) fn challenge_scope() -> String {
    match std::env::var("HTP_IDENTITY_SCOPES") {
        Ok(list) if !list.trim().is_empty() => scopes().join(" "),
        _ => "openid offline_access".to_owned(),
    }
}

pub(crate) fn router(authorization_server: &str) -> Router {
    let metadata = json!({
        "resource": resource_url(),
        "resource_name": "Hatch website data",
        "authorization_servers": [authorization_server],
        "scopes_supported": scopes(),
        "bearer_methods_supported": ["header"],
        "resource_documentation": "https://htp.hatchtech.dev/mcp"
    });
    Router::new()
        .route(
            "/.well-known/oauth-protected-resource",
            get({
                let metadata = metadata.clone();
                move || async move { Json(metadata) }
            }),
        )
        .route(
            "/.well-known/oauth-protected-resource/mcp/secured",
            get(move || async move { Json(metadata) }),
        )
}
