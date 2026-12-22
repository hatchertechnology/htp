//! OpenObserve client for real user monitoring, with a circuit breaker.
//!
//! The store is optional and may be unreachable. Every call is bounded by a
//! short timeout, and after repeated failures a breaker answers at once
//! without calling the store, so a caller can treat it as absent.
use reqwest::{
    StatusCode, Url,
    dns::{Addrs, Name, Resolve, Resolving},
};
use serde_json::{Value, json};
use std::{
    sync::{Arc, Mutex, PoisonError},
    time::{Duration, Instant},
};

pub(crate) const READ_TIMEOUT: Duration = Duration::from_secs(3);
pub(crate) const INGEST_TIMEOUT: Duration = Duration::from_secs(5);
pub(crate) const BREAKER_THRESHOLD: u32 = 3;
pub(crate) const BREAKER_OPEN_FOR: Duration = Duration::from_secs(30);
/// The store's codes for "unknown field" and "stream not found": a website
/// with no events yet, not a fault.
const NO_DATA_CODES: [i64; 2] = [20004, 20002];

#[derive(Default)]
struct BreakerState {
    failures: u32,
    opened_at: Option<Instant>,
    probe_started: Option<Instant>,
}

/// Closed until `threshold` consecutive failures, then open for `open_for`,
/// then one probe at a time until a success closes it.
pub(crate) struct Breaker {
    threshold: u32,
    open_for: Duration,
    state: Mutex<BreakerState>,
}

impl Breaker {
    pub(crate) fn new(threshold: u32, open_for: Duration) -> Self {
        Self {
            threshold,
            open_for,
            state: Mutex::new(BreakerState::default()),
        }
    }

    /// `false` while open; `true` when closed; `true` for one caller at a
    /// time once the open period has passed.
    pub(crate) fn allow(&self) -> bool {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        let Some(opened_at) = state.opened_at else {
            return true;
        };
        if opened_at.elapsed() < self.open_for {
            return false;
        }
        // A probe whose result never arrives (a dropped request) must not
        // hold the breaker open for good.
        if state
            .probe_started
            .is_some_and(|started| started.elapsed() < self.open_for)
        {
            return false;
        }
        state.probe_started = Some(Instant::now());
        true
    }

    pub(crate) fn record(&self, ok: bool) {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        if ok {
            *state = BreakerState::default();
            return;
        }
        state.failures = state.failures.saturating_add(1);
        if state.probe_started.take().is_some() || state.failures >= self.threshold {
            state.opened_at = Some(Instant::now());
        }
    }

    /// Not closed: refusing, or waiting for a probe to succeed.
    pub(crate) fn is_open(&self) -> bool {
        self.state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .opened_at
            .is_some()
    }
}

/// Carries no upstream text, so it is safe to log.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum O2Error {
    Open,
    Timeout,
    Transport,
    Status(u16),
    Body,
    MissingColumn,
    /// One of `OPTIONAL_COLUMNS` does not exist yet; the rest may.
    MissingField(&'static str),
}

/// Measurements a browser may never report, so the store may have no such
/// column although it has events.
const OPTIONAL_COLUMNS: [&str; 5] = [
    "view_largest_contentful_paint",
    "view_interaction_to_next_paint",
    "view_cumulative_layout_shift",
    "view_first_contentful_paint",
    "view_first_byte",
];

impl O2Error {
    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Timeout => "timeout",
            Self::Transport => "transport",
            Self::Status(_) => "status",
            Self::Body => "body",
            Self::MissingColumn | Self::MissingField(_) => "no_data",
        }
    }
}

/// Resolves the certificate's name to the address the cluster actually uses.
struct Alias {
    name: String,
    target: String,
}

impl Resolve for Alias {
    fn resolve(&self, name: Name) -> Resolving {
        let target = if name.as_str().eq_ignore_ascii_case(&self.name) {
            self.target.clone()
        } else {
            format!("{}:0", name.as_str())
        };
        Box::pin(async move {
            let found: Vec<_> = tokio::net::lookup_host(target).await?.collect();
            Ok(Box::new(found.into_iter()) as Addrs)
        })
    }
}

