import { createServer, type IncomingMessage, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { context, ROOT_CONTEXT, trace } from "@opentelemetry/api"
import { TRPCError } from "@trpc/server"
import { afterEach, describe, expect, it, vi } from "vitest"
import { loadTelemetryConfig } from "@/telemetry/config"
import { createErrorReporting, describeError, parseDsn, parseFrames, sentryEnvelope } from "@/telemetry/errors"
import { metricsHandler, shutdown, startTelemetry } from "@/telemetry/index"
import { MetricsRegistry } from "@/telemetry/metrics"
import { classifyOutcome } from "@/telemetry/outcome"
import { createReadiness, readinessResponse } from "@/telemetry/readiness"
import {
  memorySpanExporter,
  otlpHttpExporter,
  registerTracing,
  type SpanData,
  SpanQueue,
  TelemetryTracerProvider,
  TraceparentPropagator,
} from "@/telemetry/tracing"

const silent = { info: () => {}, warn: () => {}, error: () => {} }

/** A local HTTP server that keeps every request body; `status` decides the answer. */
async function collector(status = () => 200) {
  const bodies: Array<{ url: string; headers: IncomingMessage["headers"]; body: string }> = []
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk: Buffer) => chunks.push(chunk))
    req.on("end", () => {
      bodies.push({ url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks).toString("utf8") })
      res.statusCode = status()
      res.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as AddressInfo
  return { bodies, url: `http://127.0.0.1:${port}`, close: () => new Promise((resolve) => server.close(resolve)) }
}

const span = (name = "s"): SpanData => ({
  traceId: "a".repeat(32),
  spanId: "b".repeat(16),
  name,
  scope: "test",
  kind: 0,
  startTimeUnixNano: "1",
  endTimeUnixNano: "2",
  durationMs: 1,
  attributes: {},
  events: [],
  links: [],
  status: 0,
})

afterEach(async () => {
  await shutdown()
})

describe("MetricsRegistry", () => {
  it("renders counters, gauges and cumulative histograms with constant labels", () => {
    const registry = new MetricsRegistry({ constLabels: { release: "r1" } })
    registry.counter("c_total", "A counter.", ["a"]).inc({ a: 'x"y\\z\n' }, 2)
    registry.gauge("g", "A gauge.").set(undefined, 3.5)
    const h = registry.histogram("h_seconds", "A histogram.", [], [0.1, 1])
    h.observe(undefined, 0.05)
    h.observe(undefined, 0.5)
    h.observe(undefined, 5)
    registry.gaugeCallback("cb", "Read at render.", () => 7)
    registry.gaugeCallback("broken", "Throws.", () => {
      throw new Error("nope")
    })
    const text = registry.render()
    expect(text).toContain('c_total{a="x\\"y\\\\z\\n",release="r1"} 2')
    expect(text).toContain('g{release="r1"} 3.5')
    expect(text).toContain('h_seconds_bucket{release="r1",le="0.1"} 1')
    expect(text).toContain('h_seconds_bucket{release="r1",le="1"} 2')
    expect(text).toContain('h_seconds_bucket{release="r1",le="+Inf"} 3')
    expect(text).toContain('h_seconds_sum{release="r1"} 5.55')
    expect(text).toContain('cb{release="r1"} 7')
    expect(text).not.toContain("broken")
    expect(text).toContain("# TYPE h_seconds histogram")
  })

  it("rejects invalid names, reserved labels and negative or non-finite observations", () => {
    const registry = new MetricsRegistry({ constLabels: { release: "r" } })
    expect(() => registry.counter("bad name", "x")).toThrow()
    expect(() => registry.counter("x_total", "x", ["le"])).toThrow()
    expect(() => registry.counter("y_total", "x", ["release"])).toThrow()
    const c = registry.counter("z_total", "x")
    c.inc(undefined, -1)
    c.inc(undefined, Number.NaN)
    expect(c.get()).toBe(0)
  })
})

