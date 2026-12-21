import { trpcServer } from "@hono/trpc-server"
import { SpanKind } from "@opentelemetry/api"
import type { Actor } from "@polinetwork/auth-kit"
import { TRPCError } from "@trpc/server"
import { Hono } from "hono"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { RequestAuth } from "@/idp/auth"

vi.hoisted(() => {
  Object.assign(process.env, {
    NODE_ENV: "test",
    ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    DB_HOST: "localhost",
    DB_USER: "postgres",
    DB_PASS: "postgres",
    LOG_LEVEL: "silent",
  })
})

const audit = vi.hoisted(() => ({ fail: false, written: [] as unknown[] }))
vi.mock("@/audit/store", () => ({
  writeAuditEvent: async (event: unknown) => {
    if (audit.fail) throw new Error("audit table unavailable")
    audit.written.push(event)
  },
}))

import { audit as auditOption } from "@/audit"
import {
  classifyResults,
  flushTelemetry,
  memoryCallSink,
  metricsHandler,
  observeCall,
  shutdown,
  startTelemetry,
  telemetryRegistry,
} from "@/telemetry"
import { DISABLED } from "@/telemetry/config"
import { traceHttp } from "@/telemetry/http"
import { memorySpanExporter } from "@/telemetry/tracing"
import { type Context, createTRPCRouter, policy } from "@/trpc"

const SCOPE = "backend:test"
const read = policy({ service: { scope: SCOPE }, user: { scope: SCOPE } })
let flakyCalls = 0

const router = createTRPCRouter({
  ok: read.query(() => ({ value: 1 })),
  duplicate: read.query(() => ({ error: "DUPLICATE_SLUG" as const })),
  missing: read.query(() => ({ error: "NOT_FOUND" as const })),
  notSuccessful: read.query(() => ({ success: false })),
  nothing: read.query(() => false as const),
  /** How several TG routers report a database outage: caught and returned. */
  dbOutage: read.query(async () => {
    try {
      throw Object.assign(new Error("connect ECONNREFUSED 10.0.0.5:5432"), { code: "ECONNREFUSED" })
    } catch {
      return { error: "INTERNAL_SERVER_ERROR" as const }
    }
  }),
  throws: read.query(() => {
    throw new TypeError("Cannot read properties of undefined")
  }),
  timesOut: read.query(() => {
    throw Object.assign(new Error("query exceeded its deadline"), { name: "TimeoutError" })
  }),
  thrownNotFound: read.query(() => {
    throw new TRPCError({ code: "NOT_FOUND" })
  }),
  adminOnly: policy({ user: { scope: "backend:admin" } }).query(() => "secret"),
  validated: read
    .input((value: unknown) => {
      if (typeof value !== "number") throw new Error("expected a number")
      return value
    })
    .query(({ input }) => input),
  /** Says "outage" with a code the defaults read as a refusal; its rule below classifies it. */
  custom: read.query(() => ({ error: "UPSTREAM" as const })),
  flaky: read.query(() => (++flakyCalls === 1 ? { error: "INTERNAL_SERVER_ERROR" as const } : { value: 2 })),
  slow: read.query(async () => {
    await new Promise((resolve) => setTimeout(resolve, 40))
    return "done"
  }),
  variant: read.query(({ ctx }) => {
    ctx.observe.setVariant("prepared")
    return "ok"
  }),
  delayed: read
    .input((value: unknown) => value as number)
    .query(async ({ input }) => {
      await new Promise((resolve) => setTimeout(resolve, input))
      return input
    }),
  waitsForAbort: read.query(
    ({ signal }) =>
      new Promise((_, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("aborted")))
      })
  ),
  write: read.meta(auditOption.full()).mutation(() => ({ id: 1 })),
})

classifyResults("custom", (data) => ((data as { error?: string }).error === "UPSTREAM" ? "unavailable" : undefined))

const bot: Actor = { kind: "service", client: "telegram-bot" }
const token = (actor: Actor = bot): RequestAuth => ({ kind: "token", actor, scopes: new Set([SCOPE]) })
const METRICS_TOKEN = "m".repeat(40)

function app(auth: RequestAuth = token()) {
  const hono = new Hono()
  hono.use("/api/trpc/*", traceHttp("/api/trpc/{procedures}"))
  hono.use(
    "/api/trpc/*",
    trpcServer({
      router,
      endpoint: "/api/trpc",
      createContext: (): Context => ({ auth, access: null, requestId: crypto.randomUUID() }),
    })
  )
  return hono
}

