import { AsyncLocalStorage } from "node:async_hooks"
import {
  type Attributes,
  type AttributeValue,
  type Context,
  type ContextManager,
  context,
  type Exception,
  INVALID_SPAN_CONTEXT,
  isSpanContextValid,
  type Link,
  propagation,
  ROOT_CONTEXT,
  type Span,
  type SpanContext,
  SpanKind,
  type SpanOptions,
  type SpanStatus,
  SpanStatusCode,
  type TextMapGetter,
  type TextMapPropagator,
  type TextMapSetter,
  TraceFlags,
  type Tracer,
  type TracerProvider,
  trace,
} from "@opentelemetry/api"
import { safeName } from "./labels"

/**
 * The process's one trace pipeline: an OpenTelemetry API provider with an AsyncLocalStorage context, W3C
 * `traceparent` propagation (no `tracestate`, no baggage) and a bounded asynchronous exporter.
 *
 * Spans keep only allowlisted attributes ({@link SPAN_ATTRIBUTES}); any other key is dropped and counted, so a
 * library that records query text or parameters (drizzle's built-in tracer does, when enabled) cannot leak them.
 * Exceptions keep their class name, never their message or stack, and status messages are dropped.
 */

/** Attribute keys spans may carry. Values come from code, the router or the IdP's client registry. */
export const SPAN_ATTRIBUTES = new Set([
  "rpc.system",
  "rpc.method",
  "rpc.type",
  "http.request.method",
  "http.route",
  "http.response.status_code",
  "http.response.body.size",
  "error.type",
  "pn.caller",
  "pn.outcome",
  "pn.variant",
  "pn.request_id",
  "pn.batch_size",
  "pn.dependency",
  "pn.operation",
  "pn.rows",
  "pn.attempt",
])

const MAX_STRING = 128
const MAX_EVENTS = 16
const MAX_LINKS = 8

export type SpanData = {
  traceId: string
  spanId: string
  parentSpanId?: string
  name: string
  scope: string
  kind: SpanKind
  startTimeUnixNano: string
  endTimeUnixNano: string
  /** Monotonic duration. */
  durationMs: number
  attributes: Record<string, AttributeValue>
  events: Array<{ name: string; timeUnixNano: string; attributes: Record<string, AttributeValue> }>
  links: Array<{ traceId: string; spanId: string }>
  status: SpanStatusCode
}

export interface SpanExporter {
  export(spans: SpanData[]): Promise<void>
  shutdown?(): Promise<void>
}

export type PipelineCounters = {
  /** Spans lost before export, by reason (`queue_full`, `export_failed`, `shutdown`). */
  dropped: (reason: string, count: number) => void
  exportFailed: () => void
  attributeDropped: () => void
}

const noCounters: PipelineCounters = { dropped: () => {}, exportFailed: () => {}, attributeDropped: () => {} }

// Epoch nanoseconds from the monotonic clock: performance.timeOrigin is in ms (float), kept at µs precision.
const ORIGIN_NS = BigInt(Math.round(performance.timeOrigin * 1000)) * 1000n
const epochNanos = (perfNow: number) => (ORIGIN_NS + BigInt(Math.round(perfNow * 1e6))).toString()

function randomHex(bytes: number): string {
  const buffer = new Uint8Array(bytes)
  for (;;) {
    crypto.getRandomValues(buffer)
    if (buffer.some((b) => b !== 0)) break
  }
  return Array.from(buffer, (b) => b.toString(16).padStart(2, "0")).join("")
}

function cleanValue(value: unknown): AttributeValue | undefined {
  if (typeof value === "string") return value.length > MAX_STRING ? value.slice(0, MAX_STRING) : value
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined
  if (typeof value === "boolean") return value
  return undefined
}

/**
 * Bounded queue in front of the exporter. Pushing never blocks or throws: when full, the span is dropped and counted.
 * One export runs at a time; a failed batch is retried once and then dropped and counted.
 */