describe("classifyOutcome", () => {
  const thrown = (code: TRPCError["code"], cause?: Error) => ({
    ok: false as const,
    error: new TRPCError({ code, cause }),
  })
  const returned = (data: unknown) => ({ ok: true as const, data })

  it.each([
    [returned({ value: 1 }), "ok"],
    [returned({ error: null, users: [] }), "ok"],
    [returned(false), "rejected"],
    [returned({ success: false }), "rejected"],
    [returned({ error: "DUPLICATE_SLUG" }), "rejected"],
    [returned({ error: "NOT_FOUND" }), "not_found"],
    [returned({ error: "PROJECT_NOT_FOUND" }), "not_found"],
    [returned({ error: "INTERNAL_SERVER_ERROR" }), "error"],
    [returned({ error: "DECRYPT_ERROR" }), "error"],
    [thrown("UNAUTHORIZED"), "denied"],
    [thrown("FORBIDDEN"), "denied"],
    [thrown("BAD_REQUEST"), "invalid"],
    [thrown("NOT_FOUND"), "not_found"],
    [thrown("CONFLICT"), "rejected"],
    [thrown("TOO_MANY_REQUESTS"), "rejected"],
    [thrown("TIMEOUT"), "timeout"],
    [thrown("SERVICE_UNAVAILABLE"), "unavailable"],
    [thrown("CLIENT_CLOSED_REQUEST"), "cancelled"],
    [thrown("INTERNAL_SERVER_ERROR"), "error"],
    [thrown("INTERNAL_SERVER_ERROR", Object.assign(new Error("x"), { name: "TimeoutError" })), "timeout"],
    [thrown("INTERNAL_SERVER_ERROR", Object.assign(new Error("x"), { code: "57014" })), "timeout"],
  ] as const)("%j → %s", (result, outcome) => {
    expect(classifyOutcome(result as never)).toBe(outcome)
  })

  it("reads an aborted call as cancelled, except denials", () => {
    expect(classifyOutcome(thrown("INTERNAL_SERVER_ERROR"), { aborted: true })).toBe("cancelled")
    expect(classifyOutcome(thrown("FORBIDDEN"), { aborted: true })).toBe("denied")
    expect(classifyOutcome(returned(1), { aborted: true })).toBe("ok")
  })

  it("lets the procedure's rule decide, falling back on undefined, unknown values or a throw", () => {
    expect(classifyOutcome(returned({ error: "X" }), { rule: () => "unavailable" })).toBe("unavailable")
    expect(classifyOutcome(returned({ error: "X" }), { rule: () => undefined })).toBe("rejected")
    expect(classifyOutcome(returned({ error: "X" }), { rule: () => "bogus" as never })).toBe("rejected")
    expect(
      classifyOutcome(returned({ error: "X" }), {
        rule: () => {
          throw new Error("bad rule")
        },
      })
    ).toBe("rejected")
  })
})

describe("loadTelemetryConfig", () => {
  it("records metrics, and serves or exports nothing, without configuration", () => {
    const { config, error } = loadTelemetryConfig({})
    expect(error).toBeUndefined()
    expect(config.metrics).toEqual({ enabled: true, port: undefined, token: undefined })
    expect(config.traces).toBeNull()
    expect(config.sentryDsn).toBeUndefined()
  })

  it("builds the OTLP endpoint and headers", () => {
    const { config } = loadTelemetryConfig({
      METRICS_PORT: "9464",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318/",
      OTEL_EXPORTER_OTLP_HEADERS: "x-scope=backend,bad%E0=1,authorization=Bearer%20abc",
      BUILD_COMMIT: "v0.19.0",
    })
    expect(config.metrics).toEqual({ enabled: true, port: 9464, token: undefined })
    expect(config.traces).toEqual({
      url: "http://collector:4318/v1/traces",
      headers: { "x-scope": "backend", authorization: "Bearer abc" },
      sampleRatio: 1,
      maxQueue: 2048,
    })
    expect(config.release).toBe("v0.19.0")
  })

  it("prefers the traces endpoint to the base one", () => {
    const { config } = loadTelemetryConfig({
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318",
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://traces:4318/custom/v1/traces",
    })
    expect(config.traces?.url).toBe("http://traces:4318/custom/v1/traces")
  })

  it("turns telemetry off with an error instead of throwing on bad values", () => {
    for (const source of [
      { METRICS_TOKEN: "short" },
      { METRICS_PORT: "70000" },
      { OTEL_EXPORTER_OTLP_ENDPOINT: "not a url" },
      { BUILD_COMMIT: "has spaces" },
      { SENTRY_DSN: "not a url" },
    ]) {
      const { config, error } = loadTelemetryConfig(source)
      expect(error).toBeTruthy()
      expect(config.metrics.enabled).toBe(false)
      expect(config.traces).toBeNull()
    }
  })
})