/// The base URL to request and, when the certificate is issued for another
/// name, that name with the `host:port` it stands for.
pub(crate) fn endpoint(
    url: &str,
    tls_name: Option<&str>,
) -> Option<(String, Option<(String, String)>)> {
    let parsed = Url::parse(url).ok()?;
    let host = parsed.host_str()?;
    // Every request carries a credential, so plain http is for this machine
    // only (the local stack and tests).
    let local = matches!(host, "localhost" | "127.0.0.1" | "[::1]");
    if parsed.scheme() != "https" && !(parsed.scheme() == "http" && local) {
        return None;
    }
    let port = parsed
        .port()
        .map(|port| format!(":{port}"))
        .unwrap_or_default();
    let Some(tls_name) = tls_name.filter(|name| !name.is_empty()) else {
        return Some((format!("{}://{host}{port}", parsed.scheme()), None));
    };
    Some((
        format!("{}://{tls_name}{port}", parsed.scheme()),
        Some((
            tls_name.to_owned(),
            format!("{host}:{}", parsed.port_or_known_default()?),
        )),
    ))
}

#[derive(Clone)]
pub(crate) struct O2Client {
    http: reqwest::Client,
    base: String,
    org: String,
    ingest_token: String,
    query_user: String,
    query_token: String,
    read_timeout: Duration,
    ingest_timeout: Duration,
    read: Arc<Breaker>,
    write: Arc<Breaker>,
}

impl O2Client {
    /// `None` unless every required `HTP_RUM_*` setting is present.
    pub(crate) fn from_env() -> Option<Self> {
        Self::from_lookup(|name| std::env::var(name).ok())
    }

    pub(crate) fn from_lookup(get: impl Fn(&str) -> Option<String>) -> Option<Self> {
        let need = |name: &str| get(name).filter(|value| !value.trim().is_empty());
        let (base, alias) = endpoint(
            &need("HTP_RUM_O2_URL")?,
            need("HTP_RUM_O2_TLS_NAME").as_deref(),
        )?;
        let mut builder = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy();
        if let Some((name, target)) = alias {
            builder = builder.dns_resolver(Alias { name, target });
        }
        Some(Self {
            http: builder.build().ok()?,
            base,
            org: need("HTP_RUM_O2_ORG")?,
            ingest_token: need("HTP_RUM_INGEST_TOKEN")?,
            query_user: need("HTP_RUM_QUERY_USER")?,
            query_token: need("HTP_RUM_QUERY_TOKEN")?,
            read_timeout: READ_TIMEOUT,
            ingest_timeout: INGEST_TIMEOUT,
            read: Arc::new(Breaker::new(BREAKER_THRESHOLD, BREAKER_OPEN_FOR)),
            write: Arc::new(Breaker::new(BREAKER_THRESHOLD, BREAKER_OPEN_FOR)),
        })
    }

    #[cfg(test)]
    pub(crate) fn for_test(base_url: &str) -> Self {
        let base_url = base_url.to_owned();
        Self::from_lookup(move |name| match name {
            "HTP_RUM_O2_URL" => Some(base_url.clone()),
            "HTP_RUM_O2_TLS_NAME" => None,
            "HTP_RUM_O2_ORG" => Some("default".to_owned()),
            "HTP_RUM_INGEST_TOKEN" => Some("test-rum-token".to_owned()),
            "HTP_RUM_QUERY_USER" => Some("reader@example.test".to_owned()),
            "HTP_RUM_QUERY_TOKEN" => Some("test-query-token".to_owned()),
            _ => None,
        })
        .expect("test client")
    }

    #[cfg(test)]
    pub(crate) fn with_timeouts(mut self, timeout: Duration) -> Self {
        self.read_timeout = timeout;
        self.ingest_timeout = timeout;
        self
    }

    #[cfg(test)]
    pub(crate) fn with_open_period(mut self, open_for: Duration) -> Self {
        self.read = Arc::new(Breaker::new(self.read.threshold, open_for));
        self
    }

    /// While this is true at most one query gets through, so a caller with
    /// several must send one alone first.
    pub(crate) fn read_breaker_open(&self) -> bool {
        self.read.is_open()
    }