export class SpanQueue {
  private queue: SpanData[] = []
  private timer: ReturnType<typeof setInterval> | undefined
  private inFlight: Promise<void> | undefined
  private closed = false

  constructor(
    private readonly exporter: SpanExporter,
    private readonly counters: PipelineCounters = noCounters,
    readonly options: { maxQueue?: number; maxBatch?: number; intervalMs?: number; retryDelayMs?: number } = {}
  ) {
    this.timer = setInterval(() => void this.flush(), options.intervalMs ?? 2000)
    this.timer.unref?.()
  }

  get length() {
    return this.queue.length
  }

  push(span: SpanData) {
    if (this.closed) return this.counters.dropped("shutdown", 1)
    if (this.queue.length >= (this.options.maxQueue ?? 2048)) return this.counters.dropped("queue_full", 1)
    this.queue.push(span)
    if (this.queue.length >= (this.options.maxBatch ?? 256)) void this.flush()
  }

  /** Exports what is queued; resolves when the queue is empty or the export failed. Never rejects. */
  flush(): Promise<void> {
    if (this.inFlight) return this.inFlight
    if (!this.queue.length) return Promise.resolve()
    this.inFlight = (async () => {
      try {
        while (this.queue.length) {
          const batch = this.queue.splice(0, this.options.maxBatch ?? 256)
          if (!(await this.exportWithRetry(batch))) break
        }
      } finally {
        this.inFlight = undefined
      }
    })()
    return this.inFlight
  }

  private async exportWithRetry(batch: SpanData[]): Promise<boolean> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await this.exporter.export(batch)
        return true
      } catch {
        this.counters.exportFailed()
        if (attempt === 0 && !this.closed)
          await new Promise((resolve) => setTimeout(resolve, this.options.retryDelayMs ?? 500))
      }
    }
    this.counters.dropped("export_failed", batch.length)
    return false
  }

  /** Flushes within `timeoutMs`, then drops (and counts) whatever is left. */
  async shutdown(timeoutMs = 3000) {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    let timeout: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      this.flush().then(() => this.flush()),
      new Promise<void>((resolve) => {
        timeout = setTimeout(resolve, timeoutMs)
      }),
    ])
    clearTimeout(timeout)
    this.closed = true
    if (this.queue.length) this.counters.dropped("shutdown", this.queue.length)
    this.queue = []
    await this.exporter.shutdown?.().catch(() => {})
  }
}

class RecordingSpan implements Span {
  private readonly startPerf = performance.now()
  private readonly attributes: Record<string, AttributeValue> = {}
  private readonly events: SpanData["events"] = []
  private readonly links: SpanData["links"] = []
  private status: SpanStatusCode = SpanStatusCode.UNSET
  private ended = false

  constructor(
    private readonly provider: TelemetryTracerProvider,
    private name: string,
    private readonly scope: string,
    private readonly context: SpanContext,
    private readonly kind: SpanKind,
    private readonly parentSpanId: string | undefined,
    attributes: Attributes | undefined,
    links: Link[] | undefined
  ) {
    if (attributes) this.setAttributes(attributes)
    if (links) this.addLinks(links)
  }

  spanContext() {
    return this.context
  }

  setAttribute(key: string, value: AttributeValue) {
    if (this.ended) return this
    if (!SPAN_ATTRIBUTES.has(key)) {
      this.provider.counters.attributeDropped()
      return this
    }
    const clean = cleanValue(value)
    if (clean !== undefined) this.attributes[key] = clean
    return this
  }

  setAttributes(attributes: Attributes) {
    for (const [key, value] of Object.entries(attributes)) if (value !== undefined) this.setAttribute(key, value)
    return this
  }

