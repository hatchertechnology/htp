# Telemetry

HTP sends traces, metrics and logs with OpenTelemetry (OTLP). Each part is
switched on by environment settings; with none set, nothing is exported.

| Part | How | What it sends |
| --- | --- | --- |
| API (`apps/api`) | Built in (`src/telemetry.rs`) | One server span per request, named by method and route template; request duration and in-progress metrics; log events; a log record with the stack for any panic |
| Functions and scheduler (`supabase/functions`) | Deno's built-in OpenTelemetry | Spans for served requests and outbound calls, console output as logs, runtime metrics |
| Gateway (Caddy) | Caddy's `tracing` directive | One span per proxied request; health probes are not traced |
| Data API (PostgREST) | none | Container output only. It has Prometheus metrics on its admin port, which need a scraper |

The API and the gateway join the caller's trace when a request carries the W3C
`traceparent` header. The gateway passes it on to the functions; the API does
not pass it on yet (see "Not covered").

## Settings

API (OTLP over HTTP):

```
OTEL_EXPORTER_OTLP_ENDPOINT=http://<collector>:4318
OTEL_SERVICE_NAME=htp-api            # the default
OTEL_RESOURCE_ATTRIBUTES=service.namespace=htp
```

Functions and scheduler (each process has its own `OTEL_SERVICE_NAME`):

```
OTEL_DENO=true
OTEL_EXPORTER_OTLP_ENDPOINT=http://<collector>:4318
OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
```

Gateway (Caddy exports over gRPC only):

```
OTEL_SERVICE_NAME=htp-gateway
OTEL_EXPORTER_OTLP_PROTOCOL=grpc
OTEL_EXPORTER_OTLP_ENDPOINT=http://<collector>:4317
OTEL_EXPORTER_OTLP_INSECURE=true
```

## Real user monitoring counters

The API counts what its public RUM route does with each batch a browser
sends. These describe HTP's own handling; the visitors' events themselves go
to the RUM store, not to the collector.

| Metric | Meaning |
| --- | --- |
| `htp.rum.batches` | Batches received, by `outcome`: `forwarded`, `upstream_failed`, `dropped_rate` (per-website limit), `dropped_busy` (too many in flight), `dropped_open` (store breaker open), `dropped_track` (not a RUM batch), `dropped_empty` (no usable line), `dropped_lookup` (data API unreachable) |
| `htp.rum.events` | Events forwarded to the store |

A steady `dropped_open` or `upstream_failed` means batches are not reaching the
store: it is down, unreachable, or refusing the API's token. Visitors and the dashboard are unaffected, but the events are lost.

## What is never recorded

The API's spans, metrics and log events do not contain tokens, cookies, query
strings or request bodies. Span and metric names use the route template
(`/websites/{id}`), not the requested path. A refused sign-in logs which check
failed, not the token or its claims.

## Not covered

- The dashboard is static and served by Cloudflare; it sends no telemetry.
- The API's outbound calls (data API, identity provider, Google, Bing) have no
  spans of their own yet and do not pass the trace on. Time spent in them
  shows inside the request span.
