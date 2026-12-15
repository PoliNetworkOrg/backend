import { createHash, timingSafeEqual } from "node:crypto"
import type { Logger } from "pino"
import { DISABLED, type TelemetryConfig } from "./config"
import { createErrorReporting, type ErrorEvent, type ErrorReporting } from "./errors"
import { finiteNonNegative, safeLabel } from "./labels"
import { BYTES_BUCKETS, DURATION_BUCKETS, MetricsRegistry } from "./metrics"
import { OUTCOMES, type Outcome } from "./outcome"
import { startProcessMetrics } from "./process"
import { createReadiness } from "./readiness"
import {
  otlpHttpExporter,
  registerTracing,
  type SpanData,
  type SpanExporter,
  SpanQueue,
  TelemetryTracerProvider,
} from "./tracing"

/**
 * Telemetry for the backend process: per-call metrics, the trace pipeline, unexpected-error events and readiness.
 *
 * `observeCall` is safe to call before `startTelemetry` (it then reaches only the sinks tests added). `startTelemetry`
 * is called once at boot with the configuration from `loadTelemetryConfig`; `shutdown` flushes bounded queues within a
 * deadline and never throws. See `docs/operations/telemetry.md`.
 */

export { loadTelemetryConfig, type TelemetryConfig } from "./config"
export type { ErrorEvent } from "./errors"
export { classifyResults, type Outcome, type OutcomeRule } from "./outcome"
export { readinessResponse } from "./readiness"
export { activeTraceId, withSpan } from "./tracing"

/** One server attempt of one procedure. A batched HTTP request produces one per procedure. */
export type ObservedCall = {
  procedure: string
  /** The calling client's id from its verified token, or `unauthenticated`. Never a user. */
  caller: string
  outcome: Outcome
  /** Monotonic milliseconds from the procedure's start to its result. */
  durationMs: number
  /** Which implementation served the call during a rollout, e.g. `live` / `prepared`. */
  variant?: string
}

export type CallSink = (call: Required<ObservedCall>) => void

const sinks = new Set<CallSink>()

/** Adds a sink every observed call reaches; returns its removal. */
export function addCallSink(sink: CallSink): () => void {
  sinks.add(sink)
  return () => sinks.delete(sink)
}

/** Keeps observed calls in memory, for tests. */
export function memoryCallSink() {
  const calls: Required<ObservedCall>[] = []
  const remove = addCallSink((call) => calls.push(call))
  return { calls, remove }
}

/** Records one call. Values that are not finite or not code-like are replaced or dropped, never thrown on. */
export function observeCall(call: ObservedCall): void {
  const durationMs = finiteNonNegative(call.durationMs)
  if (durationMs === null || !OUTCOMES.includes(call.outcome)) {
    state.instruments.dropped.inc({ pipeline: "calls", reason: "invalid" })
    return
  }
  const clean: Required<ObservedCall> = {
    procedure: safeLabel(call.procedure),
    caller: safeLabel(call.caller, "unknown-client"),
    outcome: call.outcome,
    durationMs,
    variant: safeLabel(call.variant ?? "default"),
  }
  for (const sink of sinks) {
    try {
      sink(clean)
    } catch {
      state.instruments.dropped.inc({ pipeline: "calls", reason: "sink_error" })
    }
  }
}

