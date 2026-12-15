/**
 * The migration runner (src/db/migrator.ts) bound to the backend's database settings. The API calls these at startup:
 *
 * - {@link migrateOnStart} only while `DB_MIGRATE_ON_START` is true, before the database step opens its pool.
 * - {@link assertSchemaCompatible} before it reports ready, in every mode. It never migrates.
 *
 * Importing `@/db` never migrates. The pre-deploy job runs src/db/deploy.ts instead, which needs only the DB_*
 * variables; scripts and test fixtures that need a migrated database call {@link runMigrations}.
 */
import { SQL } from "bun"
import { env } from "@/env"
import { logger } from "@/logger"
import {
  checkSchemaCompatibility as check,
  type DatabaseConnection,
  MIGRATIONS_FOLDER,
  type Migration,
  type MigrationReport,
  type RunMigrationsOptions,
  readMigrations,
  runMigrations as run,
  type SchemaCompatibility,
  SchemaIncompatibleError,
} from "./migrator"

export { SchemaIncompatibleError }
export type { MigrationReport, SchemaCompatibility }

export const databaseConnection: DatabaseConnection = {
  host: env.DB_HOST,
  port: env.DB_PORT,
  user: env.DB_USER,
  password: env.DB_PASS,
  database: env.DB_NAME,
}

/**
 * Builds the pending migrations' indexes online, then applies the pending migrations in one transaction, under the
 * migration lock, on a session of its own (the API's pool keeps its settings). Safe to call from several pods at
 * once: one migrates, the others wait for it and find nothing pending.
 */
export function runMigrations(options: RunMigrationsOptions = {}): Promise<MigrationReport> {
  return run(databaseConnection, { log: logger, ...options })
}

/** The API's startup migration while `DB_MIGRATE_ON_START` is true (src/server.ts): {@link runMigrations}, logged. */
export async function migrateOnStart(): Promise<MigrationReport> {
  const report = await runMigrations({ applicationName: "backend-migrate-on-start" })
  logger.info(
    {
      applied: report.applied,
      indexes: report.indexes.map(({ name, outcome, durationMs }) => ({ name, outcome, durationMs })),
      ms: report.durationMs,
    },
    "[DB] Migration completed"
  )
  return report
}

const parsed = new Map<string, Migration[]>()
const migrationsOf = (folder: string) => {
  const cached = parsed.get(folder)
  if (cached) return cached
  const migrations = readMigrations(folder)
  parsed.set(folder, migrations)
  return migrations
}

type CheckOptions = {
  /** The client to query, e.g. the API's pool (`DB.$client`); without one a short-lived connection is used. */
  client?: SQL
  migrationsFolder?: string
}

/** Whether the database has every migration of this build. Read-only: no lock, no migration. */
export async function checkSchemaCompatibility(options: CheckOptions = {}): Promise<SchemaCompatibility> {
  const migrations = migrationsOf(options.migrationsFolder ?? MIGRATIONS_FOLDER)
  if (options.client) return check(options.client, migrations)
  const client = new SQL({
    hostname: databaseConnection.host,
    port: databaseConnection.port,
    username: databaseConnection.user,
    password: databaseConnection.password,
    database: databaseConnection.database,
    tls: false,
    max: 1,
    connectionTimeout: 10,
    connection: { application_name: "backend-schema-check", statement_timeout: "10s", lock_timeout: "5s" },
  })
  try {
    return await check(client, migrations)
  } finally {
    await client.close()
  }
}

/**
 * The startup check: throws {@link SchemaIncompatibleError} when the database lacks a migration this build needs
 * (the pre-deploy migration has not run, or failed), so the new release never reports ready and the old one keeps
 * serving. A database ahead of this build (a newer release migrated it) passes: migrations are additive.
 * Once it passes it keeps passing, so a readiness probe may cache a success.
 */
export async function assertSchemaCompatible(options: CheckOptions = {}): Promise<SchemaCompatibility> {
  const compatibility = await checkSchemaCompatibility(options)
  if (!compatibility.compatible) throw new SchemaIncompatibleError(compatibility)
  return compatibility
}
