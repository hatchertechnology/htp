//! Public route that takes real user monitoring events from browsers and
//! passes them to the store.
//!
//! The browser knows only a public key that names a website. This module
//! decides which website an event belongs to, stamps that on every event, and
//! holds the store's credential. It answers `202` whenever a batch is dropped
//! for load or because the store is unwell, so browsers do not retry.
use crate::o2::{O2Client, O2Error};
use axum::{
    Router,
    body::Body,
    extract::{Path, Query, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode, header},
    response::{IntoResponse, Response},
    routing::any,
};
use opentelemetry::{KeyValue, global, metrics::Counter};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, PoisonError},
    time::{Duration, Instant},
};
use uuid::Uuid;

pub(crate) const MAX_BODY: usize = 256 * 1024;
pub(crate) const MAX_LINES: usize = 500;
pub(crate) const BURST: f64 = 120.0;
pub(crate) const PER_MINUTE: f64 = 60.0;
pub(crate) const IN_FLIGHT: usize = 64;
pub(crate) const LOOKUP_TTL: Duration = Duration::from_secs(60);
pub(crate) const LOOKUP_CAP: usize = 10_000;
/// Uncached key lookups allowed at once; more are refused, not queued, so a
/// flood of invented keys cannot load the database the dashboard shares.
pub(crate) const LOOKUP_CONCURRENCY: usize = 8;
/// How long a browser may take to send its batch while holding a slot.
pub(crate) const BODY_TIMEOUT: Duration = Duration::from_secs(10);
/// Bounds on one event, and on how many distinct field names this process
/// will ever pass on: each new name becomes a column in a store all websites
/// share.
pub(crate) const MAX_LEAVES: usize = 200;
pub(crate) const MAX_DEPTH: usize = 8;
pub(crate) const FIELD_CAP: usize = 1000;
/// The top-level members the browser SDK sends. Anything else is removed.
const SDK_MEMBERS: [&str; 25] = [
    "_o2",
    "action",
    "application",
    "connectivity",
    "context",
    "date",
    "device",
    "display",
    "env",
    "error",
    "long_task",
    "o2tags",
    "os",
    "privacy",
    "resource",
    "service",
    "session",
    "source",
    "synthetics",
    "tab",
    "type",
    "usr",
    "version",
    "view",
    "vital",
];
const MAX_PATH: usize = 512;
const MAX_PARAM: usize = 200;
/// The only parameters of the browser's request that reach the store.
const FORWARDED: [&str; 6] = [
    "o2source",
    "o2-evp-origin",
    "o2-evp-origin-version",
    "o2-request-id",
    "batch_time",
    "_o2.api",
];

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub(crate) struct Site {
    pub id: Uuid,
    pub fqdn: String,
}

