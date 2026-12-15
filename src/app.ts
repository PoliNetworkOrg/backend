import { trpcServer } from "@hono/trpc-server"
import { ACTOR_HEADER } from "@polinetwork/auth-kit"
import { Hono } from "hono"
import { logger as loggerMiddlware } from "hono/logger"
import "./azure/blob"
import { MAX_POSTER_BYTES } from "./associations/events-router"
import { MAX_LOGO_BYTES } from "./associations/router"
import { TRPC_PATH, WS_PATH } from "./constants"
import { sendProblemReportEmail, sendSecretSantaEmail } from "./emails/mailer"
import { problemReportLimitKeys, problemReportLimitScript } from "./emails/problem-report-limit"
import { problemReportRoutes } from "./emails/problem-report-routes"
import { secretSantaEmailRoutes } from "./emails/secret-santa-routes"
import { env } from "./env"
import { esign } from "./esign"
import { agentRoutes } from "./esign/agent-routes"
import { authenticateRequest, idp } from "./idp"
import { logger } from "./logger"
import { publicRoutes } from "./public"
import { redis } from "./redis"
import { appRouter } from "./routers"
import { limitRequestBody } from "./serve-options"
import { engine as wssEngine } from "./websocket"

/** What `server.ts` passes with each request: the Bun server, and the request's signal (client gone or shutdown). */
export type AppBindings = { server: Bun.Server<unknown>; signal: AbortSignal }

// socket.io's engine sets the server's idle timeout to 50 s (twice its ping interval), and Bun closes a request whose
// response hasn't started by then: the caller sees the socket close ("fetch failed"). Procedures may run longer than
// that (an import of the whole documents repository, a compile), so tRPC requests get Bun's maximum.
export const TRPC_IDLE_TIMEOUT_SECONDS = 255

/** The bot's socket.io requests: the socket server closes them at shutdown, so they are not drained. */
export const isSocketRequest = (req: Request) => new URL(req.url).pathname.startsWith(`${WS_PATH}/`)

/** The backend's HTTP routes. Importing this module loads the routers: start the database first. */
export function createApp(options: { readonly isReady: () => boolean }) {
  const app = new Hono<{ Bindings: AppBindings }>()
  // The only routes reachable from outside the cluster (`/public/...`, see src/public): checked before everything else.
  app.use("*", publicRoutes.guard)

  if (env.NODE_ENV === "development") {
    // Request query strings can contain invitation links and other tRPC arguments.
    app.use(loggerMiddlware((msg) => logger.debug(msg.replace(/\?[^\s]*/g, ""))))
  }

  app.use(`${TRPC_PATH}/*`, async (c, next) => {
    c.env.server.timeout(c.req.raw, TRPC_IDLE_TIMEOUT_SECONDS)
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
    // tRPC hands `req.signal` to procedures as `opts.signal`: this one also aborts when shutdown stops waiting.
    c.req.raw = new Request(c.req.raw, { signal: c.env.signal })
    await next()
  })

  app.use(
    `${TRPC_PATH}/*`,
    trpcServer({
      router: appRouter,
      endpoint: TRPC_PATH,
      createContext: async (_opts, c) => ({
        auth: await authenticateRequest({
          authorization: c.req.header("authorization"),
          actor: c.req.header(ACTOR_HEADER),
        }),
        access: idp?.snapshot ?? null,
        requestId: crypto.randomUUID(),
      }),
    })
  )

  app.get("/", (c) => c.text("hi"))
  // Readiness: false while starting, and from the moment a stop begins. In-cluster only (see the public guard).
  app.get("/ready", (c) => (options.isReady() ? c.text("ready") : c.text("not ready", 503)))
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
        const result = await redis.eval(problemReportLimitScript, {
          keys: problemReportLimitKeys(email),
          arguments: [],
        })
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
    return req instanceof Response ? req : wssEngine.handleRequest(req, c.env.server)
  })

  return app
}