  addEvent(name: string, attributesOrTime?: Attributes | unknown) {
    if (this.ended || this.events.length >= MAX_EVENTS) return this
    const attributes: Record<string, AttributeValue> = {}
    if (attributesOrTime && typeof attributesOrTime === "object" && !(attributesOrTime instanceof Date))
      for (const [key, value] of Object.entries(attributesOrTime as Attributes)) {
        if (!SPAN_ATTRIBUTES.has(key)) {
          this.provider.counters.attributeDropped()
          continue
        }
        const clean = cleanValue(value)
        if (clean !== undefined) attributes[key] = clean
      }
    this.events.push({ name: name.slice(0, MAX_STRING), timeUnixNano: epochNanos(performance.now()), attributes })
    return this
  }

  addLink(link: Link) {
    if (!this.ended && this.links.length < MAX_LINKS && isSpanContextValid(link.context))
      this.links.push({ traceId: link.context.traceId, spanId: link.context.spanId })
    return this
  }

  addLinks(links: Link[]) {
    for (const link of links) this.addLink(link)
    return this
  }

  /** The status code only: messages can quote inputs. */
  setStatus(status: SpanStatus) {
    if (!this.ended) this.status = status.code
    return this
  }

  updateName(name: string) {
    if (!this.ended) this.name = name
    return this
  }

  /** Keeps the exception's class name as `error.type` and an `exception` event; never the message or the stack. */
  recordException(exception: Exception) {
    const type =
      typeof exception === "string"
        ? "Error"
        : (safeName((exception as { name?: unknown }).name) ?? safeName(exception?.constructor?.name) ?? "Error")
    this.attributes["error.type"] = type
    return this.addEvent("exception")
  }

  end() {
    if (this.ended) return
    this.ended = true
    const endPerf = performance.now()
    this.provider.finished({
      traceId: this.context.traceId,
      spanId: this.context.spanId,
      parentSpanId: this.parentSpanId,
      name: this.name.slice(0, MAX_STRING),
      scope: this.scope,
      kind: this.kind,
      startTimeUnixNano: epochNanos(this.startPerf),
      endTimeUnixNano: epochNanos(endPerf),
      durationMs: endPerf - this.startPerf,
      attributes: this.attributes,
      events: this.events,
      links: this.links,
      status: this.status,
    })
  }

  isRecording() {
    return !this.ended
  }
}

class TelemetryTracer implements Tracer {
  constructor(
    private readonly provider: TelemetryTracerProvider,
    private readonly scope: string
  ) {}

  startSpan(name: string, options: SpanOptions = {}, ctx: Context = context.active()): Span {
    const parent = options.root ? undefined : trace.getSpanContext(ctx)
    const validParent = parent && isSpanContextValid(parent) ? parent : undefined
    const traceId = validParent?.traceId ?? randomHex(16)
    const spanId = randomHex(8)
    const sampled = validParent
      ? (validParent.traceFlags & TraceFlags.SAMPLED) === TraceFlags.SAMPLED
      : this.provider.sampleRatio >= 1 || Math.random() < this.provider.sampleRatio
    const spanContext: SpanContext = { traceId, spanId, traceFlags: sampled ? TraceFlags.SAMPLED : TraceFlags.NONE }
    if (!sampled) return trace.wrapSpanContext(spanContext)
    return new RecordingSpan(
      this.provider,
      name,
      this.scope,
      spanContext,
      options.kind ?? SpanKind.INTERNAL,
      validParent?.spanId,
      options.attributes,
      options.links
    )
  }

  startActiveSpan<F extends (span: Span) => unknown>(name: string, fn: F): ReturnType<F>
  startActiveSpan<F extends (span: Span) => unknown>(name: string, options: SpanOptions, fn: F): ReturnType<F>
  startActiveSpan<F extends (span: Span) => unknown>(
    name: string,
    options: SpanOptions,
    ctx: Context,
    fn: F
  ): ReturnType<F>
  startActiveSpan<F extends (span: Span) => unknown>(
    name: string,
    a?: SpanOptions | F,
    b?: Context | F,
    c?: F
  ): ReturnType<F> {
    const fn = (c ?? (typeof b === "function" ? b : a)) as F
    const options = (typeof a === "object" ? a : {}) as SpanOptions
    const parent = (typeof b === "object" ? b : context.active()) as Context
    const span = this.startSpan(name, options, parent)
    return context.with(trace.setSpan(parent, span), () => fn(span)) as ReturnType<F>
  }
}

