/**
 * Entrypoint of the backend API (`bun run server.js` in the image). Startup acquires each resource in order and the
 * stop sequence releases them in reverse; see "Process lifecycle" in the README. Nothing here runs at import time but
 * validating the environment: the database (whose import applies the migrations), Redis and the routers load as steps.
 */
import * as Effect from "effect/Effect"
import { env } from "./env"
import { logger } from "./logger"
import { AssociationDelivery, associationDeliveryJob } from "./runtime/association-delivery"
import { stopServing, trackedFetch } from "./runtime/http"
import { ExitCode, launch, type ProcessHandle, resource } from "./runtime/lifecycle"
import { installProcessHandlers } from "./runtime/process"
import { startProcessRuntime } from "./runtime/runtime"
import { noopTelemetry, registerTelemetry } from "./runtime/telemetry"
import { WorkTracker } from "./runtime/work"

const DB_PROBE_TIMEOUT_MS = 5_000
const REDIS_READY_WAIT_MS = 2_000
const ABORT_GRACE_MS = 2_000
/** What the stop sequence needs after draining: closing sockets, the runtime, telemetry, Redis and the database. */
const RELEASE_RESERVE_MS = 8_000

const work = new WorkTracker()
let handle: ProcessHandle | undefined

const startup = Effect.gen(function* () {
  if (
    env.SHUTDOWN_READINESS_DELAY_MS + env.SHUTDOWN_DRAIN_MS + ABORT_GRACE_MS + RELEASE_RESERVE_MS >
    env.SHUTDOWN_TIMEOUT_MS
  )
    logger.warn(
      { drainMs: env.SHUTDOWN_DRAIN_MS, timeoutMs: env.SHUTDOWN_TIMEOUT_MS },
      "[PROCESS] SHUTDOWN_TIMEOUT_MS leaves little time after the drain: closing may be cut short"
    )

  // Importing `./db` connects and applies the migrations (src/db/db.ts); the probe makes an unreachable database a
  // startup failure instead of a process that schedules jobs against it.
  const db = yield* resource({
    name: "database",
    acquire: async () => {
      const { DB, SCHEMA } = await import("./db")
      try {
        const res = await withTimeout(DB.select().from(SCHEMA.TG.test), DB_PROBE_TIMEOUT_MS, "database probe")
        logger.info({ res }, "DB working. Select * from tg_test:")
        return DB
      } catch (error) {
        await DB.$client.close({ timeout: 1 }).catch(() => {})
        throw error
      }
    },
    release: (db) => db.$client.close({ timeout: 5 }),
    releaseTimeout: "6 seconds",
  })

  // Optional, as before: the features that need Redis check that it is ready, and it keeps reconnecting.
  yield* resource({
    name: "redis",
    acquire: async () => {
      const redis = await import("./redis")
      if (!(await redis.connectRedis({ waitMs: REDIS_READY_WAIT_MS })))
        logger.warn("[REDIS] not connected yet: starting without it, reconnecting in the background")
      return redis
    },
    release: (redis) => redis.closeRedis(),
    releaseTimeout: "2 seconds",
  })

  // A no-op until call telemetry (assignment A8) is wired; flushed after the runtime is disposed.
  yield* resource({
    name: "telemetry",
    acquire: () => ({ telemetry: noopTelemetry, unregister: registerTelemetry(noopTelemetry) }),
    release: async ({ telemetry, unregister }, signal) => {
      unregister()
      await telemetry.shutdown(signal)
    },
    releaseTimeout: "2 seconds",
  })

  const runtime = yield* resource({
    name: "effect runtime",
    acquire: async () => {
      const { sendAssociationEmail } = await import("./emails/mailer")
      return startProcessRuntime({
        db,
        log: logger,
        mailer: { send: sendAssociationEmail },
        associationDeliveryMode: env.ASSOCIATION_DELIVERY_MODE,
        // Replaced by the live layer of assignment A2. Until then `effect` mode fails startup.
        associationDelivery: AssociationDelivery.layerUnavailable,
      })
    },
    release: (runtime) => runtime.runtime.dispose(),
  })

  // Loads persisted keys and the access snapshot in the background, as before: requests are denied until it has one.
  yield* resource({
    name: "idp",
    acquire: async () => {
      const idp = await import("./idp")
      idp.startIdp().catch((err) => logger.error({ err }, "[IDP] start failed"))
      return idp
    },
    release: (idp) => idp.stopIdp(),
  })

  yield* resource({
    name: "websocket",
    acquire: async () => {
      const [{ WebSocketServer }, { authenticateSocket }, { idp }, { registerTelegram }] = await Promise.all([
        import("./websocket"),
        import("./idp/socket-auth"),
        import("./idp"),
        import("./websocket/registry"),
      ])
      const wss = new WebSocketServer({
        authenticate: (token) => authenticateSocket(token, idp?.verify ?? null, env.OAUTH_BOT_CLIENT_ID),
      })
      return { wss, unregister: registerTelegram(wss) }
    },
    release: async ({ wss, unregister }) => {
      unregister()
      const err = await wss.close()
      if (err) throw err
    },
  })

  yield* resource({
    name: "http",
    acquire: async () => {
      const [{ createApp, isSocketRequest }, { engine }, { withRequestBodyLimit }] = await Promise.all([
        import("./app"),
        import("./websocket"),
        import("./serve-options"),
      ])
      const app = createApp({ isReady: () => handle?.isReady() ?? false })
      const server: Bun.Server<unknown> = Bun.serve({
        port: env.PORT,
        ...withRequestBodyLimit(engine.handler()),
        fetch: trackedFetch(work, (req, signal) => app.fetch(req, { server, signal }), { untracked: isSocketRequest }),
      })
      logger.info(`Server running on ${server.url}`)
      logger.debug({ valueFromT3: env.NODE_ENV, valueFromProcess: process.env.NODE_ENV ?? "undefined" }, "NODE_ENV")
      return server
    },
    // Cron has stopped scheduling by now: the drain covers requests and the jobs already running.
    releaseEffect: (server) =>
      stopServing(server, work, { drainMs: env.SHUTDOWN_DRAIN_MS, abortGraceMs: ABORT_GRACE_MS, log: logger }),
    releaseTimeout: env.SHUTDOWN_DRAIN_MS + ABORT_GRACE_MS + 2_000,
  })

  yield* resource({
    name: "cron",
    acquire: async () => {
      const { cron } = await import("./cron")
      const associationDelivery = associationDeliveryJob({
        mode: env.ASSOCIATION_DELIVERY_MODE,
        legacy: async () => (await import("./associations")).deliverAssociationMail(),
        runtime: () => runtime.associationDelivery,
        log: logger,
      })
      return cron({ work, associationDelivery })
    },
    release: (jobs) => jobs.stop(),
  })
})

function withTimeout<T>(promise: PromiseLike<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    Promise.resolve(promise),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms)
    }),
  ]).finally(() => clearTimeout(timer))
}

handle = launch(startup, {
  log: logger,
  stopTimeoutMs: env.SHUTDOWN_TIMEOUT_MS,
  readinessDelayMs: env.SHUTDOWN_READINESS_DELAY_MS,
  openWork: () => work.open(),
})
installProcessHandlers(handle, {
  log: logger,
  policy: { uncaughtException: env.UNCAUGHT_EXCEPTION_POLICY, unhandledRejection: env.UNHANDLED_REJECTION_POLICY },
  exit: (code) => {
    if (code !== ExitCode.Stopped) logger.error({ code }, "[PROCESS] exiting")
    process.exit(code)
  },
})