function instrumentsOf(registry: MetricsRegistry) {
  const callLabels = ["procedure", "caller", "outcome", "variant"]
  return {
    calls: registry.counter(
      "pn_rpc_calls_total",
      "Server attempts per tRPC procedure, by calling client, outcome and variant.",
      callLabels
    ),
    duration: registry.histogram(
      "pn_rpc_call_duration_seconds",
      "Server time per tRPC procedure attempt, from the procedure's start to its result.",
      callLabels,
      DURATION_BUCKETS
    ),
    httpRequests: registry.counter("pn_http_requests_total", "HTTP requests by route template and status class.", [
      "route",
      "method",
      "status_class",
    ]),
    httpDuration: registry.histogram(
      "pn_http_request_duration_seconds",
      "HTTP request time by route template, one per request (a batch counts once).",
      ["route", "status_class"],
      DURATION_BUCKETS
    ),
    httpBytes: registry.histogram(
      "pn_http_response_bytes",
      "Response body size, when the response declares it.",
      ["route"],
      BYTES_BUCKETS
    ),
    dropped: registry.counter("pn_telemetry_dropped_total", "Telemetry lost before export, by pipeline and reason.", [
      "pipeline",
      "reason",
    ]),
    exportFailures: registry.counter("pn_telemetry_export_failures_total", "Failed export attempts by pipeline.", [
      "pipeline",
    ]),
    attributesDropped: registry.counter(
      "pn_telemetry_attributes_dropped_total",
      "Span attributes dropped because their key is not on the allowlist."
    ),
    errorEvents: registry.counter("pn_error_events_total", "Unexpected-error events by where they went.", [
      "destination",
    ]),
    auditWriteFailures: registry.counter(
      "pn_audit_write_failures_total",
      "Audit events that could not be written after the call they describe."
    ),
  }
}

type State = {
  config: TelemetryConfig
  registry: MetricsRegistry
  instruments: ReturnType<typeof instrumentsOf>
  errors: ErrorReporting | null
  logger: Pick<Logger, "error" | "warn" | "info"> | null
  queue: SpanQueue | null
  stops: Array<() => void | Promise<void>>
  started: boolean
}

function initialState(config: TelemetryConfig = DISABLED): State {
  const registry = new MetricsRegistry({ constLabels: { release: config.release } })
  return {
    config,
    registry,
    instruments: instrumentsOf(registry),
    errors: null,
    logger: null,
    queue: null,
    stops: [],
    started: false,
  }
}

let state: State = initialState()

/** Lifecycle state for `/readyz`; A1's startup and shutdown mark it. */
export const readiness = createReadiness()

export type StartOptions = {
  config: TelemetryConfig
  logger: Pick<Logger, "error" | "warn" | "info">
  /** Replaces the OTLP exporter (tests: `memorySpanExporter`). Traces are recorded when this or `config.traces` is set. */
  spanExporter?: SpanExporter
  /** Replaces `fetch` for the OTLP and Sentry clients (tests). */
  fetch?: typeof fetch
  /** Starts the CPU, memory and event-loop sampler (default true). */
  processMetrics?: boolean
}

