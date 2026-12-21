// Telemetry overhead micro-benchmark: one trivial tRPC query through Hono's in-process fetch (no network), with
// telemetry off and on. Rounds interleave the variants so machine noise spreads across all of them.
//
//   bun --no-env-file scripts/telemetry-overhead.ts [calls per round] [rounds]
//
// Variants:
//   none     no observation middleware (the code before this change)
//   off      observation middleware, telemetry not started
//   default  started without metrics or traces (slow-call and error logs only)
//   metrics  metrics recorded: the production default since the rollout switches were removed
//   traces   metrics + traces into a discarding exporter (OTLP serialization included): an OTLP endpoint is set
import { trpcServer } from "@hono/trpc-server"
import { initTRPC } from "@trpc/server"
import { Hono } from "hono"
import superjson from "superjson"
import { shutdown, startTelemetry } from "@/telemetry"
import { DISABLED } from "@/telemetry/config"
import { traceHttp } from "@/telemetry/http"
import { serializeOtlp } from "@/telemetry/tracing"
import { observeProcedure } from "@/telemetry/trpc"

const callsPerRound = Number(process.argv[2] ?? 2000)
const rounds = Number(process.argv[3] ?? 10)

type Ctx = { auth?: never; requestId?: string }
const t = initTRPC.context<Ctx>().create({ transformer: superjson })
const observed = t.procedure.use((opts) => observeProcedure({ ...opts, next: (next) => opts.next(next) }))

function app(observe: boolean, http: boolean) {
  const procedure = observe ? observed : t.procedure
  const router = t.router({ ping: procedure.query(() => ({ ok: true, at: 1 })) })
  const hono = new Hono()
  if (http) hono.use("/api/trpc/*", traceHttp("/api/trpc/{procedures}"))
  hono.use(
    "/api/trpc/*",
    trpcServer({ router, endpoint: "/api/trpc", createContext: () => ({ requestId: crypto.randomUUID() }) })
  )
  return hono
}

const quiet = { info: () => {}, warn: () => {}, error: () => {} }
const variants = {
  none: { app: app(false, false), start: async () => {} },
  off: { app: app(true, false), start: async () => {} },
  default: {
    app: app(true, true),
    start: () => startTelemetry({ config: { ...DISABLED, slowCallMs: 60_000 }, logger: quiet, processMetrics: false }),
  },
  metrics: {
    app: app(true, true),
    start: () =>
      startTelemetry({
        config: { ...DISABLED, metrics: { enabled: true, token: "x".repeat(32) }, slowCallMs: 60_000 },
        logger: quiet,
        processMetrics: false,
      }),
  },
  traces: {
    app: app(true, true),
    start: () =>
      startTelemetry({
        config: { ...DISABLED, metrics: { enabled: true, token: "x".repeat(32) }, slowCallMs: 60_000 },
        logger: quiet,
        processMetrics: false,
        spanExporter: {
          export: async (spans) => {
            serializeOtlp(spans, { "service.name": "bench" })
          },
        },
      }),
  },
} as const

const samples: Record<string, number[]> = { none: [], off: [], default: [], metrics: [], traces: [] }
const url = "http://bench/api/trpc/ping?input=%7B%7D"

for (let round = 0; round < rounds + 1; round++) {
  for (const [name, variant] of Object.entries(variants)) {
    await variant.start()
    const times: number[] = []
    for (let i = 0; i < callsPerRound; i++) {
      const start = performance.now()
      const response = await variant.app.request(url)
      await response.arrayBuffer()
      times.push(performance.now() - start)
    }
    await shutdown()
    // Round 0 warms the JIT and is discarded.
    if (round > 0) samples[name]?.push(...times)
  }
}

const quantile = (sorted: number[], q: number) =>
  sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0
const summary = Object.fromEntries(
  Object.entries(samples).map(([name, times]) => {
    const sorted = [...times].sort((a, b) => a - b)
    const mean = times.reduce((a, b) => a + b, 0) / times.length
    return [
      name,
      {
        calls: times.length,
        mean,
        p50: quantile(sorted, 0.5),
        p95: quantile(sorted, 0.95),
        p99: quantile(sorted, 0.99),
      },
    ]
  })
)
const base = summary.none as { mean: number; p95: number }
for (const [name, s] of Object.entries(summary))
  console.log(
    JSON.stringify({
      variant: name,
      ...Object.fromEntries(
        Object.entries(s).map(([k, v]) => [k, k === "calls" ? v : Number((v as number).toFixed(4))])
      ),
      meanVsNone: `${(((s.mean - base.mean) / base.mean) * 100).toFixed(1)}%`,
      p95VsNone: `${(((s.p95 - base.p95) / base.p95) * 100).toFixed(1)}%`,
      runtime: typeof Bun === "undefined" ? `node ${process.version}` : `bun ${Bun.version}`,
    })
  )