const batchUrl = (procedures: string[], inputs: Record<number, unknown> = {}) => {
  const input = Object.fromEntries(procedures.map((_, i) => [i, { json: inputs[i] ?? null }]))
  return `http://backend/api/trpc/${procedures.join(",")}?batch=1&input=${encodeURIComponent(JSON.stringify(input))}`
}

let exported: ReturnType<typeof memorySpanExporter>
let sink: ReturnType<typeof memoryCallSink>
const logs: Array<{ level: string; fields: Record<string, unknown>; message: string }> = []
const logger = {
  info: (fields: Record<string, unknown>, message: string) => logs.push({ level: "info", fields, message }),
  warn: (fields: Record<string, unknown>, message: string) => logs.push({ level: "warn", fields, message }),
  error: (fields: Record<string, unknown>, message: string) => logs.push({ level: "error", fields, message }),
}

beforeEach(async () => {
  flakyCalls = 0
  audit.fail = false
  audit.written.length = 0
  logs.length = 0
  exported = memorySpanExporter()
  await startTelemetry({
    config: { ...DISABLED, metrics: { enabled: true, token: METRICS_TOKEN }, slowCallMs: 30, release: "r-test" },
    logger: logger as never,
    spanExporter: exported.exporter,
    processMetrics: false,
  })
  sink = memoryCallSink()
})

afterEach(async () => {
  sink.remove()
  await shutdown()
})

const scrape = async () =>
  (await metricsHandler(
    new Request("http://backend/internal/metrics", { headers: { authorization: `Bearer ${METRICS_TOKEN}` } })
  ).text()) as string

describe("a mixed HTTP batch", () => {
  const procedures = [
    "ok",
    "duplicate",
    "missing",
    "notSuccessful",
    "nothing",
    "dbOutage",
    "throws",
    "timesOut",
    "thrownNotFound",
    "adminOnly",
    "validated",
    "custom",
  ]

  it("classifies each procedure from its own result, under one HTTP span", async () => {
    const response = await app().request(batchUrl(procedures, { 10: "not a number" }))
    // HTTP says little: a batch with failures is a 207 whatever failed.
    expect([200, 207]).toContain(response.status)
    await flushTelemetry()

    expect(Object.fromEntries(sink.calls.map((call) => [call.procedure, call.outcome]))).toEqual({
      ok: "ok",
      duplicate: "rejected",
      missing: "not_found",
      notSuccessful: "rejected",
      nothing: "rejected",
      dbOutage: "error",
      throws: "error",
      timesOut: "timeout",
      thrownNotFound: "not_found",
      adminOnly: "denied",
      validated: "invalid",
      custom: "unavailable",
    })
    expect(new Set(sink.calls.map((call) => call.caller))).toEqual(new Set(["telegram-bot"]))

    const server = exported.spans.filter((span) => span.kind === SpanKind.SERVER)
    expect(server).toHaveLength(1)
    expect(server[0]?.name).toBe("GET /api/trpc/{procedures}")
    expect(server[0]?.attributes["http.response.status_code"]).toBe(response.status)
    const children = exported.spans.filter(
      (span) => span.kind === SpanKind.INTERNAL && span.scope === "polinetwork-backend"
    )
    const procedureSpans = children.filter((span) => span.attributes["rpc.method"] !== undefined)
    expect(procedureSpans.map((span) => span.name).sort()).toEqual([...procedures].sort())
    for (const span of procedureSpans) {
      expect(span.traceId).toBe(server[0]?.traceId)
      expect(span.parentSpanId).toBe(server[0]?.spanId)
      expect(span.attributes["pn.request_id"]).toMatch(/^[0-9a-f-]{36}$/)
    }
    const byName = Object.fromEntries(procedureSpans.map((span) => [span.name, span]))
    expect(byName.dbOutage?.status).toBe(2)
    expect(byName.throws?.attributes["error.type"]).toBe("TypeError")
    expect(byName.adminOnly?.status).not.toBe(2)
    expect(byName.duplicate?.status).not.toBe(2)
  })

  it("counts every attempt once in the metrics, with the release and without people", async () => {
    await app().request(batchUrl(procedures, { 10: "x" }))
    const text = await scrape()
    expect(text).toContain(
      'pn_rpc_calls_total{procedure="dbOutage",caller="telegram-bot",outcome="error",variant="default",release="r-test"} 1'
    )
    expect(text).toContain(
      'pn_rpc_calls_total{procedure="adminOnly",caller="telegram-bot",outcome="denied",variant="default",release="r-test"} 1'
    )
    expect(text).toContain('pn_http_requests_total{route="/api/trpc/{procedures}",method="GET",status_class="2xx"')
    expect(text).toMatch(/pn_rpc_call_duration_seconds_count\{procedure="ok",[^}]*\} 1/)
  })

  it("records the response size only when the response declares it", async () => {
    const hono = new Hono()
    hono.use("/sized/*", traceHttp("/sized"))
    hono.get("/sized/known", () => new Response("seven!!", { headers: { "content-length": "7" } }))
    hono.get("/sized/unknown", () => new Response("seven!!"))
    expect((await hono.request("http://backend/sized/unknown")).headers.get("content-length")).toBeNull()
    await hono.request("http://backend/sized/known")
    const text = await scrape()
    expect(text).toMatch(/pn_http_response_bytes_count\{route="\/sized"[^}]*\} 1\n/)
    expect(text).toMatch(/pn_http_response_bytes_sum\{route="\/sized"[^}]*\} 7\n/)
  })

  it("reports unexpected errors as safe events, not refusals or denials", async () => {
    await app().request(batchUrl(procedures, { 10: "x" }))
    const events = logs.filter((log) => log.fields.event === "unexpected_error").map((log) => log.fields)
    expect(events.map((event) => event.procedure).sort()).toEqual(["custom", "dbOutage", "throws", "timesOut"])
    const thrown = events.find((event) => event.procedure === "throws")
    expect(thrown).toMatchObject({
      errorClass: "TypeError",
      outcome: "error",
      caller: "telegram-bot",
      release: "r-test",
    })
    expect(thrown?.requestId).toMatch(/^[0-9a-f-]{36}$/)
    expect(thrown?.traceId).toMatch(/^[0-9a-f]{32}$/)
    expect(events.find((event) => event.procedure === "dbOutage")).toMatchObject({
      errorClass: "ReturnedError",
      code: "INTERNAL_SERVER_ERROR",
    })
    expect(JSON.stringify(events)).not.toContain("Cannot read properties")
    expect(JSON.stringify(events)).not.toContain("10.0.0.5")
  })
})

