import { trpcServer } from "@hono/trpc-server"
import { ACTOR_HEADER } from "@polinetwork/auth-kit"
import { sql } from "drizzle-orm"
import { Hono } from "hono"
import { logger as loggerMiddlware } from "hono/logger"
import "./azure/blob"
import { MAX_POSTER_BYTES } from "./associations/events-router"
import { MAX_LOGO_BYTES } from "./associations/router"
import { TRPC_PATH, WS_PATH } from "./constants"
import { cron } from "./cron"
import { DB, SCHEMA } from "./db"
import { sendProblemReportEmail, sendSecretSantaEmail } from "./emails/mailer"
import { problemReportLimitKeys, problemReportLimitScript } from "./emails/problem-report-limit"
import { problemReportRoutes } from "./emails/problem-report-routes"
import { secretSantaEmailRoutes } from "./emails/secret-santa-routes"
import { env } from "./env"
import { esign } from "./esign"
import { agentRoutes } from "./esign/agent-routes"
import { authenticateRequest, idp, startIdp, stopIdp } from "./idp"
import { authenticateSocket } from "./idp/socket-auth"
import { logger } from "./logger"
import { publicRoutes } from "./public"
import { redis } from "./redis"
import { appRouter } from "./routers"
import { limitRequestBody, withRequestBodyLimit } from "./serve-options"
import {
  loadTelemetryConfig,
  metricsHandler,
  readiness,
  readinessResponse,
  shutdown as shutdownTelemetry,
  startMetricsServer,
  startTelemetry,
  telemetryRegistry,
  withSpan,
} from "./telemetry"
import { traceHttp } from "./telemetry/http"
import { WebSocketServer, engine as wssEngine } from "./websocket"
import { registerTelegram } from "./websocket/registry"

// [A8 telemetry hook] Telemetry starts before routes are mounted; every switch defaults to off (see
// docs/operations/telemetry.md). A1 owns the lifecycle and may move this into the runtime composition.
const telemetry = loadTelemetryConfig()
if (telemetry.error)
  logger.error(
    { event: "telemetry_config", error: telemetry.error },
    "[TELEMETRY] invalid configuration, telemetry off"
  )
await startTelemetry({ config: telemetry.config, logger })
startMetricsServer()
telemetryRegistry().gaugeCallback(
  "pn_auth_snapshot_age_seconds",
  "Seconds since the access snapshot last synced; permission checks deny past one hour.",
  () => {
    const lastSyncAt = idp?.snapshot?.status().lastSyncAt
    return lastSyncAt ? (Date.now() - lastSyncAt) / 1000 : undefined
  }
)
readiness.register("db", () => DB.execute(sql`select 1`), 1000)
// [/A8 telemetry hook]

export const WSS = new WebSocketServer({
  authenticate: (token) => authenticateSocket(token, idp?.verify ?? null, env.OAUTH_BOT_CLIENT_ID),
})
registerTelegram(WSS)
const app = new Hono()
// The only routes reachable from outside the cluster (`/public/...`, see src/public): checked before everything else.
app.use("*", publicRoutes.guard)

const server = Bun.serve({
  port: env.PORT,
  ...withRequestBodyLimit(wssEngine.handler()),
  fetch: app.fetch,
})

logger.info(`Server running on ${server.url}`)
logger.debug({ valueFromT3: env.NODE_ENV, valueFromProcess: process.env.NODE_ENV ?? "undefined" }, "NODE_ENV")

if (env.NODE_ENV === "development") {
  // Request query strings can contain invitation links and other tRPC arguments.
  app.use(loggerMiddlware((msg) => logger.debug(msg.replace(/\?[^\s]*/g, ""))))
}

// socket.io's engine sets the server's idle timeout to 50 s (twice its ping interval), and Bun closes a request whose
// response hasn't started by then: the caller sees the socket close ("fetch failed"). Procedures may run longer than
// that (an import of the whole documents repository, a compile), so tRPC requests get Bun's maximum.
const TRPC_IDLE_TIMEOUT_SECONDS = 255
// [A8 telemetry hook] One server span and HTTP observation per request, before the body limit so 413s are counted.
app.use(`${TRPC_PATH}/*`, traceHttp(`${TRPC_PATH}/{procedures}`))
app.use(`${TRPC_PATH}/*`, async (c, next) => {
  server.timeout(c.req.raw, TRPC_IDLE_TIMEOUT_SECONDS)
  // Match the fetch adapter's order: trim slashes, decode the procedure path, then split batch calls.
  const path = new URL(c.req.url).pathname.slice(TRPC_PATH.length).replace(/^\/+|\/+$/g, "")
  let procedures: string[]
  try {
    procedures = decodeURIComponent(path).split(",")
  } catch {
    return c.text("Invalid procedure path", 400)
  }
  // Uploads are read whole before their size and permission are checked: refuse a larger body before buffering it.
  const uploadLimit = procedures.includes("associationPortal.uploadLogo")
    ? MAX_LOGO_BYTES
    : procedures.includes("associationEvents.uploadPoster")
      ? MAX_POSTER_BYTES
      : null
  if (uploadLimit !== null) {
    const request = await limitRequestBody(c.req.raw, uploadLimit + 32 * 1024)
    if (request instanceof Response) return request
    c.req.raw = request
  }
  await next()
})

