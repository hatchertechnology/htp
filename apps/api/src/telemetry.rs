//! OpenTelemetry for the API: request traces, request metrics, logs and panic
//! stacks, exported over OTLP/HTTP.
//!
//! Export is on only when `OTEL_EXPORTER_OTLP_ENDPOINT` is set, so tests and
//! local runs send nothing. The standard `OTEL_*` variables configure the
//! exporters; `OTEL_SERVICE_NAME` defaults to `htp-api`. Log lines always go to
//! standard error as well.
//!
//! Nothing here records a token, a cookie, a query string or a request body.
//! Span and metric names use the route template, never the requested path.

use std::time::Instant;

use axum::{
    extract::{MatchedPath, Request},
    http::HeaderMap,
    middleware::Next,
    response::Response,
};
use opentelemetry::{
    KeyValue, global,
    metrics::{Histogram, UpDownCounter},
    propagation::Extractor,
    trace::TracerProvider as _,
};
use opentelemetry_appender_tracing::layer::OpenTelemetryTracingBridge;
use opentelemetry_otlp::{LogExporter, MetricExporter, SpanExporter};
use opentelemetry_sdk::{
    Resource, logs::SdkLoggerProvider, metrics::SdkMeterProvider,
    propagation::TraceContextPropagator, trace::SdkTracerProvider,
};
use tracing::{Instrument, field::Empty};
use tracing_opentelemetry::OpenTelemetrySpanExt;
use tracing_subscriber::{EnvFilter, Layer, layer::SubscriberExt, util::SubscriberInitExt};

/// Flushes and stops the exporters when dropped at the end of `main`.
pub struct Telemetry {
    providers: Option<(SdkTracerProvider, SdkLoggerProvider, SdkMeterProvider)>,
}

impl Drop for Telemetry {
    fn drop(&mut self) {
        if let Some((traces, logs, metrics)) = self.providers.take() {
            // Meters last: the log processor may still record while it stops.
            let _ = traces.shutdown();
            let _ = logs.shutdown();
            let _ = metrics.shutdown();
        }
    }
}

/// Installs logging, and OTLP export when an endpoint is configured.
///
/// # Errors
/// Returns the reason an exporter could not be built from the `OTEL_*` settings.
pub fn init() -> Result<Telemetry, String> {
    install_panic_hook();
    let console = tracing_subscriber::fmt::layer()
        .with_writer(std::io::stderr)
        .with_ansi(false)
        .with_filter(EnvFilter::new("info"));
    if std::env::var_os("OTEL_EXPORTER_OTLP_ENDPOINT").is_none() {
        let _ = tracing_subscriber::registry().with(console).try_init();
        return Ok(Telemetry { providers: None });
    }

    let name = std::env::var("OTEL_SERVICE_NAME").unwrap_or_else(|_| "htp-api".to_owned());
    let resource = Resource::builder()
        .with_service_name(name)
        .with_attribute(KeyValue::new("service.version", env!("CARGO_PKG_VERSION")))
        .build();

    let traces = SdkTracerProvider::builder()
        .with_batch_exporter(
            SpanExporter::builder()
                .with_http()
                .build()
                .map_err(|error| format!("trace exporter: {error}"))?,
        )
        .with_resource(resource.clone())
        .build();
    let logs = SdkLoggerProvider::builder()
        .with_batch_exporter(
            LogExporter::builder()
                .with_http()
                .build()
                .map_err(|error| format!("log exporter: {error}"))?,
        )
        .with_resource(resource.clone())
        .build();
    let metrics = SdkMeterProvider::builder()
        .with_periodic_exporter(
            MetricExporter::builder()
                .with_http()
                .build()
                .map_err(|error| format!("metric exporter: {error}"))?,
        )
        .with_resource(resource)
        .build();

    global::set_text_map_propagator(TraceContextPropagator::new());
    global::set_tracer_provider(traces.clone());
    global::set_meter_provider(metrics.clone());

    // The exporters' own HTTP client must not feed the pipelines it serves.
    let quiet = "info,reqwest=off,hyper=off,hyper_util=off,h2=off,opentelemetry=off";
    let _ = tracing_subscriber::registry()
        .with(console)
        .with(
            tracing_opentelemetry::layer()
                .with_tracer(traces.tracer("htp-api"))
                .with_filter(EnvFilter::new(quiet)),
        )
        .with(OpenTelemetryTracingBridge::new(&logs).with_filter(EnvFilter::new(quiet)))
        .try_init();

    Ok(Telemetry {
        providers: Some((traces, logs, metrics)),
    })
}

/// A panic is logged with its location and stack before the default report.
fn install_panic_hook() {
    let default = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |panic| {
        let location = panic
            .location()
            .map(|at| format!("{}:{}", at.file(), at.line()))
            .unwrap_or_default();
        let stack = std::backtrace::Backtrace::force_capture().to_string();
        tracing::error!(
            exception.type = "panic",
            exception.stacktrace = stack,
            code.location = location,
            "panic"
        );
        default(panic);
    }));
}

struct Headers<'a>(&'a HeaderMap);

impl Extractor for Headers<'_> {
    fn get(&self, key: &str) -> Option<&str> {
        self.0.get(key).and_then(|value| value.to_str().ok())
    }

    fn keys(&self) -> Vec<&str> {
        self.0.keys().map(axum::http::HeaderName::as_str).collect()
    }
}

struct Meters {
    duration: Histogram<f64>,
    active: UpDownCounter<i64>,
}

fn meters() -> &'static Meters {
    static METERS: std::sync::OnceLock<Meters> = std::sync::OnceLock::new();
    METERS.get_or_init(|| {
        let meter = global::meter("htp-api");
        Meters {
            duration: meter
                .f64_histogram("http.server.request.duration")
                .with_unit("s")
                .with_description("Duration of HTTP server requests")
                .build(),
            active: meter
                .i64_up_down_counter("http.server.active_requests")
                .with_description("HTTP server requests in progress")
                .build(),
        }
    })
}

/// One server span and one duration measurement per request. Joins the
/// caller's trace when the request carries a `traceparent` header.
pub async fn http(request: Request, next: Next) -> Response {
    let method = request.method().as_str().to_owned();
    // The template (`/websites/{id}`), so names stay few and carry no ids.
    let route = request
        .extensions()
        .get::<MatchedPath>()
        .map_or_else(|| "unmatched".to_owned(), |path| path.as_str().to_owned());
    let span = tracing::info_span!(
        "request",
        otel.name = format!("{method} {route}"),
        otel.kind = "server",
        http.request.method = method,
        http.route = route,
        http.response.status_code = Empty,
        otel.status_code = Empty,
    );
    let parent = global::get_text_map_propagator(|from| from.extract(&Headers(request.headers())));
    let _ = span.set_parent(parent);

    let meters = meters();
    let base = [
        KeyValue::new("http.request.method", method),
        KeyValue::new("http.route", route),
    ];
    meters.active.add(1, &base);
    let started = Instant::now();
    let response = next.run(request).instrument(span.clone()).await;
    meters.active.add(-1, &base);

    let status = response.status();
    span.record("http.response.status_code", status.as_u16());
    if status.is_server_error() {
        span.record("otel.status_code", "ERROR");
    }
    let [method, route] = base;
    meters.duration.record(
        started.elapsed().as_secs_f64(),
        &[
            method,
            route,
            KeyValue::new("http.response.status_code", i64::from(status.as_u16())),
        ],
    );
    response
}
