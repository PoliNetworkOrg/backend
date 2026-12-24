/**
 * The migrations as a one-off command. The API applies them itself at startup, under the same lock; run this to apply
 * them, or only build a release's indexes, ahead of it:
 *
 *   bun run db:deploy              from a checkout (reads .env)
 *   bun run db/deploy.js           in the backend image (WORKDIR /app): a one-off job
 *
 * It holds the migration lock, builds the pending migrations' indexes online (CREATE INDEX CONCURRENTLY, writes go
 * on), applies the pending migrations in one transaction, and checks the result. Any failure rolls the batch back and
 * exits 1: the database stays on the previous release's schema, which keeps serving. It reads only DB_* and LOG_LEVEL.
 *
 *   --check                read-only: exit 0 if the database has every migration of this build, 2 if not
 *   --indexes-only         only build the online indexes (e.g. ahead of a release); leave the migrations pending
 *   --statement-timeout    per migration statement (default 15min)
 *   --lock-timeout         lock budget of each migration statement (default 5s; the batch is retried)
 *   --index-lock-timeout   lock budget of each online index build (default 30s; the build is retried)
 *   --index-statement-timeout  bound on one online index build (default 3h)
 *   --lock-wait-seconds    how long to wait for another runner (default 600)
 *
 * See docs/operations/migrations.md.
 */
import { parseArgs } from "node:util"
import pino from "pino"
import { z } from "zod"
import { DATABASE_ENV } from "./connection-env"
import {
  checkSchemaCompatibility,
  type DatabaseConnection,
  MIGRATIONS_FOLDER,
  openMigrationSession,
  readMigrations,
  runMigrations,
} from "./migrator"

const log = pino({ level: process.env.LOG_LEVEL || "info", base: { job: "db-deploy" } })

const { values: args } = parseArgs({
  options: {
    check: { type: "boolean", default: false },
    "indexes-only": { type: "boolean", default: false },
    "migrations-folder": { type: "string", default: MIGRATIONS_FOLDER },
    "statement-timeout": { type: "string" },
    "lock-timeout": { type: "string" },
    "index-lock-timeout": { type: "string" },
    "index-statement-timeout": { type: "string" },
    "lock-wait-seconds": { type: "string" },
  },
})

const env = z
  .object(DATABASE_ENV)
  .safeParse(Object.fromEntries(Object.entries(process.env).map(([key, value]) => [key, value || undefined])))
if (!env.success) {
  log.fatal({ issues: z.flattenError(env.error).fieldErrors }, "[DB] Missing or invalid DB_* settings")
  process.exit(1)
}
const connection: DatabaseConnection = {
  host: env.data.DB_HOST,
  port: env.data.DB_PORT,
  user: env.data.DB_USER,
  password: env.data.DB_PASS,
  database: env.data.DB_NAME,
}

try {
  if (args.check) {
    const session = openMigrationSession(
      connection,
      { statementTimeout: "10s", lockTimeout: "5s" },
      "backend-schema-check"
    )
    try {
      const compatibility = await checkSchemaCompatibility(session, readMigrations(args["migrations-folder"]))
      log.info(compatibility, compatibility.compatible ? "[DB] Schema compatible" : "[DB] Schema lacks migrations")
      process.exitCode = compatibility.compatible ? 0 : 2
    } finally {
      await session.close()
    }
  } else {
    const lockWait = args["lock-wait-seconds"]
    const report = await runMigrations(connection, {
      migrationsFolder: args["migrations-folder"],
      indexesOnly: args["indexes-only"],
      session: {
        ...(args["statement-timeout"] && { statementTimeout: args["statement-timeout"] }),
        ...(args["lock-timeout"] && { lockTimeout: args["lock-timeout"] }),
      },
      indexBuild: {
        ...(args["index-lock-timeout"] && { lockTimeout: args["index-lock-timeout"] }),
        ...(args["index-statement-timeout"] && { statementTimeout: args["index-statement-timeout"] }),
      },
      ...(lockWait && { lockWaitMs: Number(lockWait) * 1000 }),
      applicationName: "backend-db-deploy",
      log,
    })
    log.info(
      {
        applied: report.applied,
        attempts: report.attempts,
        indexes: report.indexes.map(({ progress: _, ...index }) => index),
        compatibility: report.compatibility,
        lockWaitMs: report.lockWaitMs,
        durationMs: report.durationMs,
      },
      "[DB] Pre-deploy migration finished"
    )
  }
} catch (err) {
  log.fatal({ err }, "[DB] Pre-deploy migration failed: no pending migration was applied, the previous schema stays")
  process.exitCode = 1
}
