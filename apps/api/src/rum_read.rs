//! Owner read routes for real user monitoring.
//!
//! The store may be down, slow or not configured, and the dashboard must not
//! look broken when it is. So every answer about data is `200` with either
//! `available: true` and the data, or `available: false` and a reason; the
//! store's own error text never leaves this module.
use crate::{
    o2::{O2Client, O2Error},
    websites::WebsiteStore,
};
use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
};
use chrono::{DateTime, SecondsFormat, Utc};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, PoisonError},
    time::{Duration, Instant},
};
use uuid::Uuid;

pub(crate) const CACHE_TTL: Duration = Duration::from_secs(60);
pub(crate) const MAX_RANGE_DAYS: i64 = 31;
const DEFAULT_RANGE_DAYS: i64 = 7;
const CACHE_CAP: usize = 2_000;
const MICROS_PER_DAY: i64 = 24 * 3600 * 1_000_000;

/// The fixed queries. The only value placed in one is a website id, taken
/// from a `Uuid`, so no request text can reach the store's SQL. A view is
/// stored as several rows, so views are counted by distinct id and a vital is
/// each view's largest value.
pub(crate) mod sql {
    use uuid::Uuid;

    fn rows(website: Uuid, kind: &str) -> String {
        format!("FROM \"_rumdata\" WHERE htp_website_id = '{website}' AND type = '{kind}'")
    }

    pub(crate) fn counts(website: Uuid) -> String {
        format!(
            "SELECT count(DISTINCT view_id) AS views, count(DISTINCT session_id) AS sessions {}",
            rows(website, "view")
        )
    }

    pub(crate) fn vitals(website: Uuid) -> String {
        format!(
            "SELECT approx_percentile_cont(lcp, 0.75) AS lcp, approx_percentile_cont(inp, 0.75) AS inp, \
             approx_percentile_cont(cls, 0.75) AS cls, approx_percentile_cont(fcp, 0.75) AS fcp, \
             approx_percentile_cont(ttfb, 0.75) AS ttfb FROM (SELECT view_id, \
             max(view_largest_contentful_paint) AS lcp, max(view_interaction_to_next_paint) AS inp, \
             max(view_cumulative_layout_shift) AS cls, max(view_first_contentful_paint) AS fcp, \
             max(view_first_byte) AS ttfb {} GROUP BY view_id)",
            rows(website, "view")
        )
    }

    pub(crate) fn error_count(website: Uuid) -> String {
        format!("SELECT count(*) AS errors {}", rows(website, "error"))
    }

    pub(crate) fn daily(website: Uuid) -> String {
        format!(
            "SELECT date_trunc('day', to_timestamp_micros(seen)) AS day, count(*) AS views, \
             approx_percentile_cont(lcp, 0.75) AS lcp FROM (SELECT view_id, min(_timestamp) AS seen, \
             max(view_largest_contentful_paint) AS lcp {} GROUP BY view_id) GROUP BY day ORDER BY day",
            rows(website, "view")
        )
    }

    pub(crate) fn pages(website: Uuid) -> String {
        format!(
            "SELECT path, count(*) AS views, approx_percentile_cont(lcp, 0.75) AS lcp, \
             approx_percentile_cont(inp, 0.75) AS inp, approx_percentile_cont(cls, 0.75) AS cls \
             FROM (SELECT view_id, max(htp_path) AS path, max(view_largest_contentful_paint) AS lcp, \
             max(view_interaction_to_next_paint) AS inp, max(view_cumulative_layout_shift) AS cls {} \
             GROUP BY view_id) GROUP BY path ORDER BY views DESC LIMIT 25",
            rows(website, "view")
        )
    }

    pub(crate) fn error_groups(website: Uuid) -> String {
        format!(
            "SELECT error_message AS message, count(*) AS n, count(DISTINCT htp_path) AS pages, \
             max(_timestamp) AS last_seen {} GROUP BY error_message ORDER BY n DESC LIMIT 25",
            rows(website, "error")
        )
    }

    pub(crate) fn recent_errors(website: Uuid) -> String {
        format!(
            "SELECT _timestamp AS time, error_message AS message, error_stack AS stack, \
             error_source AS source, htp_path AS path, user_agent_user_agent_family AS browser {} \
             ORDER BY _timestamp DESC LIMIT 50",
            rows(website, "error")
        )
    }

