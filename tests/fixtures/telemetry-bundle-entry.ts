// Bundled by tests/telemetry-bundle.test.ts with the production build's flags and run under Bun: the telemetry
// pipeline (tRPC middleware, AsyncLocalStorage context, OTLP export, metrics port, shutdown flush) in a real bundle.
import { trpcServer } from "@hono/trpc-server"
import { Hono } from "hono"
import { logger } from "@/logger"
import {
  loadTelemetryConfig,
  metricsHandler,
  readiness,
  readinessResponse,
  shutdown,
  startMetricsServer,
  startTelemetry,
} from "@/telemetry"
import { traceHttp } from "@/telemetry/http"
import { createTRPCRouter, policy } from "@/trpc"

const read = policy({ service: { scope: "backend:test" } })
const router = createTRPCRouter({
  ok: read.query(() => "ok"),
  outage: read.query(() => ({ error: "INTERNAL_SERVER_ERROR" as const })),
  boom: read.query(() => {
    throw new RangeError("synthetic throw for source maps")
  }),
  wait: read
    .input((v: unknown) => v as number)
    .query(async ({ input }) => {
      await new Promise((resolve) => setTimeout(resolve, input))
      return input
    }),
})

const { config, error } = loadTelemetryConfig()
if (error) throw new Error(error)
await startTelemetry({ config, logger })
startMetricsServer()

const app = new Hono()
app.use("/api/trpc/*", traceHttp("/api/trpc/{procedures}"))
app.use(
  "/api/trpc/*",
  trpcServer({
    router,
    endpoint: "/api/trpc",
    createContext: () => ({
      auth: { kind: "token", actor: { kind: "service", client: "bundle-test" }, scopes: new Set(["backend:test"]) },
      access: null,
      requestId: crypto.randomUUID(),
    }),
  })
)
app.get("/readyz", () => readinessResponse(readiness))
app.get("/internal/metrics", (c) => metricsHandler(c.req.raw))
readiness.markStarted()

const server = Bun.serve({ port: 0, fetch: app.fetch })
console.log(`READY ${server.port}`)

process.on("SIGTERM", async () => {
  readiness.markDraining()
  await shutdown()
  await server.stop(true)
  console.log("STOPPED")
  process.exit(0)
})