describe("metricsHandler", () => {
  const TOKEN = "t".repeat(40)
  const get = (authorization?: string) =>
    metricsHandler(new Request("http://x/internal/metrics", { headers: authorization ? { authorization } : {} }))

  it("is closed before telemetry starts", async () => {
    expect(get(`Bearer ${TOKEN}`).status).toBe(404)
  })

  it("needs the bearer token on the main port", async () => {
    await startTelemetry({
      config: { ...loadTelemetryConfig({}).config, metrics: { enabled: true, token: TOKEN } },
      logger: silent,
      processMetrics: false,
    })
    expect(get().status).toBe(401)
    expect(get(`Bearer ${"t".repeat(39)}`).status).toBe(401)
    expect(get(`Basic ${TOKEN}`).status).toBe(401)
    const ok = get(`Bearer ${TOKEN}`)
    expect(ok.status).toBe(200)
    expect(ok.headers.get("content-type")).toContain("text/plain; version=0.0.4")
    expect(await ok.text()).toContain("pn_ready")
  })

  it("stays closed on the main port without a token, and opens on the scrape-only port", async () => {
    await startTelemetry({
      config: { ...loadTelemetryConfig({}).config, metrics: { enabled: true, port: 9464 } },
      logger: silent,
      processMetrics: false,
    })
    expect(get().status).toBe(404)
    const scrapeOnly = metricsHandler(new Request("http://x/metrics"), { requireToken: false })
    expect(scrapeOnly.status).toBe(200)
  })
})

describe("readiness", () => {
  it("is not ready while starting or draining, and checks dependencies once started", async () => {
    let dbUp = true
    const readiness = createReadiness({ cacheMs: 0 })
    readiness.register("db", async () => {
      if (!dbUp) throw new Error("connection refused 10.0.0.5")
    })
    expect((await readinessResponse(readiness)).status).toBe(503)
    readiness.markStarted()
    const ready = await readinessResponse(readiness)
    expect(ready.status).toBe(200)
    expect(await ready.json()).toEqual({ status: "ready", checks: [{ name: "db", ok: true }] })
    dbUp = false
    const down = await readinessResponse(readiness)
    expect(down.status).toBe(503)
    const body = await down.text()
    expect(body).toContain('"error":"failed"')
    expect(body).not.toContain("10.0.0.5")
    expect(readiness.lastChecks).toMatchObject([{ name: "db", ok: false, error: "failed" }])
    readiness.markDraining()
    dbUp = true
    expect(await (await readinessResponse(readiness)).json()).toEqual({ status: "draining", checks: [] })
    readiness.markStarted()
    expect(readiness.phase).toBe("draining")
  })

  it("follows the process lifecycle instead of its marks while one is bound", async () => {
    const readiness = createReadiness({ cacheMs: 0 })
    readiness.register("db", () => true)
    let phase: "starting" | "started" | "draining" = "starting"
    const unfollow = readiness.follow(() => phase)
    readiness.markStarted()
    expect((await readiness.state()).status).toBe("starting")
    phase = "started"
    expect(await (await readinessResponse(readiness)).json()).toEqual({
      status: "ready",
      checks: [{ name: "db", ok: true }],
    })
    phase = "draining"
    expect(readiness.phase).toBe("draining")
    expect((await readinessResponse(readiness)).status).toBe(503)
    unfollow()
    expect(readiness.phase).toBe("started")
  })

  it("times out a hung check and caches results between probes", async () => {
    let runs = 0
    const readiness = createReadiness({ cacheMs: 60_000 })
    readiness.register(
      "db",
      () => {
        runs++
        return new Promise(() => {})
      },
      20
    )
    readiness.markStarted()
    const [a, b] = await Promise.all([readiness.state(), readiness.state()])
    expect(a.checks[0]).toMatchObject({ ok: false, error: "timeout" })
    expect(b.status).toBe("unavailable")
    await readiness.state()
    expect(runs).toBe(1)
  })
})