describe("a client retry", () => {
  const CLIENT_TRACE = "4bf92f3577b34da6a3ce929d0e0e4736"
  const CLIENT_SPAN = "00f067aa0ba902b7"
  const traceparent = `00-${CLIENT_TRACE}-${CLIENT_SPAN}-01`

  it("counts each server attempt and keeps both in the caller's trace", async () => {
    const backend = app()
    const first = await backend.request(batchUrl(["flaky"]), { headers: { traceparent } })
    const retry = await backend.request(batchUrl(["flaky"]), { headers: { traceparent } })
    expect(first.status).toBe(200)
    expect(retry.status).toBe(200)
    await flushTelemetry()

    expect(sink.calls.map((call) => call.outcome)).toEqual(["error", "ok"])
    const server = exported.spans.filter((span) => span.kind === SpanKind.SERVER)
    expect(server).toHaveLength(2)
    for (const span of server) {
      expect(span.traceId).toBe(CLIENT_TRACE)
      expect(span.parentSpanId).toBe(CLIENT_SPAN)
    }
    const text = await scrape()
    expect(text).toContain('pn_rpc_calls_total{procedure="flaky",caller="telegram-bot",outcome="error"')
    expect(text).toContain('pn_rpc_calls_total{procedure="flaky",caller="telegram-bot",outcome="ok"')
  })

  it("starts a new trace for requests through the public ingress", async () => {
    await app().request(batchUrl(["ok"]), { headers: { traceparent, "x-polinetwork-ingress": "public" } })
    await flushTelemetry()
    const server = exported.spans.find((span) => span.kind === SpanKind.SERVER)
    expect(server?.traceId).not.toBe(CLIENT_TRACE)
    expect(server?.parentSpanId).toBeUndefined()
  })

  it("ignores a malformed traceparent", async () => {
    await app().request(batchUrl(["ok"]), { headers: { traceparent: "00-zz-yy-01" } })
    await flushTelemetry()
    expect(exported.spans.find((span) => span.kind === SpanKind.SERVER)?.parentSpanId).toBeUndefined()
  })

  it("respects an unsampled caller: nothing recorded, metrics still counted", async () => {
    await app().request(batchUrl(["ok"]), { headers: { traceparent: `00-${CLIENT_TRACE}-${CLIENT_SPAN}-00` } })
    await flushTelemetry()
    expect(exported.spans).toHaveLength(0)
    expect(sink.calls).toHaveLength(1)
  })
})