export class TelemetryTracerProvider implements TracerProvider {
  private readonly tracers = new Map<string, TelemetryTracer>()

  constructor(
    private readonly sink: (span: SpanData) => void,
    readonly counters: PipelineCounters = noCounters,
    readonly sampleRatio = 1
  ) {}

  getTracer(name: string): Tracer {
    const scope = name.slice(0, MAX_STRING)
    let tracer = this.tracers.get(scope)
    if (!tracer) {
      tracer = new TelemetryTracer(this, scope)
      this.tracers.set(scope, tracer)
    }
    return tracer
  }

  finished(span: SpanData) {
    try {
      this.sink(span)
    } catch {
      this.counters.dropped("sink_error", 1)
    }
  }
}

/** Context through `await`s, timers and callbacks, one store per request. */
export class AsyncLocalStorageContextManager implements ContextManager {
  private readonly storage = new AsyncLocalStorage<Context>()

  active(): Context {
    return this.storage.getStore() ?? ROOT_CONTEXT
  }

  with<A extends unknown[], F extends (...args: A) => ReturnType<F>>(
    ctx: Context,
    fn: F,
    thisArg?: ThisParameterType<F>,
    ...args: A
  ): ReturnType<F> {
    return this.storage.run(ctx, () => fn.apply(thisArg, args))
  }

  bind<T>(ctx: Context, target: T): T {
    if (typeof target !== "function") return target
    const manager = this
    return function (this: unknown, ...args: unknown[]) {
      return manager.with(ctx, () => (target as (...a: unknown[]) => unknown).apply(this, args))
    } as T
  }

  enable() {
    return this
  }

  disable() {
    this.storage.disable()
    return this
  }
}

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/

/** W3C `traceparent` only: `tracestate` and baggage can carry arbitrary vendor or user data and are not propagated. */
export class TraceparentPropagator implements TextMapPropagator {
  inject(ctx: Context, carrier: unknown, setter: TextMapSetter) {
    const span = trace.getSpanContext(ctx)
    if (!span || !isSpanContextValid(span)) return
    const flags = (span.traceFlags & TraceFlags.SAMPLED).toString(16).padStart(2, "0")
    setter.set(carrier, "traceparent", `00-${span.traceId}-${span.spanId}-${flags}`)
  }

  extract(ctx: Context, carrier: unknown, getter: TextMapGetter): Context {
    const raw = getter.get(carrier, "traceparent")
    const header = (Array.isArray(raw) ? raw[0] : raw)?.trim().toLowerCase()
    const match = header ? TRACEPARENT.exec(header) : null
    if (!match) return ctx
    const [, traceId, spanId, flags] = match as unknown as [string, string, string, string]
    const spanContext: SpanContext = { traceId, spanId, traceFlags: Number.parseInt(flags, 16) & 1, isRemote: true }
    return isSpanContextValid(spanContext) ? trace.setSpanContext(ctx, spanContext) : ctx
  }

  fields() {
    return ["traceparent"]
  }
}

function otlpValue(value: AttributeValue): Record<string, unknown> {
  if (typeof value === "string") return { stringValue: value }
  if (typeof value === "boolean") return { boolValue: value }
  if (typeof value === "number") return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value }
  return { stringValue: "" }
}

const otlpAttributes = (attributes: Record<string, AttributeValue>) =>
  Object.entries(attributes).map(([key, value]) => ({ key, value: otlpValue(value) }))