describe("SpanQueue", () => {
  it("drops and counts spans past its bound, without blocking", async () => {
    const dropped: Record<string, number> = {}
    let release: () => void = () => {}
    const exporter = {
      export: () =>
        new Promise<void>((resolve) => {
          release = resolve
        }),
    }
    const queue = new SpanQueue(
      exporter,
      {
        dropped: (reason, n) => {
          dropped[reason] = (dropped[reason] ?? 0) + n
        },
        exportFailed: () => {},
        attributeDropped: () => {},
      },
      { maxQueue: 5, maxBatch: 100, intervalMs: 60_000 }
    )
    for (let i = 0; i < 8; i++) queue.push(span())
    expect(queue.length).toBe(5)
    expect(dropped.queue_full).toBe(3)
    const flushing = queue.flush()
    release()
    await flushing
    expect(queue.length).toBe(0)
    await queue.shutdown(50)
  })

  it("retries a failed export once, then drops and counts the batch", async () => {
    const counts = { failed: 0, dropped: 0 }
    let calls = 0
    const queue = new SpanQueue(
      {
        export: async () => {
          calls++
          throw new Error("collector down")
        },
      },
      {
        dropped: (_r, n) => {
          counts.dropped += n
        },
        exportFailed: () => {
          counts.failed++
        },
        attributeDropped: () => {},
      },
      { intervalMs: 60_000, retryDelayMs: 1 }
    )
    queue.push(span())
    queue.push(span())
    await queue.flush()
    expect(calls).toBe(2)
    expect(counts).toEqual({ failed: 2, dropped: 2 })
    await queue.shutdown(10)
  })

  it("bounds shutdown when the exporter hangs", async () => {
    const counts = { dropped: 0 }
    const queue = new SpanQueue(
      { export: () => new Promise<void>(() => {}) },
      {
        dropped: (_r, n) => {
          counts.dropped += n
        },
        exportFailed: () => {},
        attributeDropped: () => {},
      },
      { intervalMs: 60_000 }
    )
    queue.push(span())
    const start = performance.now()
    await queue.shutdown(30)
    expect(performance.now() - start).toBeLessThan(1000)
    queue.push(span())
    expect(counts.dropped).toBe(1)
  })
})