/// Whether a page at `origin` may send events for the website `fqdn`: the
/// same host over HTTPS, with or without one leading `www.`.
pub(crate) fn origin_allowed(origin: &str, fqdn: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(origin) else {
        return false;
    };
    let bare = |host: &str| {
        host.strip_prefix("www.")
            .unwrap_or(host)
            .to_ascii_lowercase()
    };
    url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url.path() == "/"
        && url.query().is_none()
        && url.fragment().is_none()
        && !origin.trim_end_matches('/').contains('@')
        && origin.matches('/').count() <= 3
        && url.host_str().is_some_and(|host| bare(host) == bare(fqdn))
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Forward {
    pub params: Vec<(String, String)>,
}

/// Reads the path and query the browser's SDK asked to be forwarded. `None`
/// unless the path is exactly `/rum/v1/<org>/rum`.
pub(crate) fn parse_forward(o2forward: &str) -> Option<Forward> {
    let (path, query) = o2forward.split_once('?').unwrap_or((o2forward, ""));
    let mut parts = path.strip_prefix('/')?.split('/');
    let fits = parts.next() == Some("rum")
        && parts.next() == Some("v1")
        && parts.next().is_some_and(|org| {
            !org.is_empty()
                && org
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        })
        && parts.next() == Some("rum")
        && parts.next().is_none();
    fits.then(|| Forward {
        params: form_urlencoded::parse(query.as_bytes())
            .filter(|(name, value)| FORWARDED.contains(&name.as_ref()) && value.len() <= MAX_PARAM)
            .map(|(name, value)| (name.into_owned(), value.into_owned()))
            .collect(),
    })
}

/// The field names this process has passed to the store. Once full, an event
/// keeps its known fields and loses any new ones.
pub(crate) struct FieldRegistry {
    cap: usize,
    seen: Mutex<std::collections::HashSet<String>>,
}

impl FieldRegistry {
    pub(crate) fn new(cap: usize) -> Self {
        Self {
            cap,
            seen: Mutex::default(),
        }
    }
}

fn plain_key(key: &str) -> bool {
    (1..=64).contains(&key.len())
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
}

/// Keeps only the named string members of an object, each cut to `limit`.
fn only_strings(value: Option<&mut Value>, allowed: &[(&str, usize)]) {
    let Some(Value::Object(map)) = value else {
        return;
    };
    map.retain(|name, member| {
        let limit = allowed.iter().find(|(key, _)| key == name).map(|(_, n)| *n);
        match (limit, member.as_str()) {
            (Some(limit), Some(text)) => {
                *member = json!(text.chars().take(limit).collect::<String>());
                true
            }
            _ => false,
        }
    });
}

/// Removes members with odd names, names the registry has no room for, and
/// lists of anything but plain values (nothing reads them, and names inside
/// them would escape these checks). New names go to `staged`, so an event
/// that is then rejected uses up no room. `false` when the event is too deep
/// or too wide to keep at all.
fn prune(
    value: &mut Value,
    path: &mut String,
    depth: usize,
    leaves: &mut usize,
    known: &std::collections::HashSet<String>,
    staged: &mut Vec<String>,
    cap: usize,
) -> bool {
    let Value::Object(map) = value else {
        return true;
    };
    if depth >= MAX_DEPTH {
        return false;
    }
    let mut fits = true;
    map.retain(|key, member| {
        if !fits {
            return true;
        }
        let nested_list = member
            .as_array()
            .is_some_and(|items| items.iter().any(|item| item.is_object() || item.is_array()));
        if !plain_key(key) || nested_list {
            return false;
        }
        let parent = path.len();
        if parent > 0 {
            path.push('.');
        }
        path.push_str(key);
        let keep = if member.is_object() {
            fits = prune(member, path, depth + 1, leaves, known, staged, cap);
            true
        } else {
            *leaves += 1;
            fits = *leaves <= MAX_LEAVES;
            let room = known.len() + staged.len() < cap;
            let old = known.contains(path.as_str());
            if !old && room {
                staged.push(path.clone());
            }
            old || room
        };
        path.truncate(parent);
        keep
    });
    fits
}

/// Rewrites a batch so every event belongs to `site` and carries only what the
/// SDK sends. Lines that are not JSON objects, or are too deep or too wide,
/// are dropped. Returns the new body and the number of lines kept.
pub(crate) fn rewrite_batch(
    body: &str,
    site: &Site,
    country: Option<&str>,
    fields: &FieldRegistry,
) -> (String, usize) {
    let mut known = fields.seen.lock().unwrap_or_else(PoisonError::into_inner);
    let id = site.id.to_string();
    let country = country.filter(|code| {
        code.len() == 2 && code.bytes().all(|b| b.is_ascii_uppercase()) && *code != "XX"
    });
    let mut out = String::with_capacity(body.len() + 256);
    let mut kept = 0;
    for line in body.lines() {
        let Ok(Value::Object(mut event)) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        // The store flattens nested keys with `_`, so `htp`, `htp_x` and
        // `HTP-x` could all land in a column this module owns.
        event.retain(|name, _| !name.to_ascii_lowercase().starts_with("htp"));
        event.retain(|name, _| SDK_MEMBERS.contains(&name.as_str()));
        only_strings(
            event.get_mut("context"),
            &[("form", 100), ("path", MAX_PATH)],
        );
        only_strings(event.get_mut("usr"), &[("anonymous_id", 100), ("id", 100)]);
        let mut event = Value::Object(event);
        let mut leaves = 0;
        let mut staged = Vec::new();
        if !prune(
            &mut event,
            &mut String::new(),
            0,
            &mut leaves,
            &known,
            &mut staged,
            fields.cap,
        ) {
            continue;
        }
        known.extend(staged);
        let Value::Object(mut event) = event else {
            continue;
        };
        let path = event
            .get("view")
            .and_then(|view| view.get("url"))
            .and_then(Value::as_str)
            .and_then(|url| reqwest::Url::parse(url).ok())
            .map(|url| url.path().chars().take(MAX_PATH).collect::<String>());
        match event.get_mut("application") {
            Some(Value::Object(application)) => {
                application.insert("id".to_owned(), json!(id));
            }
            _ => {
                event.insert("application".to_owned(), json!({"id": id}));
            }
        }
        event.insert("service".to_owned(), json!(site.fqdn));
        event.insert("htp_website_id".to_owned(), json!(id));
        if let Some(country) = country {
            event.insert("htp_country".to_owned(), json!(country));
        }
        if let Some(path) = path {
            event.insert("htp_path".to_owned(), json!(path));
        }
        if kept > 0 {
            out.push('\n');
        }
        out.push_str(&Value::Object(event).to_string());
        kept += 1;
    }
    (out, kept)
}

type Cached = HashMap<String, (Instant, Option<Site>)>;

/// Resolves a page tag's key to its website through the data API, as the
/// service role. Answers, including "no such key", are kept for a minute.
#[derive(Clone)]
pub(crate) struct Lookup {
    client: reqwest::Client,
    url: String,
    service_key: String,
    cache: Arc<Mutex<Cached>>,
    cap: usize,
    gate: Arc<tokio::sync::Semaphore>,
}

impl Lookup {
    pub(crate) fn new(data_api: &str, service_key: &str) -> Self {
        Self {
            client: reqwest::Client::builder()
                .timeout(Duration::from_secs(5))
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .expect("HTTP client"),
            url: format!("{}/rest/v1/rpc/rum_site", data_api.trim_end_matches('/')),
            service_key: service_key.to_owned(),
            cache: Arc::default(),
            cap: LOOKUP_CAP,
            gate: Arc::new(tokio::sync::Semaphore::new(LOOKUP_CONCURRENCY)),
        }
    }

    #[cfg(test)]
    pub(crate) fn with_cap(mut self, cap: usize) -> Self {
        self.cap = cap;
        self
    }

    /// `None` when the data API or its service key is not configured.
    pub(crate) fn from_env() -> Option<Self> {
        let var = |name: &str| std::env::var(name).ok().filter(|value| !value.is_empty());
        Some(Self::new(&var("SUPABASE_URL")?, &var("HTP_SERVICE_TOKEN")?))
    }

    /// `Err` when the data API could not be asked, or too many lookups are
    /// already in flight; nothing is cached then.
    pub(crate) async fn site(&self, key: &str) -> Result<Option<Site>, ()> {
        if key.len() != 32 || !key.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
            return Ok(None);
        }
        if let Some((at, site)) = self.cached().get(key)
            && at.elapsed() < LOOKUP_TTL
        {
            return Ok(site.clone());
        }
        let _turn = self.gate.try_acquire().map_err(|_| ())?;
        let response = self
            .client
            .post(&self.url)
            .header("apikey", &self.service_key)
            .bearer_auth(&self.service_key)
            .json(&json!({"p_key": key}))
            .send()
            .await
            .map_err(|_| ())?;
        if !response.status().is_success() {
            return Err(());
        }
        let site = response
            .json::<Vec<Site>>()
            .await
            .map_err(|_| ())?
            .into_iter()
            .next();
        let mut cache = self.cached();
        if cache.len() >= self.cap {
            cache.retain(|_, (at, _)| at.elapsed() < LOOKUP_TTL);
        }
        // Real websites are always remembered; invented keys only while there
        // is room, so a flood of them cannot push a real one out.
        if site.is_some() || cache.len() < self.cap {
            cache.insert(key.to_owned(), (Instant::now(), site.clone()));
        }
        Ok(site)
    }

    fn cached(&self) -> std::sync::MutexGuard<'_, Cached> {
        self.cache.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

struct Bucket {
    tokens: f64,
    at: Instant,
}

#[derive(Clone)]
pub(crate) struct IngestState {
    pub(crate) o2: O2Client,
    pub(crate) lookup: Lookup,
    pub(crate) api_base: String,
    buckets: Arc<Mutex<HashMap<String, Bucket>>>,
    slots: Arc<tokio::sync::Semaphore>,
    fields: Arc<FieldRegistry>,
    body_timeout: Duration,
}

impl IngestState {
    pub(crate) fn new(o2: O2Client, lookup: Lookup, api_base: &str) -> Self {
        Self {
            o2,
            lookup,
            api_base: api_base.trim_end_matches('/').to_owned(),
            buckets: Arc::default(),
            slots: Arc::new(tokio::sync::Semaphore::new(IN_FLIGHT)),
            fields: Arc::new(FieldRegistry::new(FIELD_CAP)),
            body_timeout: BODY_TIMEOUT,
        }
    }

    #[cfg(test)]
    pub(crate) fn with_body_timeout(mut self, timeout: Duration) -> Self {
        self.body_timeout = timeout;
        self
    }

    /// `None` unless the store, the data API and the API's own public
    /// address are all configured: the feature is then off.
    pub(crate) fn from_env() -> Option<Self> {
        let base = public_base(
            std::env::var("HTP_PUBLIC_API_URL").ok(),
            &crate::oauth::resource_url(),
        )?;
        Some(Self::new(O2Client::from_env()?, Lookup::from_env()?, &base))
    }

    /// One token per batch: 60 a minute for each key, with a burst of 120.
    fn admit(&self, key: &str) -> bool {
        let mut buckets = self.buckets.lock().unwrap_or_else(PoisonError::into_inner);
        let now = Instant::now();
        let bucket = buckets.entry(key.to_owned()).or_insert(Bucket {
            tokens: BURST,
            at: now,
        });
        bucket.tokens = (bucket.tokens
            + now.duration_since(bucket.at).as_secs_f64() * PER_MINUTE / 60.0)
            .min(BURST);
        bucket.at = now;
        if bucket.tokens < 1.0 {
            return false;
        }
        bucket.tokens -= 1.0;
        true
    }
}

/// The browser SDK release the page tag loads. Verified against the store.
pub(crate) const RUM_SDK_VERSION: &str = "0.4.4";
/// Subresource integrity of that release's `openobserve-rum-slim.js`, so a
/// changed file at the SDK's host does not run on a customer's page. Update
/// together with the version.
pub(crate) const RUM_SDK_INTEGRITY: &str =
    "sha384-/W7ucRUxd+nuwMuxSKuSG6jGPECXR9ej4hRA/U/aqTw+vDkBZFLwSyUN5WqtQIWM";

/// The page tag for one website. Every value goes in as a JSON string, with
/// `<` escaped so the text is safe wherever a browser meets it.
pub(crate) fn render_script(api_base: &str, key: &str, site: &Site, sdk_version: &str) -> String {
    let quoted = |value: &str| {
        serde_json::to_string(value)
            .unwrap_or_else(|_| "\"\"".to_owned())
            .replace('<', "\\u003c")
    };
    include_str!("rum_script.js")
        .replace("__API__", &quoted(api_base))
        .replace("__KEY__", &quoted(key))
        .replace("__WEBSITE_ID__", &quoted(&site.id.to_string()))
        .replace("__FQDN__", &quoted(&site.fqdn))
        .replace("__SDK__", &quoted(sdk_version))
        .replace("__SRI__", &quoted(RUM_SDK_INTEGRITY))
}

async fn script(State(state): State<IngestState>, Path(file): Path<String>) -> Response {
    let Some(key) = file.strip_suffix(".js") else {
        return done(StatusCode::NOT_FOUND, None);
    };
    match state.lookup.site(key).await {
        Ok(Some(site)) => (
            [
                (
                    header::CONTENT_TYPE,
                    "application/javascript; charset=utf-8",
                ),
                (header::CACHE_CONTROL, "public, max-age=300"),
                (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
                (
                    header::HeaderName::from_static("cross-origin-resource-policy"),
                    "cross-origin",
                ),
            ],
            render_script(&state.api_base, key, &site, RUM_SDK_VERSION),
        )
            .into_response(),
        Ok(None) => done(StatusCode::NOT_FOUND, None),
        Err(()) => done(StatusCode::SERVICE_UNAVAILABLE, None),
    }
}

/// The API's own public origin, which page tags are told to call: the
/// explicit setting, else the origin of the MCP resource URL. HTTPS only,
/// except on loopback for local stacks.
pub(crate) fn public_base(explicit: Option<String>, resource_url: &str) -> Option<String> {
    let raw = explicit
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| {
            reqwest::Url::parse(resource_url)
                .map(|url| url.origin().ascii_serialization())
                .unwrap_or_default()
        });
    let url = reqwest::Url::parse(&raw).ok()?;
    let local = matches!(url.host_str(), Some("127.0.0.1" | "localhost"));
    (url.path() == "/"
        && url.query().is_none()
        && url.fragment().is_none()
        && (url.scheme() == "https" || (url.scheme() == "http" && local)))
        .then(|| url.origin().ascii_serialization())
}

/// The routes, or none at all when the feature is not configured.
pub(crate) fn router(state: Option<IngestState>) -> Router {
    state.map_or_else(Router::new, router_with)
}

pub(crate) fn router_with(state: IngestState) -> Router {
    Router::new()
        .route("/rum/i/{key}", any(ingest))
        .route("/rum/s/{file}", axum::routing::get(script))
        .with_state(state)
}

struct Meters {
    batches: Counter<u64>,
    events: Counter<u64>,
}

fn count(outcome: &'static str, events: usize) {
    static METERS: std::sync::OnceLock<Meters> = std::sync::OnceLock::new();
    let meters = METERS.get_or_init(|| {
        let meter = global::meter("htp-api");
        Meters {
            batches: meter
                .u64_counter("htp.rum.batches")
                .with_description("Real user monitoring batches received, by outcome")
                .build(),
            events: meter
                .u64_counter("htp.rum.events")
                .with_description("Real user monitoring events forwarded to the store")
                .build(),
        }
    });
    meters.batches.add(1, &[KeyValue::new("outcome", outcome)]);
    if events > 0 {
        meters.events.add(events as u64, &[]);
    }
}

fn done(status: StatusCode, origin: Option<&str>) -> Response {
    let mut response = status.into_response();
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(header::VARY, HeaderValue::from_static("Origin"));
    if let Some(origin) = origin.and_then(|origin| HeaderValue::from_str(origin).ok()) {
        headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin);
    }
    response
}