/** Starts telemetry once. Calling it again first shuts the previous instance down (tests). */
export async function startTelemetry(options: StartOptions): Promise<void> {
  if (state.started) await shutdown()
  const { config, logger } = options
  const next = initialState(config)
  next.logger = logger
  next.started = true
  const { instruments, registry } = next

  next.errors = createErrorReporting({
    logger,
    counters: {
      event: (destination) => instruments.errorEvents.inc({ destination }),
      exportFailed: () => instruments.exportFailures.inc({ pipeline: "errors" }),
    },
    sentry: config.sentryDsn
      ? { dsn: config.sentryDsn, release: config.release, environment: config.environment, fetch: options.fetch }
      : undefined,
  })

  if (config.metrics.enabled) {
    next.stops.push(
      addCallSink((call) => {
        const labels = { procedure: call.procedure, caller: call.caller, outcome: call.outcome, variant: call.variant }
        instruments.calls.inc(labels)
        instruments.duration.observe(labels, call.durationMs / 1000)
      })
    )
    registry
      .gauge("pn_build_info", "Always 1; labels name the running build.", ["runtime"])
      .set({ runtime: typeof Bun === "undefined" ? `node-${process.versions.node}` : `bun-${Bun.version}` }, 1)
    registry.gaugeCallback(
      "pn_ready",
      "1 while started, not draining and the latest readiness checks (refreshed by each probe) passed.",
      () => (readiness.phase === "started" && readiness.lastChecks.every((check) => check.ok) ? 1 : 0)
    )
    registry.gaugeCallback(
      "pn_readiness_check_ok",
      "Latest result of each readiness check, 1 when it passed.",
      () => readiness.lastChecks.map((check) => ({ labels: { check: check.name }, value: check.ok ? 1 : 0 })),
      ["check"]
    )
    registry.gaugeCallback("pn_draining", "1 once shutdown has begun.", () => (readiness.phase === "draining" ? 1 : 0))
    registry.gaugeCallback(
      "pn_job_oldest_age_seconds",
      "Age of the oldest item waiting in each worker queue, as the worker's latest run found it; 0 when none waits.",
      () => [...jobAges].map(([queue, value]) => ({ labels: { queue }, value })),
      ["queue"]
    )
    registry.gaugeCallback(
      "pn_delivery_unknown_outcomes",
      "Association mail sent or possibly sent without a recorded outcome, waiting for an operator, as the worker's latest run found it.",
      () => deliveryUnknownOutcomes
    )
    if (options.processMetrics !== false) next.stops.push(startProcessMetrics(registry))
    if (!config.metrics.token && !config.metrics.port)
      logger.warn(
        { event: "telemetry_config" },
        "[TELEMETRY] metrics are on but neither METRICS_TOKEN nor METRICS_PORT is set: /internal/metrics stays closed"
      )
  }

  const exporter =
    options.spanExporter ??
    (config.traces
      ? otlpHttpExporter({
          url: config.traces.url,
          headers: config.traces.headers,
          resource: { "service.name": "polinetwork-backend" },
          fetch: options.fetch,
        })
      : undefined)
  if (exporter) {
    const counters = {
      dropped: (reason: string, count: number) => instruments.dropped.inc({ pipeline: "traces", reason }, count),
      exportFailed: () => instruments.exportFailures.inc({ pipeline: "traces" }),
      attributeDropped: () => instruments.attributesDropped.inc(),
    }
    const queue = new SpanQueue(exporter, counters, { maxQueue: config.traces?.maxQueue ?? 2048 })
    const provider = new TelemetryTracerProvider(
      (span: SpanData) => queue.push(span),
      counters,
      config.traces?.sampleRatio ?? 1
    )
    next.queue = queue
    next.stops.push(registerTracing(provider))
    registry.gaugeCallback("pn_telemetry_queue_length", "Spans waiting for export.", () => queue.length)
  }

  state = next
  logger.info(
    {
      event: "telemetry_started",
      metrics: config.metrics.enabled,
      metricsPort: config.metrics.port ?? null,
      traces: Boolean(exporter),
      sentry: Boolean(config.sentryDsn),
      release: config.release,
    },
    "[TELEMETRY] started"
  )
}

/**
 * Flushes queued spans and error events within `timeoutMs`, unregisters the tracer and stops samplers. Safe to call
 * repeatedly and before `startTelemetry`. Never throws.
 */
export async function shutdown(timeoutMs = 3000): Promise<void> {
  const current = state
  if (!current.started) return
  state = initialState(DISABLED)
  try {
    await Promise.allSettled([current.queue?.shutdown(timeoutMs), current.errors?.flush(timeoutMs)])
    for (const stop of current.stops.reverse())
      await Promise.resolve()
        .then(stop)
        .catch(() => {})
  } catch {
    // Shutdown continues whatever telemetry does.
  }
}

/** The process's registry, for other modules' own metrics (job age, unknown sends, search fallbacks). */
export const telemetryRegistry = () => state.registry

export const telemetryConfig = () => state.config

const jobAges = new Map<string, number>()

/**
 * Records how long the oldest item of a worker queue had waited when the worker's run started (`null`: nothing
 * waited), for `pn_job_oldest_age_seconds{queue}`. Queue names are fixed code words, e.g. `people_mail`.
 */
export function recordJobAge(queue: string, ageMs: number | null) {
  const value = finiteNonNegative(ageMs ?? 0)
  if (value !== null) jobAges.set(safeLabel(queue), value / 1000)
}

let deliveryUnknownOutcomes: number | undefined

/**
 * Records how many association mails have an unknown delivery outcome that no operator has settled yet, for
 * `pn_delivery_unknown_outcomes` (alert `BackendDeliveryUnknownOutcomes`). The association mail job reads it from the
 * queue at every run, in every mode. No series until the first run.
 */