describe("the tracer", () => {
  it("keeps only allowlisted attributes and an exception's class", async () => {
    const memory = memorySpanExporter()
    const spans: SpanData[] = []
    let attributeDrops = 0
    const provider = new TelemetryTracerProvider((s) => spans.push(s), {
      dropped: () => {},
      exportFailed: () => {},
      attributeDropped: () => attributeDrops++,
    })
    const undo = registerTracing(provider)
    try {
      const tracer = trace.getTracer("drizzle-orm")
      tracer.startActiveSpan("drizzle.execute", (s) => {
        s.setAttributes({
          "drizzle.query.text": "select * from users where email = $1",
          "drizzle.query.params": '["a@b.c"]',
        })
        s.setAttribute("pn.rows", 3)
        s.recordException(new RangeError("value seed@example.invalid out of range"))
        s.setStatus({ code: 2, message: "seed@example.invalid" })
        s.end()
      })
      expect(spans).toHaveLength(1)
      expect(spans[0]?.attributes).toEqual({ "pn.rows": 3, "error.type": "RangeError" })
      expect(spans[0]?.scope).toBe("drizzle-orm")
      expect(attributeDrops).toBe(2)
      await memory.exporter.export(spans)
      expect(memory.bodies[0]).not.toContain("seed@example.invalid")
      expect(memory.bodies[0]).not.toContain("select")
    } finally {
      undo()
    }
  })

  it("injects and extracts traceparent only", () => {
    const propagator = new TraceparentPropagator()
    const carrier: Record<string, string> = {}
    const ctx = trace.setSpanContext(ROOT_CONTEXT, { traceId: "1".repeat(32), spanId: "2".repeat(16), traceFlags: 1 })
    propagator.inject(ctx, carrier, {
      set: (c, k, v) => {
        ;(c as Record<string, string>)[k] = v
      },
    })
    expect(carrier).toEqual({ traceparent: `00-${"1".repeat(32)}-${"2".repeat(16)}-01` })
    const getter = {
      get: (c: Record<string, string>, k: string) => c[k],
      keys: (c: Record<string, string>) => Object.keys(c),
    }
    const extracted = propagator.extract(ROOT_CONTEXT, carrier, getter)
    expect(trace.getSpanContext(extracted)).toMatchObject({ traceId: "1".repeat(32), isRemote: true })
    const zero = propagator.extract(ROOT_CONTEXT, { traceparent: `00-${"0".repeat(32)}-${"2".repeat(16)}-01` }, getter)
    expect(trace.getSpanContext(zero)).toBeUndefined()
    expect(propagator.fields()).toEqual(["traceparent"])
    expect(context.active()).toBe(ROOT_CONTEXT)
  })

  it("exports OTLP JSON to a collector", async () => {
    const server = await collector()
    try {
      const exporter = otlpHttpExporter({
        url: `${server.url}/v1/traces`,
        resource: { "service.name": "polinetwork-backend" },
        headers: { "x-scope": "backend" },
      })
      await exporter.export([{ ...span("GET /api/trpc/{procedures}"), kind: 1, attributes: { "pn.caller": "web" } }])
      expect(server.bodies).toHaveLength(1)
      expect(server.bodies[0]?.url).toBe("/v1/traces")
      expect(server.bodies[0]?.headers["x-scope"]).toBe("backend")
      const body = JSON.parse(server.bodies[0]?.body ?? "{}")
      const exported = body.resourceSpans[0].scopeSpans[0].spans[0]
      expect(exported).toMatchObject({ name: "GET /api/trpc/{procedures}", kind: 2, traceId: "a".repeat(32) })
      expect(exported.attributes).toEqual([{ key: "pn.caller", value: { stringValue: "web" } }])
    } finally {
      await server.close()
    }
  })

  it("rejects on a collector error so the queue counts it", async () => {
    const server = await collector(() => 503)
    try {
      const exporter = otlpHttpExporter({ url: `${server.url}/v1/traces`, resource: {} })
      await expect(exporter.export([span()])).rejects.toThrow("503")
    } finally {
      await server.close()
    }
  })
})