fn dropped(outcome: &'static str, origin: &str) -> Response {
    count(outcome, 0);
    done(StatusCode::ACCEPTED, Some(origin))
}

async fn ingest(
    State(state): State<IngestState>,
    Path(key): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    method: Method,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if method != Method::POST && method != Method::OPTIONS {
        return done(StatusCode::METHOD_NOT_ALLOWED, None);
    }
    let text = |name: &str| headers.get(name).and_then(|value| value.to_str().ok());
    let site = match state.lookup.site(&key).await {
        Ok(Some(site)) => site,
        Ok(None) => return done(StatusCode::NOT_FOUND, None),
        // The browser cannot fix this and should not retry.
        Err(()) => {
            count("dropped_lookup", 0);
            return done(StatusCode::ACCEPTED, None);
        }
    };
    let Some(origin) = text("origin").filter(|origin| origin_allowed(origin, &site.fqdn)) else {
        return done(StatusCode::FORBIDDEN, None);
    };
    if method == Method::OPTIONS {
        let mut response = done(StatusCode::NO_CONTENT, Some(origin));
        let headers = response.headers_mut();
        headers.insert(
            header::ACCESS_CONTROL_ALLOW_METHODS,
            HeaderValue::from_static("POST"),
        );
        headers.insert(
            header::ACCESS_CONTROL_ALLOW_HEADERS,
            HeaderValue::from_static("content-type"),
        );
        headers.insert(
            header::ACCESS_CONTROL_MAX_AGE,
            HeaderValue::from_static("600"),
        );
        return response;
    }
    if !state.admit(&key) {
        return dropped("dropped_rate", origin);
    }
    let Some(forward) = query.get("o2forward").and_then(|raw| parse_forward(raw)) else {
        return dropped("dropped_track", origin);
    };
    let Ok(_slot) = state.slots.try_acquire() else {
        return dropped("dropped_busy", origin);
    };
    // A sender that trickles its batch must not keep a slot from everyone else.
    let Ok(read) =
        tokio::time::timeout(state.body_timeout, axum::body::to_bytes(body, MAX_BODY)).await
    else {
        return dropped("dropped_slow", origin);
    };
    let Ok(bytes) = read else {
        return done(StatusCode::PAYLOAD_TOO_LARGE, Some(origin));
    };
    let Ok(body) = std::str::from_utf8(&bytes) else {
        return dropped("dropped_empty", origin);
    };
    if body.lines().filter(|line| !line.is_empty()).count() > MAX_LINES {
        return done(StatusCode::PAYLOAD_TOO_LARGE, Some(origin));
    }
    let (batch, kept) = rewrite_batch(body, &site, text("cf-ipcountry"), &state.fields);
    if kept == 0 {
        return dropped("dropped_empty", origin);
    }
    let user_agent = text("user-agent").filter(|agent| agent.len() <= 512);
    match state.o2.ingest(&forward.params, user_agent, batch).await {
        Ok(()) => count("forwarded", kept),
        Err(O2Error::Open) => count("dropped_open", 0),
        Err(error) => {
            tracing::warn!(reason = error.label(), "RUM batch not stored");
            count("upstream_failed", 0);
        }
    }
    done(StatusCode::ACCEPTED, Some(origin))
}

#[cfg(test)]
#[path = "rum_ingest_tests.rs"]
mod tests;