describe("concurrent requests", () => {
  it("keeps each request's procedure spans under its own HTTP span", async () => {
    const backend = app()
    const traces = Array.from({ length: 24 }, (_, i) => i.toString(16).padStart(32, "a"))
    await Promise.all(
      traces.map((trace, i) =>
        backend.request(batchUrl(["delayed", "delayed"], { 0: (i * 7) % 13, 1: (i * 5) % 11 }), {
          headers: { traceparent: `00-${trace}-${"b".repeat(16)}-01` },
        })
      )
    )
    await flushTelemetry()
    const servers = exported.spans.filter((span) => span.kind === SpanKind.SERVER)
    expect(servers).toHaveLength(traces.length)
    for (const server of servers) {
      const children = exported.spans.filter((span) => span.parentSpanId === server.spanId)
      expect(children).toHaveLength(2)
      for (const child of children) expect(child.traceId).toBe(server.traceId)
    }
    expect(new Set(servers.map((span) => span.traceId))).toEqual(new Set(traces))
  })
})

describe("the observation middleware", () => {
  it("logs a slow call with its request and trace ids", async () => {
    await app().request(batchUrl(["slow", "ok"]))
    const slow = logs.filter((log) => log.fields.event === "slow_call")
    expect(slow).toHaveLength(1)
    expect(slow[0]?.fields).toMatchObject({ procedure: "slow", caller: "telegram-bot", outcome: "ok", type: "query" })
    expect(slow[0]?.fields.requestId).toMatch(/^[0-9a-f-]{36}$/)
    expect(slow[0]?.fields.traceId).toMatch(/^[0-9a-f]{32}$/)
    expect(slow[0]?.fields.durationMs).toBeGreaterThanOrEqual(30)
  })

  it("records the variant a handler names", async () => {
    await app().request(batchUrl(["variant"]))
    expect(sink.calls[0]).toMatchObject({ procedure: "variant", variant: "prepared" })
  })

  it("counts unauthenticated calls without a client and as denials", async () => {
    await app({ kind: "rejected", status: 401, reason: "Missing bearer token" }).request(batchUrl(["ok"]))
    expect(sink.calls[0]).toMatchObject({ caller: "unauthenticated", outcome: "denied" })
  })

  it("classifies a call the client abandoned as cancelled", async () => {
    const controller = new AbortController()
    const ctx: Context = { auth: token(), access: null }
    const pending = router.createCaller(ctx, { signal: controller.signal }).waitsForAbort()
    setTimeout(() => controller.abort(), 5)
    await expect(pending).rejects.toThrow()
    expect(sink.calls[0]).toMatchObject({ procedure: "waitsForAbort", outcome: "cancelled" })
  })

  it("keeps audit semantics and counts a failed audit write without failing the call", async () => {
    const caller = router.createCaller({ auth: token(), access: null, requestId: "r1" })
    expect(await caller.write()).toEqual({ id: 1 })
    expect(audit.written).toHaveLength(1)
    audit.fail = true
    expect(await caller.write()).toEqual({ id: 1 })
    expect(sink.calls.map((call) => call.outcome)).toEqual(["ok", "ok"])
    expect(await scrape()).toContain('pn_audit_write_failures_total{release="r-test"} 1')
    await flushTelemetry()
    expect(exported.spans.filter((span) => span.name === "audit.write")).toHaveLength(2)
  })

  it("returns results unchanged when telemetry is off", async () => {
    await shutdown()
    const response = await app().request(batchUrl(["ok", "dbOutage"]))
    const body = await response.json()
    expect(body[0].result.data.json).toEqual({ value: 1 })
    expect(body[1].result.data.json).toEqual({ error: "INTERNAL_SERVER_ERROR" })
    expect(sink.calls).toHaveLength(2)
    expect(metricsHandler(new Request("http://backend/internal/metrics")).status).toBe(404)
  })
})

describe("observeCall", () => {
  it("drops non-finite durations and unknown outcomes, and replaces unsafe labels", async () => {
    observeCall({ procedure: "a", caller: "c", outcome: "ok", durationMs: Number.NaN })
    observeCall({ procedure: "a", caller: "c", outcome: "weird" as never, durationMs: 1 })
    observeCall({ procedure: "a b?x=1", caller: "usr 42 <x>", outcome: "ok", durationMs: -0 })
    expect(sink.calls).toEqual([
      { procedure: "invalid", caller: "unknown-client", outcome: "ok", durationMs: 0, variant: "default" },
    ])
    expect(await scrape()).toContain('pn_telemetry_dropped_total{pipeline="calls",reason="invalid",release="r-test"} 2')
  })

  it("caps label sets per metric", async () => {
    for (let i = 0; i < 2100; i++) observeCall({ procedure: `p${i}`, caller: "c", outcome: "ok", durationMs: 1 })
    const text = await scrape()
    expect(text).toContain('pn_telemetry_series_overflow_total{metric="pn_rpc_calls_total",release="r-test"} 100')
    expect(text).toContain('procedure="(overflow)"')
    expect(telemetryRegistry().maxSeries).toBe(2000)
  })
})
