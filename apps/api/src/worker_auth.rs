//! The credential check shared by the scanner's routes (scan queue and report
//! delivery): the gate, the worker bearer, and a bounded lookup.
//!
//! Gate: `HTP_S14_ADMISSION=true` and a service key. When closed, the routes
//! answer 503 without reading the body or calling the database.
use crate::websites::WebsiteStore;
use axum::{
    Json,
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{sync::Arc, time::Duration};
use tokio::sync::Semaphore;

/// Gate environment variable. Only the exact value `true` opens the routes.
const GATE_ENV: &str = "HTP_S14_ADMISSION";
const SERVICE_KEY_ENV: &str = "SUPABASE_SERVICE_ROLE_KEY";
pub(crate) const TOKEN_CHECK_TIMEOUT: Duration = Duration::from_secs(3);
/// Concurrent token lookups. Bogus bearers hold no other permit, so this bounds
/// the outbound work they can drive (haiku recheck, N-MAJOR-1).
const LOOKUP_SLOTS: usize = 4;

pub(crate) struct WorkerAuth {
    store: WebsiteStore,
    /// `Some(key)` only when the gate is open and the service key is present.
    service_key: Option<String>,
    /// Caps concurrent token lookups; `try_acquire`, 503 `busy` when full.
    pub(crate) lookup: Arc<Semaphore>,
}

/// The gate predicate: the routes are open only for the exact value `true` and a
/// non-empty service key. Anything else (unset, `TRUE`, `1`, `true `, empty key)
/// is closed.
pub(crate) fn service_key_for(gate: Option<&str>, key: Option<&str>) -> Option<String> {
    if gate != Some("true") {
        return None;
    }
    let key = key.filter(|k| !k.is_empty());
    if key.is_none() {
        tracing::warn!(
            "{GATE_ENV}=true but {SERVICE_KEY_ENV} is missing; worker routes stay closed"
        );
    }
    key.map(str::to_owned)
}

impl WorkerAuth {
    pub(crate) fn new(store: WebsiteStore, service_key: Option<String>) -> Self {
        Self {
            store,
            service_key,
            lookup: Arc::new(Semaphore::new(LOOKUP_SLOTS)),
        }
    }

    pub(crate) fn from_env(store: WebsiteStore) -> Arc<Self> {
        let service_key = service_key_for(
            std::env::var(GATE_ENV).ok().as_deref(),
            std::env::var(SERVICE_KEY_ENV).ok().as_deref(),
        );
        Arc::new(Self::new(store, service_key))
    }

    /// The service key and the caller's worker token, once the token is known to
    /// name a worker. Otherwise the response to send. A disabled worker passes on
    /// purpose: the database decides what it may still do.
    #[expect(clippy::result_large_err, reason = "the error is the HTTP answer")]
    pub(crate) async fn check(
        &self,
        headers: &HeaderMap,
        timeout: Duration,
    ) -> Result<(&str, String), Response> {
        let Some(service_key) = self.service_key.as_deref() else {
            return Err(error(
                StatusCode::SERVICE_UNAVAILABLE,
                "policy_receiver_unavailable",
            ));
        };
        let Some(token) = bearer(headers) else {
            return Err(StatusCode::UNAUTHORIZED.into_response());
        };
        let Ok(lookup) = self.lookup.clone().try_acquire_owned() else {
            return Err(busy(StatusCode::SERVICE_UNAVAILABLE));
        };
        let found = self
            .store
            .seosmith_worker_exists(service_key, &hex_sha256(token.as_bytes()), timeout)
            .await;
        drop(lookup);
        match found {
            Ok(true) => Ok((service_key, token.to_owned())),
            Ok(false) => Err(error(StatusCode::FORBIDDEN, "invalid_worker")),
            Err(_) => Err(error(StatusCode::SERVICE_UNAVAILABLE, "unavailable")),
        }
    }
}

pub(crate) fn reply(status: StatusCode, body: Value) -> Response {
    (status, [(header::CACHE_CONTROL, "no-store")], Json(body)).into_response()
}

pub(crate) fn error(status: StatusCode, name: &str) -> Response {
    reply(status, json!({"error": name}))
}

pub(crate) fn busy(status: StatusCode) -> Response {
    let mut response = error(status, "busy");
    response
        .headers_mut()
        .insert(header::RETRY_AFTER, HeaderValue::from_static("5"));
    response
}

fn bearer(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .filter(|s| s.len() >= 32 && s.len() <= 512)
}

pub(crate) fn hex_sha256(bytes: &[u8]) -> String {
    use std::fmt::Write;
    Sha256::digest(bytes)
        .iter()
        .fold(String::with_capacity(64), |mut out, b| {
            let _ = write!(out, "{b:02x}");
            out
        })
}