    #[cfg(test)]
    pub(crate) fn ingest_breaker_open(&self) -> bool {
        self.write.is_open()
    }

    /// Sends one rewritten batch. The caller has already removed anything the
    /// browser must not choose; no client address is passed on.
    pub(crate) async fn ingest(
        &self,
        params: &[(String, String)],
        user_agent: Option<&str>,
        body: String,
    ) -> Result<(), O2Error> {
        if !self.write.allow() {
            return Err(O2Error::Open);
        }
        let mut request = self
            .http
            .post(format!("{}/rum/v1/{}/rum", self.base, self.org))
            .query(params)
            .query(&[("o2-api-key", self.ingest_token.as_str())])
            .header("content-type", "text/plain;charset=UTF-8")
            .timeout(self.ingest_timeout)
            .body(body);
        if let Some(user_agent) = user_agent {
            request = request.header("user-agent", user_agent);
        }
        let result = match request.send().await {
            Ok(response) if response.status().is_success() => Ok(()),
            Ok(response) => Err(O2Error::Status(response.status().as_u16())),
            Err(error) => Err(transport(&error)),
        };
        self.write.record(!is_fault(result.as_ref().err().copied()));
        result
    }

    /// Runs one query and returns its rows. Times are microseconds.
    pub(crate) async fn search(
        &self,
        sql: &str,
        start_us: i64,
        end_us: i64,
        size: u32,
    ) -> Result<Vec<Value>, O2Error> {
        if !self.read.allow() {
            return Err(O2Error::Open);
        }
        let result = self.search_once(sql, start_us, end_us, size).await;
        self.read.record(!is_fault(result.as_ref().err().copied()));
        result
    }

    async fn search_once(
        &self,
        sql: &str,
        start_us: i64,
        end_us: i64,
        size: u32,
    ) -> Result<Vec<Value>, O2Error> {
        let response = self
            .http
            .post(format!("{}/api/{}/_search", self.base, self.org))
            .query(&[("type", "logs")])
            .basic_auth(&self.query_user, Some(&self.query_token))
            .timeout(self.read_timeout)
            .json(&json!({"query": {
                "sql": sql, "start_time": start_us, "end_time": end_us, "from": 0, "size": size
            }}))
            .send()
            .await
            .map_err(|error| transport(&error))?;
        let status = response.status();
        let body = response.bytes().await.map_err(|error| transport(&error))?;
        let parsed: Option<Value> = serde_json::from_slice(&body).ok();
        if status == StatusCode::BAD_REQUEST
            && parsed
                .as_ref()
                .and_then(|value| value.get("code"))
                .and_then(Value::as_i64)
                .is_some_and(|code| NO_DATA_CODES.contains(&code))
        {
            let message = parsed
                .as_ref()
                .and_then(|value| value.get("message"))
                .and_then(Value::as_str)
                .unwrap_or_default();
            return Err(OPTIONAL_COLUMNS
                .into_iter()
                .find(|name| message.contains(&format!("'{name}'")))
                .map_or(O2Error::MissingColumn, O2Error::MissingField));
        }
        if !status.is_success() {
            return Err(O2Error::Status(status.as_u16()));
        }
        match parsed.and_then(|mut value| value.get_mut("hits").map(Value::take)) {
            Some(Value::Array(hits)) => Ok(hits),
            _ => Err(O2Error::Body),
        }
    }
}

fn transport(error: &reqwest::Error) -> O2Error {
    if error.is_timeout() {
        O2Error::Timeout
    } else {
        O2Error::Transport
    }
}

/// Whether an outcome means the store itself is unwell. A request the store
/// answered and rejected on its own merits is not: one caller's bad input
/// must not close the store to everyone.
fn is_fault(error: Option<O2Error>) -> bool {
    match error {
        None | Some(O2Error::MissingColumn | O2Error::MissingField(_) | O2Error::Open) => false,
        Some(O2Error::Status(status)) => status >= 500 || matches!(status, 401 | 403 | 429),
        Some(O2Error::Timeout | O2Error::Transport | O2Error::Body) => true,
    }
}

#[cfg(test)]
#[path = "o2_tests.rs"]
mod tests;
