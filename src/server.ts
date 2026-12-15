/**
 * Entrypoint of the backend API (`bun run server.js` in the image). Startup acquires each resource in order and the
 * stop sequence releases them in reverse; see "Process lifecycle" in the README. Nothing here runs at import time but
 * validating the environment: the migrations, the database, Redis and the routers load as steps.
 */
import * as Effect from "effect/Effect"
import { env } from "./env"
import { logger } from "./logger"
import { associationDeliveryJob } from "./runtime/association-delivery"
import { stopServing, trackedFetch } from "./runtime/http"
import { ExitCode, launch, type Phase, type ProcessHandle, resource } from "./runtime/lifecycle"
import { installProcessHandlers } from "./runtime/process"
import { startProcessRuntime } from "./runtime/runtime"
import { registerTelemetry, type Telemetry } from "./runtime/telemetry"
import { WorkTracker } from "./runtime/work"
import type { ReadinessPhase } from "./telemetry/readiness"

const DB_PROBE_TIMEOUT_MS = 5_000
const REDIS_READY_WAIT_MS = 2_000
const ABORT_GRACE_MS = 2_000
/** What the stop sequence needs after draining: closing sockets, the runtime, telemetry, Redis and the database. */
const RELEASE_RESERVE_MS = 8_000
/** Queued spans and error events get this long to export at stop; what is left is dropped and counted. */
const TELEMETRY_FLUSH_MS = 2_500
const READINESS_DB_CHECK_MS = 1_000

/** The readiness probes follow the process: ready only between a complete startup and the stop request. */
const readinessPhase = (phase: Phase): ReadinessPhase =>
  phase === "starting" ? "starting" : phase === "ready" ? "started" : "draining"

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

  // While DB_MIGRATE_ON_START is true (the default until the deployment runs db/deploy.js first) the pending migrations
  // are applied here, under the migration lock, on a session of their own. Then the pool opens, the probe makes an
  // unreachable database a startup failure instead of a process that schedules jobs against it, and the schema check
  // keeps a release whose migrations have not run from ever reporting ready: the previous pods keep serving.
  const db = yield* resource({
    name: "database",
    acquire: async () => {
      const migrations = await import("./db/migrations")
      if (env.DB_MIGRATE_ON_START) await migrations.migrateOnStart()
      const { DB, SCHEMA } = await import("./db")
      try {
        const schema = await withTimeout(
          migrations.assertSchemaCompatible({ client: DB.$client }),
          DB_PROBE_TIMEOUT_MS,
          "schema check"
        )
        logger.info(
          { build: schema.build?.tag, database: schema.database?.tag, ahead: schema.ahead },
          "[DB] schema compatible"
        )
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

  // Call telemetry (src/telemetry; every switch defaults to off, see docs/operations/telemetry.md). Its readiness
  // follows this process's phase and checks the database. Flushed after the runtime is disposed, within its budget.
  yield* resource({
    name: "telemetry",
    acquire: async () => {
      const [module, { sql }] = await Promise.all([import("./telemetry"), import("drizzle-orm")])
      const { config, error } = module.loadTelemetryConfig()
      if (error) logger.error({ event: "telemetry_config", error }, "[TELEMETRY] invalid configuration, telemetry off")
      await module.startTelemetry({ config, logger })
      module.startMetricsServer()
      module.readiness.register("db", () => db.execute(sql`select 1`), READINESS_DB_CHECK_MS)
      module.readiness.follow(() => readinessPhase(handle?.phase() ?? "starting"))
      const telemetry: Telemetry = {
        observeCall: module.observeCall,
        shutdown: () => module.shutdown(TELEMETRY_FLUSH_MS),
      }
      return { telemetry, unregister: registerTelemetry(telemetry) }
    },
    release: async ({ telemetry, unregister }, signal) => {
      unregister()
      await telemetry.shutdown(signal)
    },
    releaseTimeout: TELEMETRY_FLUSH_MS + 500,
  })

  const runtime = yield* resource({
    name: "effect runtime",
    acquire: async () => {
      return startProcessRuntime({
        db,
        log: logger,
        associationDeliveryMode: env.ASSOCIATION_DELIVERY_MODE,
        // Only `effect` mode loads and builds it: then it is the association mail outbox's only sender.
        associationDelivery: async () => (await import("./associations")).AssociationDeliveryLive,
      })
    },
    release: (runtime) => runtime.runtime.dispose(),
  })

  // Loads persisted keys and the access snapshot in the background, as before: requests are denied until it has one.
  yield* resource({
    name: "idp",
    acquire: async () => {
      const [idp, { telemetryRegistry }] = await Promise.all([import("./idp"), import("./telemetry")])
      idp.startIdp().catch((err) => logger.error({ err }, "[IDP] start failed"))
      telemetryRegistry().gaugeCallback(
        "pn_auth_snapshot_age_seconds",
        "Seconds since the access snapshot last synced; permission checks deny past one hour.",
        () => {
          const lastSyncAt = idp.idp?.snapshot?.status().lastSyncAt
          return lastSyncAt ? (Date.now() - lastSyncAt) / 1000 : undefined
        }
      )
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
      const [{ createApp, isSocketRequest }, { engine }, { withRequestBodyLimit }, { readiness }] = await Promise.all([
        import("./app"),
        import("./websocket"),
        import("./serve-options"),
        import("./telemetry"),
      ])
      const app = createApp({ readiness })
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
      const [{ cron }, associations] = await Promise.all([import("./cron"), import("./associations")])
      const associationDelivery = associationDeliveryJob({
        mode: env.ASSOCIATION_DELIVERY_MODE,
        legacy: (mode) => associations.deliverAssociationMail(mode),
        runtime: () => runtime.associationDelivery,
        queue: associations.associationDeliveryQueue,
        log: logger,
      })
      return cron({ work, associationDelivery, groupSearchRefresh: env.GROUP_SEARCH_REFRESH === "on" })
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