app.use(
  `${TRPC_PATH}/*`,
  trpcServer({
    router: appRouter,
    endpoint: TRPC_PATH,
    createContext: async (_opts, c) => ({
      auth: await withSpan("auth.authenticate", {}, () =>
        authenticateRequest({
          authorization: c.req.header("authorization"),
          actor: c.req.header(ACTOR_HEADER),
        })
      ),
      access: idp?.snapshot ?? null,
      requestId: crypto.randomUUID(),
    }),
  })
)

app.get("/", (c) => c.text("hi"))
// [A8 telemetry hook] Liveness is constant; readiness covers startup, draining and the database. Metrics need
// METRICS_TOKEN here (or use METRICS_PORT); the public ingress guard keeps all three off the public route.
app.get("/livez", (c) => c.text("ok"))
app.get("/readyz", () => readinessResponse(readiness))
app.get("/internal/metrics", (c) => metricsHandler(c.req.raw))
app.route(
  "/internal/secret-santa/emails",
  secretSantaEmailRoutes({ token: env.LIVE_MAILER_TOKEN, publicUrl: env.LIVE_PUBLIC_URL, send: sendSecretSantaEmail })
)

app.route(
  "/internal/website/problem-reports",
  problemReportRoutes({
    websiteClientId: env.OAUTH_WEBSITE_CLIENT_ID,
    authenticate: (authorization) => authenticateRequest({ authorization }),
    reserveSlot: async (email) => {
      if (!redis.isReady) throw new Error("Report rate limiter unavailable")
      const result = await redis.eval(problemReportLimitScript, { keys: problemReportLimitKeys(email), arguments: [] })
      if (typeof result !== "number" || !Number.isSafeInteger(result) || result < 0)
        throw new Error("Invalid report rate limiter response")
      return result
    },
    send: sendProblemReportEmail,
  })
)

app.route("/esign/agent", agentRoutes(esign))

// Access-changed events from the IdP (RFC v3 §5.6). Authenticated by the event's own signature.
app.post("/internal/events", (c): Response | Promise<Response> =>
  idp?.events ? idp.events(c.req.raw) : c.body(null, 404)
)

app.all(`${WS_PATH}/`, async (c) => {
  const req = await limitRequestBody(c.req.raw, wssEngine.opts.maxHttpBufferSize)
  return req instanceof Response ? req : wssEngine.handleRequest(req, server)
})

// Graceful shutdown for hot-reloading
let isShuttingDown = false
const shutdown = async () => {
  if (isShuttingDown) return

  isShuttingDown = true
  logger.info("[SERVER] Received shutdown signal, shutting down...")
  readiness.markDraining() // [A8 telemetry hook]

  redis.quit()
  stopIdp()

  const err = await WSS.close()
  await shutdownTelemetry() // [A8 telemetry hook] bounded flush, never throws
  if (err) {
    logger.error({ err }, "[SERVER] Shutdown error on WebSocketServer")
    process.exit(1)
  }

  logger.info("[SERVER] Shutdown completed")
  process.exit(0)
}

process.on("SIGTERM", shutdown)
process.on("SIGINT", shutdown)
process.on("uncaughtException", (err) => {
  logger.error({ err }, "!!! Uncaught Exception")
})

process.on("unhandledRejection", (err) => {
  logger.error({ err }, "!!! Unhandled Rejection")
})

await Promise.race([
  DB.select().from(SCHEMA.TG.test),
  new Promise((_, rej) => {
    setTimeout(rej, 5000)
  }),
])
  .then((res) => logger.info({ res }, "DB working. Select * from tg_test:"))
  .catch(() => logger.error("DB not working!"))

cron()
readiness.markStarted() // [A8 telemetry hook]

startIdp().catch((err) => logger.error({ err }, "[IDP] start failed"))
