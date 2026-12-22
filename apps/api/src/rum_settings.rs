//! Owner settings for real user monitoring: the switch and the page tag.
use crate::websites::{RumSetting, WebsiteError, WebsiteStore};
use axum::{
    Json, Router,
    extract::{Path, State},
    http::HeaderMap,
    routing::get,
};
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

#[derive(Clone)]
struct Settings {
    store: WebsiteStore,
    api_base: String,
}

/// `api_base` is the API's public origin; `None` means the feature is not
/// configured and the routes do not exist.
pub(crate) fn router(store: WebsiteStore, api_base: Option<String>) -> Router {
    let Some(api_base) = api_base else {
        return Router::new();
    };
    Router::new()
        .route("/websites/{id}/rum", get(read).put(save))
        .with_state(Settings { store, api_base })
}

/// The tag a website owner adds to their pages.
pub(crate) fn snippet(api_base: &str, key: &str) -> String {
    format!("<script async src=\"{api_base}/rum/s/{key}.js\"></script>")
}

fn body(settings: &Settings, saved: &RumSetting) -> Json<Value> {
    let tag = saved
        .key
        .as_deref()
        .filter(|_| saved.enabled)
        .map(|key| snippet(&settings.api_base, key));
    Json(json!({"enabled": saved.enabled, "key": saved.key, "snippet": tag}))
}

async fn read(
    State(settings): State<Settings>,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
) -> Result<Json<Value>, WebsiteError> {
    let saved = settings.store.read_rum(&headers, id).await?;
    Ok(body(&settings, &saved))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Switch {
    enabled: bool,
}

async fn save(
    State(settings): State<Settings>,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
    Json(input): Json<Switch>,
) -> Result<Json<Value>, WebsiteError> {
    let saved = settings.store.set_rum(&headers, id, input.enabled).await?;
    Ok(body(&settings, &saved))
}

#[cfg(test)]
#[path = "rum_settings_tests.rs"]
mod tests;