describe("error events", () => {
  it("describes the root cause by class and code, with frames and no message", () => {
    const root = Object.assign(new Error("duplicate key value (email)=(seed@example.invalid)"), { code: "23505" })
    const wrapped = new TRPCError({ code: "INTERNAL_SERVER_ERROR", cause: root })
    const described = describeError(wrapped)
    expect(described.errorClass).toBe("Error")
    expect(described.code).toBe("23505")
    expect(described.frames.length).toBeGreaterThan(0)
    expect(JSON.stringify(described)).not.toContain("seed@example.invalid")
    expect(describeError(new TRPCError({ code: "TIMEOUT" }))).toMatchObject({
      errorClass: "TRPCError",
      code: "TIMEOUT",
    })
    expect(describeError("thrown string")).toMatchObject({ errorClass: "NonError", frames: [] })
  })

  it("parses V8 and JavaScriptCore frames and skips the message line", () => {
    const frames = parseFrames(
      [
        "Error: at secret (file.ts:1:1)",
        "    at handler (/app/server.js:10:5)",
        "    at /app/server.js:20:7",
        "fn@/app/server.js:30:9",
        "    at weird (has spaces?q=1:1:1)",
      ].join("\n")
    )
    expect(frames).toEqual([
      { filename: "/app/server.js", function: "handler", lineno: 10, colno: 5 },
      { filename: "/app/server.js", function: "?", lineno: 20, colno: 7 },
      { filename: "/app/server.js", function: "fn", lineno: 30, colno: 9 },
    ])
  })

  it("parses a DSN into the envelope endpoint", () => {
    expect(parseDsn("https://abc123@o1.ingest.sentry.io/42")).toEqual({
      url: "https://o1.ingest.sentry.io/api/42/envelope/",
      auth: "Sentry sentry_version=7, sentry_key=abc123, sentry_client=polinetwork-backend/1",
    })
    expect(parseDsn("http://k@host:9000/prefix/7").url).toBe("http://host:9000/prefix/api/7/envelope/")
    expect(() => parseDsn("https://host/42")).toThrow()
  })

  it("builds an envelope grouped by class, procedure and release", () => {
    const envelope = sentryEnvelope(
      {
        errorClass: "TypeError",
        code: null,
        frames: [{ filename: "/app/server.js", function: "a", lineno: 1, colno: 2 }],
        procedure: "tg.users.get",
        outcome: "error",
        caller: "telegram-bot",
        release: "v1",
      },
      { release: "v1", environment: "test" }
    )
    const [header, item, payload] = envelope.split("\n").map((line) => JSON.parse(line))
    expect(header.event_id).toMatch(/^[0-9a-f]{32}$/)
    expect(item).toEqual({ type: "event" })
    expect(payload.fingerprint).toEqual(["TypeError", "tg.users.get", "v1"])
    expect(payload.exception.values[0]).toMatchObject({ type: "TypeError", value: "error" })
    expect(payload).not.toHaveProperty("request")
    expect(payload).not.toHaveProperty("user")
    expect(payload).not.toHaveProperty("breadcrumbs")
  })

  it("stays inert without a DSN: logs and counts only", async () => {
    const counted: string[] = []
    const logged: unknown[] = []
    let fetched = 0
    const reporting = createErrorReporting({
      logger: { error: (fields: unknown) => logged.push(fields) } as never,
      counters: { event: (d) => counted.push(d), exportFailed: () => {} },
    })
    vi.stubGlobal("fetch", () => {
      fetched++
      return Promise.reject(new Error("no network"))
    })
    try {
      reporting.report({
        errorClass: "E",
        code: null,
        frames: [],
        procedure: "p",
        outcome: "error",
        caller: "c",
        release: "r",
      })
      await reporting.flush(10)
    } finally {
      vi.unstubAllGlobals()
    }
    expect(counted).toEqual(["log"])
    expect(logged).toHaveLength(1)
    expect(fetched).toBe(0)
  })

  it("sends to Sentry with a DSN, deduplicates a fingerprint and survives an unreachable Sentry", async () => {
    const server = await collector()
    const counted: string[] = []
    let failures = 0
    try {
      const reporting = createErrorReporting({
        logger: silent as never,
        counters: { event: (d) => counted.push(d), exportFailed: () => failures++ },
        sentry: { dsn: `http://publickey@${server.url.slice(7)}/9`, release: "r", environment: "test" },
        maxPerWindow: 2,
      })
      const event = {
        errorClass: "E",
        code: null,
        frames: [],
        procedure: "p",
        outcome: "error" as const,
        caller: "c",
        release: "r",
      }
      for (let i = 0; i < 4; i++) reporting.report(event)
      await reporting.flush(2000)
      expect(server.bodies).toHaveLength(2)
      expect(server.bodies[0]?.url).toBe("/api/9/envelope/")
      expect(server.bodies[0]?.headers["x-sentry-auth"]).toContain("sentry_key=publickey")
      expect(counted.filter((d) => d === "sentry")).toHaveLength(2)
      expect(counted.filter((d) => d === "suppressed")).toHaveLength(2)

      const down = createErrorReporting({
        logger: silent as never,
        counters: { event: (d) => counted.push(d), exportFailed: () => failures++ },
        sentry: { dsn: "http://k@127.0.0.1:1/9", release: "r", environment: "test", timeoutMs: 500 },
      })
      down.report(event)
      await down.flush(2000)
      expect(failures).toBe(1)
    } finally {
      await server.close()
    }
  })
})