/** OTLP/HTTP JSON (`/v1/traces`) body for a batch. */
export function serializeOtlp(spans: SpanData[], resource: Record<string, string>): string {
  const byScope = new Map<string, SpanData[]>()
  for (const span of spans) byScope.set(span.scope, [...(byScope.get(span.scope) ?? []), span])
  return JSON.stringify({
    resourceSpans: [
      {
        resource: { attributes: otlpAttributes(resource) },
        scopeSpans: [...byScope].map(([scope, list]) => ({
          scope: { name: scope },
          spans: list.map((span) => ({
            traceId: span.traceId,
            spanId: span.spanId,
            ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
            name: span.name,
            kind: span.kind + 1,
            startTimeUnixNano: span.startTimeUnixNano,
            endTimeUnixNano: span.endTimeUnixNano,
            attributes: otlpAttributes(span.attributes),
            events: span.events.map((event) => ({
              timeUnixNano: event.timeUnixNano,
              name: event.name,
              attributes: otlpAttributes(event.attributes),
            })),
            links: span.links,
            status: { code: span.status },
          })),
        })),
      },
    ],
  })
}

/** Posts batches to an OTLP/HTTP collector as JSON. Throws on a non-2xx answer or after `timeoutMs`. */
export function otlpHttpExporter(options: {
  url: string
  resource: Record<string, string>
  headers?: Record<string, string>
  timeoutMs?: number
  fetch?: typeof fetch
}): SpanExporter {
  const send = options.fetch ?? fetch
  return {
    async export(spans) {
      const response = await send(options.url, {
        method: "POST",
        headers: { "content-type": "application/json", ...options.headers },
        body: serializeOtlp(spans, options.resource),
        signal: AbortSignal.timeout(options.timeoutMs ?? 5000),
      })
      await response.body?.cancel().catch(() => {})
      if (!response.ok) throw new Error(`OTLP export failed with ${response.status}`)
    },
  }
}

/** Keeps exported spans and the bytes an OTLP exporter would have sent, for tests. */
export function memorySpanExporter(resource: Record<string, string> = {}) {
  const spans: SpanData[] = []
  const bodies: string[] = []
  const exporter: SpanExporter = {
    async export(batch) {
      spans.push(...batch)
      bodies.push(serializeOtlp(batch, resource))
    },
  }
  return { exporter, spans, bodies }
}

/** The tracer the backend's own code uses; a no-op until a provider is registered. */
export const tracer = () => trace.getTracer("polinetwork-backend")

/**
 * Runs `fn` in a child span of the active one. The span ends when `fn` settles; a throw records the error's class and
 * an error status and is rethrown unchanged.
 */
export async function withSpan<T>(
  name: string,
  attributes: Attributes,
  fn: (span: Span) => Promise<T> | T
): Promise<T> {
  if (!registered) return fn(trace.wrapSpanContext(INVALID_SPAN_CONTEXT))
  return tracer().startActiveSpan(name, { attributes }, async (span) => {
    try {
      return await fn(span)
    } catch (error) {
      span.recordException(error as Exception)
      span.setStatus({ code: SpanStatusCode.ERROR })
      throw error
    } finally {
      span.end()
    }
  })
}

let registered = false

/** Whether a trace pipeline is registered; without one the backend's own instrumentation skips span work. */
export const tracingActive = () => registered

/** Registers the provider, context manager and propagator globally; returns an undo for tests and shutdown. */
export function registerTracing(provider: TracerProvider) {
  const manager = new AsyncLocalStorageContextManager()
  context.setGlobalContextManager(manager)
  propagation.setGlobalPropagator(new TraceparentPropagator())
  trace.setGlobalTracerProvider(provider)
  registered = true
  return () => {
    registered = false
    trace.disable()
    propagation.disable()
    context.disable()
  }
}

/** The active trace id for log correlation, if a span is recording. */
export function activeTraceId(): string | undefined {
  const span = trace.getActiveSpan()
  const ctx = span?.spanContext()
  return ctx && isSpanContextValid(ctx) ? ctx.traceId : undefined
}