export function recordDeliveryUnknownOutcomes(count: number) {
  const value = finiteNonNegative(count)
  if (value !== null) deliveryUnknownOutcomes = value
}

/** Logs, counts and (with a DSN) sends one unexpected error. A no-op before `startTelemetry`. */
export function reportUnexpected(event: Omit<ErrorEvent, "release">) {
  state.errors?.report({ ...event, release: state.config.release })
}

/** One structured line for a call slower than `TELEMETRY_SLOW_CALL_MS`, carrying the request and trace ids. */
export function reportSlowCall(fields: {
  procedure: string
  type: string
  caller: string
  outcome: Outcome
  durationMs: number
  requestId?: string
  traceId?: string
}) {
  if (!state.logger || fields.durationMs < state.config.slowCallMs) return
  state.logger.warn(
    { event: "slow_call", ...fields, durationMs: Math.round(fields.durationMs) },
    "[TELEMETRY] slow call"
  )
}

export function recordAuditWriteFailure() {
  state.instruments.auditWriteFailures.inc()
}

/** One HTTP request, by route template (never the raw path: tRPC batch paths are caller-chosen). */
export function observeHttp(request: {
  route: string
  method: string
  status: number
  durationMs: number
  bytes?: number | null
}) {
  if (!state.config.metrics.enabled) return
  const route = safeLabel(request.route)
  const statusClass = `${Math.floor(request.status / 100)}xx`
  const durationMs = finiteNonNegative(request.durationMs)
  state.instruments.httpRequests.inc({ route, method: safeLabel(request.method), status_class: statusClass })
  if (durationMs !== null)
    state.instruments.httpDuration.observe({ route, status_class: statusClass }, durationMs / 1000)
  const bytes = finiteNonNegative(request.bytes)
  if (bytes !== null) state.instruments.httpBytes.observe({ route }, bytes)
}

function tokenMatches(header: string | null, token: string) {
  const presented = /^Bearer (.+)$/i.exec(header ?? "")?.[1]
  if (!presented) return false
  // Hash both so that the comparison is constant-time whatever the lengths.
  const digest = (value: string) => createHash("sha256").update(value).digest()
  return timingSafeEqual(digest(presented), digest(token))
}

/**
 * Serves the Prometheus exposition. 404 while metrics are off. On the main port (`requireToken`) it also needs
 * `Authorization: Bearer $METRICS_TOKEN`, and answers 404 when no token is configured; on the scrape-only port the
 * token is checked only if one is set.
 */
export function metricsHandler(request: Request, options: { requireToken?: boolean } = {}): Response {
  const { metrics } = state.config
  if (!metrics.enabled) return new Response(null, { status: 404 })
  if (metrics.token) {
    if (!tokenMatches(request.headers.get("authorization"), metrics.token))
      return new Response(null, { status: 401, headers: { "www-authenticate": "Bearer" } })
  } else if (options.requireToken !== false) return new Response(null, { status: 404 })
  return new Response(state.registry.render(), {
    headers: { "content-type": "text/plain; version=0.0.4; charset=utf-8", "cache-control": "no-store" },
  })
}

/**
 * A listener that serves only `GET /metrics` on `METRICS_PORT`, so a NetworkPolicy can admit the scraper to that port
 * alone. Bun only; returns its stop function, or null when no port is configured.
 */
export function startMetricsServer(): (() => void) | null {
  const { port } = state.config.metrics
  if (!port || !state.config.metrics.enabled || typeof Bun === "undefined") return null
  const server = Bun.serve({
    port,
    fetch: (request) =>
      request.method === "GET" && new URL(request.url).pathname === "/metrics"
        ? metricsHandler(request, { requireToken: false })
        : new Response(null, { status: 404 }),
  })
  const stop = () => {
    void server.stop(true)
  }
  state.stops.push(stop)
  return stop
}

/** Waits for queued spans to be exported (tests and drills). */
export async function flushTelemetry() {
  await Promise.allSettled([state.queue?.flush(), state.errors?.flush()])
}