    pub(crate) fn forms(website: Uuid) -> String {
        format!(
            "SELECT context_form AS form, context_path AS path, \
             count(*) FILTER (WHERE action_target_name = 'form_start') AS started, \
             count(*) FILTER (WHERE action_target_name = 'form_submit') AS submitted {} \
             AND action_type = 'custom' AND action_target_name IN ('form_start', 'form_submit') \
             GROUP BY context_form, context_path ORDER BY started DESC LIMIT 50",
            rows(website, "action")
        )
    }
}

type Cache = HashMap<(Uuid, &'static str, i64, i64), (Instant, Value)>;

#[derive(Clone)]
struct ReadState {
    store: WebsiteStore,
    o2: Option<O2Client>,
    cache: Arc<Mutex<Cache>>,
}

/// `o2` is `None` when the feature is not configured; the routes then say so.
pub(crate) fn router(store: WebsiteStore, o2: Option<O2Client>) -> Router {
    Router::new()
        .route("/websites/{id}/rum/summary", get(summary))
        .route("/websites/{id}/rum/pages", get(pages))
        .route("/websites/{id}/rum/errors", get(errors))
        .route("/websites/{id}/rum/forms", get(forms))
        .with_state(ReadState {
            store,
            o2,
            cache: Arc::default(),
        })
}

#[derive(Deserialize)]
struct Range {
    from: Option<String>,
    to: Option<String>,
}

/// The range in microseconds: RFC 3339 instants, the last seven days by
/// default, never empty, reversed or longer than 31 days.
fn bounds(range: &Range, now: DateTime<Utc>) -> Option<(i64, i64)> {
    let parse = |text: &String| {
        DateTime::parse_from_rfc3339(text)
            .ok()
            .map(|at| at.timestamp_micros())
    };
    let end = match &range.to {
        Some(text) => parse(text)?,
        None => now.timestamp_micros(),
    };
    let start = match &range.from {
        Some(text) => parse(text)?,
        None => end - DEFAULT_RANGE_DAYS * MICROS_PER_DAY,
    };
    (start < end && end - start <= MAX_RANGE_DAYS * MICROS_PER_DAY).then_some((start, end))
}

fn unavailable(reason: &'static str) -> Response {
    Json(json!({"available": false, "reason": reason})).into_response()
}

struct Unavailable;

/// A website with no events yet has no columns or no stream; that is an empty
/// answer. Anything else the store could not answer hides the pane.
fn settle(result: Result<Vec<Value>, O2Error>) -> Result<Vec<Value>, Unavailable> {
    match result {
        Ok(rows) => Ok(rows),
        Err(O2Error::MissingColumn | O2Error::MissingField(_)) => Ok(Vec::new()),
        Err(error) => {
            if error != O2Error::Open {
                tracing::warn!(reason = error.label(), "RUM read failed");
            }
            Err(Unavailable)
        }
    }
}

/// Runs a query, leaving out each measurement the store has no column for.
async fn search(
    o2: &O2Client,
    sql: &str,
    start: i64,
    end: i64,
    size: u32,
) -> Result<Vec<Value>, O2Error> {
    let mut sql = sql.to_owned();
    loop {
        match o2.search(&sql, start, end, size).await {
            Err(O2Error::MissingField(name)) if sql.contains(&format!("max({name})")) => {
                sql = sql.replace(&format!("max({name})"), "max(CAST(NULL AS DOUBLE))");
            }
            result => return result,
        }
    }
}

/// The first of several queries, sent alone when the breaker would refuse the
/// others until one succeeds. Otherwise the first load after an outage fails.
async fn probe(
    o2: &O2Client,
    sql: &str,
    start: i64,
    end: i64,
    size: u32,
) -> Option<Result<Vec<Value>, O2Error>> {
    if o2.read_breaker_open() {
        Some(search(o2, sql, start, end, size).await)
    } else {
        None
    }
}

/// The probe's result, or the query itself when no probe was needed.
async fn first(
    probed: Option<Result<Vec<Value>, O2Error>>,
    query: impl Future<Output = Result<Vec<Value>, O2Error>>,
) -> Result<Vec<Value>, O2Error> {
    match probed {
        Some(result) => result,
        None => query.await,
    }
}

fn number(row: &Value, name: &str) -> Option<f64> {
    row.get(name).and_then(Value::as_f64)
}

fn count(row: Option<&Value>, name: &str) -> Value {
    row.and_then(|row| row.get(name))
        .filter(|value| value.is_u64())
        .cloned()
        .unwrap_or_else(|| json!(0))
}

/// Nanoseconds, as stored, to milliseconds with one decimal.
fn millis(row: &Value, name: &str) -> Value {
    number(row, name).map_or(Value::Null, |ns| json!((ns / 100_000.0).round() / 10.0))
}

fn text(row: &Value, name: &str, limit: usize) -> Value {
    row.get(name)
        .and_then(Value::as_str)
        .map_or(Value::Null, |text| {
            json!(text.chars().take(limit).collect::<String>())
        })
}

fn instant(row: &Value, name: &str) -> Value {
    row.get(name)
        .and_then(Value::as_i64)
        .and_then(DateTime::from_timestamp_micros)
        .map_or(Value::Null, |at| {
            json!(at.to_rfc3339_opts(SecondsFormat::Secs, true))
        })
}

type Built = Result<Value, Unavailable>;

async fn build_summary(o2: &O2Client, id: Uuid, start: i64, end: i64) -> Built {
    // Together, so the whole answer is bounded by one read timeout.
    let queries = [
        sql::counts(id),
        sql::vitals(id),
        sql::error_count(id),
        sql::daily(id),
    ];
    let probed = probe(o2, &queries[0], start, end, 1).await;
    if let Some(Err(error)) = probed {
        settle(Err(error))?;
    }
    let (counts, vitals, errors, daily) = tokio::join!(
        first(probed, search(o2, &queries[0], start, end, 1)),
        search(o2, &queries[1], start, end, 1),
        search(o2, &queries[2], start, end, 1),
        search(o2, &queries[3], start, end, 64),
    );
    let (counts, vitals, errors, daily) = (
        settle(counts)?,
        settle(vitals)?,
        settle(errors)?,
        settle(daily)?,
    );
    let vitals = vitals.first().cloned().unwrap_or(Value::Null);
    Ok(json!({
        "views": count(counts.first(), "views"),
        "sessions": count(counts.first(), "sessions"),
        "errors": count(errors.first(), "errors"),
        "vitals": {
            "lcp_ms": millis(&vitals, "lcp"),
            "inp_ms": millis(&vitals, "inp"),
            "cls": number(&vitals, "cls"),
            "fcp_ms": millis(&vitals, "fcp"),
            "ttfb_ms": millis(&vitals, "ttfb"),
        },
        "daily": daily.iter().map(|row| json!({
            "date": text(row, "day", 10),
            "views": count(Some(row), "views"),
            "lcp_ms": millis(row, "lcp"),
        })).collect::<Vec<_>>(),
    }))
}

async fn build_pages(o2: &O2Client, id: Uuid, start: i64, end: i64) -> Built {
    let rows = settle(search(o2, &sql::pages(id), start, end, 25).await)?;
    Ok(json!({"pages": rows.iter().map(|row| json!({
        "path": text(row, "path", 512),
        "views": count(Some(row), "views"),
        "lcp_ms": millis(row, "lcp"),
        "inp_ms": millis(row, "inp"),
        "cls": number(row, "cls"),
    })).collect::<Vec<_>>()}))
}

async fn build_errors(o2: &O2Client, id: Uuid, start: i64, end: i64) -> Built {
    let queries = [sql::error_groups(id), sql::recent_errors(id)];
    let probed = probe(o2, &queries[0], start, end, 25).await;
    if let Some(Err(error)) = probed {
        settle(Err(error))?;
    }
    let (groups, recent) = tokio::join!(
        first(probed, search(o2, &queries[0], start, end, 25)),
        search(o2, &queries[1], start, end, 50),
    );
    let (groups, recent) = (settle(groups)?, settle(recent)?);
    Ok(json!({
        "groups": groups.iter().map(|row| json!({
            "message": text(row, "message", 500),
            "count": count(Some(row), "n"),
            "pages": count(Some(row), "pages"),
            "last_seen": instant(row, "last_seen"),
        })).collect::<Vec<_>>(),
        "recent": recent.iter().map(|row| json!({
            "time": instant(row, "time"),
            "message": text(row, "message", 500),
            "stack": text(row, "stack", 8000),
            "source": text(row, "source", 40),
            "path": text(row, "path", 512),
            "browser": text(row, "browser", 80),
        })).collect::<Vec<_>>(),
    }))
}

async fn build_forms(o2: &O2Client, id: Uuid, start: i64, end: i64) -> Built {
    let rows = settle(o2.search(&sql::forms(id), start, end, 50).await)?;
    Ok(json!({"forms": rows.iter().map(|row| {
        let started = number(row, "started").unwrap_or(0.0);
        let submitted = number(row, "submitted").unwrap_or(0.0);
        json!({
            "form": text(row, "form", 100),
            "path": text(row, "path", 512),
            "started": count(Some(row), "started"),
            "submitted": count(Some(row), "submitted"),
            "rate": (started > 0.0).then(|| (submitted / started * 10_000.0).round() / 10_000.0),
        })
    }).collect::<Vec<_>>()}))
}

/// The checks every route shares, in order: configured, owned, enabled, a
/// valid range. Then the cache, then the store.
async fn answer<F>(
    state: ReadState,
    id: Uuid,
    headers: HeaderMap,
    range: Range,
    route: &'static str,
    build: impl FnOnce(O2Client, Uuid, i64, i64) -> F,
) -> Response
where
    F: Future<Output = Built>,
{
    let Some(o2) = state.o2 else {
        return unavailable("not_configured");
    };
    let setting = match state.store.read_rum(&headers, id).await {
        Ok(setting) => setting,
        Err(error) => return error.into_response(),
    };
    if !setting.enabled {
        return unavailable("disabled");
    }
    let Some((start, end)) = bounds(&range, Utc::now()) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": "Give from and to as RFC 3339 times, in order, at most 31 days apart."})),
        )
            .into_response();
    };
    let key = (id, route, start, end);
    let cached = {
        let cache = state.cache.lock().unwrap_or_else(PoisonError::into_inner);
        cache
            .get(&key)
            .filter(|(at, _)| at.elapsed() < CACHE_TTL)
            .map(|(_, body)| body.clone())
    };
    if let Some(body) = cached {
        return Json(body).into_response();
    }
    let Ok(mut body) = build(o2, id, start, end).await else {
        return unavailable("unavailable");
    };
    body["available"] = json!(true);
    body["enabled"] = json!(true);
    let mut cache = state.cache.lock().unwrap_or_else(PoisonError::into_inner);
    if cache.len() >= CACHE_CAP {
        cache.clear();
    }
    cache.insert(key, (Instant::now(), body.clone()));
    drop(cache);
    Json(body).into_response()
}

async fn summary(
    State(state): State<ReadState>,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
    Query(range): Query<Range>,
) -> Response {
    answer(
        state,
        id,
        headers,
        range,
        "summary",
        |o2, id, start, end| async move { build_summary(&o2, id, start, end).await },
    )
    .await
}

async fn pages(
    State(state): State<ReadState>,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
    Query(range): Query<Range>,
) -> Response {
    answer(
        state,
        id,
        headers,
        range,
        "pages",
        |o2, id, start, end| async move { build_pages(&o2, id, start, end).await },
    )
    .await
}

async fn errors(
    State(state): State<ReadState>,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
    Query(range): Query<Range>,
) -> Response {
    answer(
        state,
        id,
        headers,
        range,
        "errors",
        |o2, id, start, end| async move { build_errors(&o2, id, start, end).await },
    )
    .await
}

async fn forms(
    State(state): State<ReadState>,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
    Query(range): Query<Range>,
) -> Response {
    answer(
        state,
        id,
        headers,
        range,
        "forms",
        |o2, id, start, end| async move { build_forms(&o2, id, start, end).await },
    )
    .await
}

#[cfg(test)]
#[path = "rum_read_tests.rs"]
mod tests;
