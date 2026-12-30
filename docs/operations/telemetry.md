# Backend telemetry

Metrics, traces, unexpected-error events and readiness for the backend process. The code is in
[`src/telemetry`](../../src/telemetry); the tRPC middleware that feeds it is `observeMiddleware` in
[`src/trpc.ts`](../../src/trpc.ts). Alerts are in [`prometheus/backend-rules.yaml`](prometheus/backend-rules.yaml),
what to do when they fire in [incident-runbook.md](incident-runbook.md), and the cluster changes it needs in
[deployment-proposal.md](deployment-proposal.md).

## Configuration

The behaviour is fixed; only deployment configuration is read (`src/telemetry/config.ts`). An invalid value logs
`telemetry_config` and leaves telemetry off rather than stopping the server.

- **Metrics are always recorded** (about 20 µs per call, see [Overhead](#overhead)). Their label sets are bounded.
  Serving them is opt-in: without `METRICS_PORT` or `METRICS_TOKEN` nothing serves them, and the start logs
  `[TELEMETRY] metrics are recorded but not served`.
- **Traces are exported exactly when an OTLP endpoint is set**, every trace (sample ratio 1), with up to 2,048 spans
  waiting for export.
- A call slower than 1 s logs one `slow_call` line; unexpected errors log one sanitized `unexpected_error` line.
- The environment on error events and traces is `NODE_ENV`. The `release` label is the commit the image was built from:
  `.github/workflows/docker.yaml` passes it to the Dockerfile as `BUILD_COMMIT`. Operators never set it; a local run
  reports `unknown`.

| Variable | Default | Effect |
|---|---|---|
| `METRICS_PORT` | unset | A second listener serving only `GET /metrics`, so a NetworkPolicy can admit the scraper to that port alone. Checks the token too when one is set. |
| `METRICS_TOKEN` | unset | ≥ 32 characters. `/internal/metrics` on the main port needs `Authorization: Bearer <token>`; without a token that route answers 404. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | unset | Base URL of an OpenTelemetry collector (OTLP/HTTP JSON); `/v1/traces` is appended. Setting it turns traces on. |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | unset | Full `/v1/traces` URL; takes precedence over the base one. |
| `OTEL_EXPORTER_OTLP_HEADERS` | unset | `key=value,…` (URL-encoded) headers for the collector. |
| `SENTRY_DSN` | unset | Also send unexpected-error events to Sentry. **Release gate: the team approves the destination first.** |

The rollout switches of the scaling release (`TELEMETRY_METRICS`, `TELEMETRY_TRACES`, `TELEMETRY_TRACE_SAMPLE_RATIO`,
`TELEMETRY_TRACE_QUEUE`, `TELEMETRY_SLOW_CALL_MS`, `TELEMETRY_RELEASE`, `TELEMETRY_ENVIRONMENT`) are ignored if still set.
To stop exporting traces, unset the endpoint and restart.

## What a call records

Each tRPC procedure call, including each call of a batched HTTP request, is one **server attempt**. A client retry is a
second attempt: the server counts both; counting a logical client operation once (start through decode, retries
included) is the client's span, which continues into the server through `traceparent`.

### Outcomes

HTTP 200 (or 207 for a batch) can carry failed operations, so the outcome is read from each procedure's own result
(`src/telemetry/outcome.ts`):

| Outcome | From | Eligible | Spends budget |
|---|---|---|---|
| `ok` | a result | yes | no |
| `rejected` | returned `false`, `{ success: false }`, a domain `{ error }` code; thrown `CONFLICT`, `PRECONDITION_FAILED`, `TOO_MANY_REQUESTS` | yes | no |
| `not_found` | thrown `NOT_FOUND`, returned `{ error: "…NOT_FOUND" }` | yes | no |
| `invalid` | input validation, `BAD_REQUEST`, `PARSE_ERROR`, `PAYLOAD_TOO_LARGE` | no | no |
| `denied` | `UNAUTHORIZED`, `FORBIDDEN` (missing token, scope, permission) | no | no |
| `cancelled` | `CLIENT_CLOSED_REQUEST`, or the request signal aborted before a failure | no | no |
| `timeout` | `TIMEOUT`, `GATEWAY_TIMEOUT`, a `TimeoutError` or a query-timeout code in the cause chain | yes | **yes** |
| `unavailable` | `SERVICE_UNAVAILABLE` (e.g. IdP keys), `BAD_GATEWAY` | yes | **yes** |
| `error` | any other throw; returned `INTERNAL_SERVER_ERROR`, `DECRYPT_ERROR`, `ENCRYPT_ERROR`, `BOT_ERROR` (how several routers report a caught database outage) | yes | **yes** |

Returned failures use the same detection as the audit log (`returnedError` in `src/audit`). A procedure whose returned
shape the defaults misread declares its own reading next to the procedure (keyed by path rather than in the meta, so
the published router types stay unchanged):

```ts
classifyResults("tg.example.get", (data) => (data.error === "UPSTREAM" ? "unavailable" : undefined))
```

A handler that serves a call from one of two implementations during a rollout names it, so dashboards split by it:
`ctx.observe.setVariant("prepared")`.

### Metrics

Labels never carry people: `procedure` (a real procedure path), `caller` (the client id from the verified token, or
`unauthenticated`), `outcome`, `variant` and `release`. Values that are not short code-like words become `invalid`.
Each metric holds at most 2000 label sets; more fold into one `(overflow)` series and count in
`pn_telemetry_series_overflow_total`.

| Metric | Type | Labels |
|---|---|---|
| `pn_rpc_calls_total` | counter | procedure, caller, outcome, variant |
| `pn_rpc_call_duration_seconds` | histogram (5 ms … 255 s) | procedure, caller, outcome, variant |
| `pn_http_requests_total` | counter | route (template), method, status_class |
| `pn_http_request_duration_seconds` | histogram | route, status_class |
| `pn_http_response_bytes` | histogram | route (when the response declares its length) |
| `pn_error_events_total` | counter | destination: `log`, `sentry`, `suppressed`, `dropped` |
| `pn_audit_write_failures_total` | counter | — |
| `pn_auth_snapshot_age_seconds` | gauge | — |
| `pn_job_oldest_age_seconds` | gauge | queue: `people_commands`, `people_mail`, `association_mail`, `group_short_links`, `blog_short_links` |
| `pn_delivery_unknown_outcomes` | gauge | — |
| `pn_ready`, `pn_draining`, `pn_readiness_check_ok` | gauge | check |
| `pn_telemetry_dropped_total` | counter | pipeline (`traces`, `calls`), reason |
| `pn_telemetry_export_failures_total` | counter | pipeline (`traces`, `errors`) |
| `pn_telemetry_attributes_dropped_total`, `pn_telemetry_queue_length` | counter, gauge | — |
| `pn_event_loop_lag_seconds`, `pn_event_loop_lag_recent_max_seconds` | histogram, gauge | — |
| `process_resident_memory_bytes`, `pn_process_heap_used_bytes`, `process_cpu_*_seconds_total`, `process_start_time_seconds` | gauge | — |
| `pn_build_info` | gauge | runtime |

Every series also carries `release`. Other modules register their own metrics on `telemetryRegistry()`. Workers report
their oldest waiting item with `recordJobAge(queue, ageMs)`, as found at the start of each minute's run: the People
outbox job (`src/cron.ts`) and the association mail job (`src/runtime/association-delivery.ts`, queue
`association_mail`, the oldest due mail in every mode). The association mail job also records
`recordDeliveryUnknownOutcomes(count)`: the unknown outcomes no operator has settled, for
`BackendDeliveryUnknownOutcomes`. Both read one statement over the open rows; no id or address leaves it.

### Traces

One trace pipeline: the OpenTelemetry API (`@opentelemetry/api`) with the backend's own small provider
(`src/telemetry/tracing.ts`), an AsyncLocalStorage context and a bounded exporter queue. Any library using the API
(drizzle, Effect's OpenTelemetry bridge) lands in the same pipeline; there is no second SDK.

- An HTTP request to `/api/trpc/*` is one `SERVER` span (`GET /api/trpc/{procedures}`); each procedure in it is a
  child span named after the procedure, with `pn.caller`, `pn.outcome`, `pn.variant` and `pn.request_id` (the request
  id the audit log keeps, so a trace and its audit events can be joined). `auth.authenticate` and `audit.write` are
  child spans; `withSpan(name, attributes, fn)` adds more.
- `traceparent` from in-cluster callers continues their trace; requests that came through the public ingress
  (`x-polinetwork-ingress`) start a new one. `tracestate` and baggage are never read or sent.
- Spans keep only the attribute keys in `SPAN_ATTRIBUTES`; any other key (drizzle's query text and parameters, if its
  tracing were enabled) is dropped and counted. Exceptions keep their class name, never their message or stack;
  status messages are dropped.
- Export: batches of up to 256 spans every 2 s, one in flight, 5 s timeout, one retry, then dropped and counted. The
  queue holds 2,048 spans. An unreachable collector costs one counter increment per lost batch; it
  never delays or fails a request. Shutdown flushes for up to 3 s by default; the server's stop sequence gives it 2.5 s.
- Not yet instrumented (owners): SQL round trips and pool saturation (`src/db`, A3; Bun SQL's pool is opaque, so record
  round-trip time and in-flight queries), decryption, group-search ranking (A4), Effect spans (not bridged yet: no
  single runtime runs every effect, see `docs/internals/effect.md`). The association mail provider call is a span,
  `association_mail.send` with `pn.dependency` = `graph` or `smtp`, in both outboxes (`src/associations/index.ts`); the Progetti
  portal's is `project_mail.send` (`src/projects/index.ts`).

### Unexpected-error events

For `error`, `timeout` and `unavailable` the process logs one `unexpected_error` line and counts it. The event has the
root cause's class and code (SQLSTATE, `ECONNREFUSED`, the tRPC code), the procedure, outcome, caller, release,
request id, trace id and stack frames (file, function, line). Never the message, a cause's text, an input or a header:
database and provider errors quote the values they failed on.

With `SENTRY_DSN`, the same event goes to Sentry through a minimal envelope client (`src/telemetry/errors.ts`), not the
Sentry SDK: nothing is captured automatically, there are no breadcrumbs, no request or user data, and no second tracing
pipeline. Events are grouped by error class, procedure and release, at most 5 per fingerprint a minute, at most 50
sends waiting; Sentry being down is counted and otherwise ignored. Source maps resolve through debug ids if the release
pipeline runs `sentry-cli sourcemaps inject` and `upload` on `dist/` (a release gate: validate with a synthetic throw).

### Liveness and readiness

- `GET /livez`: always `200 ok`. Restarting the process does not fix a dependency.
- `GET /readyz` (and its alias `GET /ready`): `503` while starting and from the first moment of shutdown
  (`draining`), and while a registered critical check fails. The phase is the process lifecycle's
  (`src/runtime/lifecycle.ts`): `src/server.ts` makes readiness `follow` it, so there is one source of truth. Only the database is registered (`select 1`, 1 s deadline, results cached 2 s): with a single
  replica a failing check removes the only endpoint, so dependencies with a fallback (the access snapshot) stay out.
- All of these routes are cluster-internal: the public ingress guard (`src/public`) admits only `/public/...`.

## Privacy rules

- No identifier of a person (subject, Telegram id, e-mail, IP address) in a label, attribute or event. Client ids are
  service identities and allowed.
- No automatic body, header, query-string or cookie reads; the HTTP middleware reads only the method, the route
  template, the status and the declared length.
- No raw `err` objects in telemetry events; class and code only.
- Audit before and after values never enter spans (the `audit.write` span carries the row count).
- Retention: traces short-lived, proposed seven-day ceiling in the collector backend; Prometheus keeps 14 days today.

`tests/telemetry-privacy.test.ts` seeds tokens, cookies, addresses, mail, actor ids, invite links, query strings,
search context, SQL values, raw inputs, ciphertext, plaintext, tracestate and baggage through a real HTTP batch and a
mutation, and checks that none appears in the logs, the metrics or the bytes sent to the OTLP collector (including a
retried export) and to Sentry.

## Overhead

`bun --no-env-file scripts/telemetry-overhead.ts 2000 10` runs a trivial tRPC query through Hono's in-process fetch,
20,000 measured calls per variant in interleaved rounds (Bun 1.4.5, shared 12-core VM, load average 6–8 from other
work: expect a few µs of noise).

| Variant | Mean | p95 | Added per call (mean) |
|---|---:|---:|---:|
| No observation middleware | 23.8 µs | 37.0 µs | — |
| Started, no metrics or traces | 32.0 µs | 51.5 µs | +8 µs |
| Metrics on (production default) | 43.8 µs | 62.4 µs | +20 µs |
| Metrics and traces (serialization included) | 60.7 µs | 80.2 µs | +37 µs |

A no-op tRPC middleware alone costs about 3.4 µs. Relative to the trivial call the overhead is large; relative to the
fastest real operations in the plan (p95 about 1.1–1.8 ms) it is about 0.5% without metrics, 1–2% with metrics and
2–3.5% with traces, under the plan's 5% investigation threshold. With traces on, p99 of the trivial call rises to
about 0.5 ms when a 256-span batch is serialized on the event loop; if that matters, lower `TRACE_SAMPLE_RATIO` in
`src/telemetry/config.ts` (1 today) or turn trace export off; sampling in the collector doesn't help, since it happens
after the backend has serialized the spans. Repeat the comparison under load on the release candidate (A9).

## Interfaces for other lanes

```ts
import {
  observeCall,        // ({ procedure, caller, outcome, durationMs, variant? }) — finite values, never throws
  memoryCallSink,     // tests: { calls, remove }
  startTelemetry,     // ({ config, logger, spanExporter?, fetch?, processMetrics? })
  shutdown,           // async, bounded (default 3 s), idempotent, never throws
  readiness,          // register(name, check, timeoutMs), follow(phase), markStarted(), markDraining(), state()
  readinessResponse, metricsHandler, startMetricsServer,
  telemetryRegistry,  // counter / gauge / histogram / gaugeCallback for module metrics
  recordJobAge,       // (queue, ageMs | null): pn_job_oldest_age_seconds{queue}
  recordDeliveryUnknownOutcomes, // (count): pn_delivery_unknown_outcomes
  withSpan,           // (name, allowlisted attributes, fn)
} from "@/telemetry"
```
