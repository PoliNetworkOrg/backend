/**
 * The migration runner: applies drizzle/ once, serialized between pods and jobs, on a session of its own.
 *
 * It keeps Drizzle's bookkeeping exactly (drizzle.__drizzle_migrations: the file's sha256 and its journal `when`; a
 * migration is pending when its `when` is later than the newest recorded one; all pending migrations run in one
 * transaction), so `drizzle-kit migrate` and `migrate()` from drizzle-orm stay interchangeable with it. What it adds:
 *
 * - a session-level advisory lock ({@link MIGRATION_LOCK_KEY}), so two runners never migrate at once: the second waits,
 *   then finds nothing pending;
 * - timeouts for the migration session only ({@link MIGRATION_SESSION_DEFAULTS}), restored after every migration, so
 *   one migration's `SET LOCAL` (0019 sets a 5 s statement_timeout) no longer reaches the migrations after it;
 * - retries of the whole batch when it gives up on a lock (lock_timeout, deadlock): it rolls back and nothing changes;
 * - the online pre-step ({@link buildOnlineIndexes}) before the batch, for the indexes of pending migrations;
 * - {@link checkSchemaCompatibility}, a read-only check that the database has every migration this build needs.
 *
 * This module reads no environment: src/db/migrations.ts binds it to the backend's settings.
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { SQL } from "bun"
import { readMigrationFiles } from "drizzle-orm/migrator"
import { buildOnlineIndexes, type IndexBuildOptions, type IndexBuildReport } from "./online-index-builder"
import { ONLINE_INDEXES, type OnlineIndex } from "./online-indexes"
import { isRetryable, sqlState } from "./postgres-errors"

export type DatabaseConnection = { host: string; port: number; user: string; password: string; database: string }

/** pino's signature, so the backend's logger fits. */
export type MigrationLog = {
  info: (details: object, message: string) => void
  warn: (details: object, message: string) => void
}
const SILENT: MigrationLog = { info: () => {}, warn: () => {} }

export const MIGRATIONS_FOLDER = "./drizzle"
const MIGRATIONS_TABLE = `"drizzle"."__drizzle_migrations"`

/**
 * Session settings of the runner's own connection. The API's pool never gets them.
 * - `statementTimeout` bounds each statement of a migration: room for a backfill, a stop for a runaway one.
 * - `lockTimeout` is the lock budget: how long a migration may queue for a table lock. While it queues, every later
 *   query on that table queues behind it, so a busy table fails the attempt instead, and the batch is retried.
 */
export type MigrationSessionSettings = { statementTimeout: string; lockTimeout: string }
export const MIGRATION_SESSION_DEFAULTS: MigrationSessionSettings = { statementTimeout: "15min", lockTimeout: "5s" }

/**
 * The advisory lock every runner holds while it builds indexes or migrates ("PNMIG"). It is per database. Find its
 * holder with: SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND classid = 80 AND objid = 1313687879.
 */
export const MIGRATION_LOCK_KEY = 344_654_325_063
const LOCK_CLASSID = Math.floor(MIGRATION_LOCK_KEY / 2 ** 32)
const LOCK_OBJID = MIGRATION_LOCK_KEY % 2 ** 32

export type Migration = { tag: string; when: number; hash: string; sql: string[] }

/** The migrations of `folder` in journal order, read as Drizzle reads them (same statements, same hash). */
export function readMigrations(folder = MIGRATIONS_FOLDER): Migration[] {
  const files = readMigrationFiles({ migrationsFolder: folder })
  const journal: { entries: { tag: string }[] } = JSON.parse(
    readFileSync(join(folder, "meta", "_journal.json"), "utf8")
  )
  return files.map((file, at) => ({
    tag: journal.entries[at]?.tag ?? `#${at}`,
    when: file.folderMillis,
    hash: file.hash,
    sql: file.sql,
  }))
}

export type SchemaCompatibility = {
  /** Whether the database has every migration of this build. Only then may this build serve. */
  compatible: boolean
  /** The newest migration the database recorded, null when it never migrated. `tag` is null if this build lacks it. */
  database: { when: number; tag: string | null } | null
  /** The newest migration of this build. */
  build: { when: number; tag: string } | null
  /** Tags of this build's migrations the database lacks, in order. */
  pending: string[]
  /** The database has a migration newer than this build's: a newer release migrated it (e.g. after a rollback). */
  ahead: boolean
}

/** Compares the database's applied migrations with `migrations`. Read-only: it takes no lock and migrates nothing. */
export async function checkSchemaCompatibility(
  client: SQL,
  migrations: Migration[] = readMigrations()
): Promise<SchemaCompatibility> {
  const [{ present }] = await client.unsafe(`SELECT to_regclass('${MIGRATIONS_TABLE}') IS NOT NULL AS present`)
  let last: number | null = null
  if (present) {
    const [row] = await client.unsafe(`SELECT created_at FROM ${MIGRATIONS_TABLE} ORDER BY created_at DESC LIMIT 1`)
    if (row && row.created_at !== null) last = Number(row.created_at)
  }
  const pending = migrations.filter((migration) => last === null || last < migration.when).map(({ tag }) => tag)
  const newest = migrations.at(-1)
  return {
    compatible: pending.length === 0,
    database: last === null ? null : { when: last, tag: migrations.find(({ when }) => when === last)?.tag ?? null },
    build: newest ? { when: newest.when, tag: newest.tag } : null,
    pending,
    ahead: last !== null && newest !== undefined && last > newest.when,
  }
}

export class SchemaIncompatibleError extends Error {
  constructor(readonly compatibility: SchemaCompatibility) {
    const { pending } = compatibility
    super(
      `The database lacks ${pending.length} migration(s) this build needs (${pending.slice(0, 5).join(", ")}` +
        `${pending.length > 5 ? ", ..." : ""}): run the pre-deploy migration (bun run db:deploy) first`
    )
    this.name = "SchemaIncompatibleError"
  }
}

/** Throws {@link SchemaIncompatibleError} unless the database has every migration of `migrations`. */
export async function assertSchemaCompatible(client: SQL, migrations: Migration[] = readMigrations()) {
  const compatibility = await checkSchemaCompatibility(client, migrations)
  if (!compatibility.compatible) throw new SchemaIncompatibleError(compatibility)
  return compatibility
}

export class MigrationLockTimeoutError extends Error {
  constructor(
    readonly waitedMs: number,
    readonly holders: unknown[]
  ) {
    super(`Another migration runner held the migration lock for ${Math.round(waitedMs / 1000)} s`)
    this.name = "MigrationLockTimeoutError"
  }
}

/** A one-connection client with the migration session's settings, kept open (an advisory lock lives on it). */
export function openMigrationSession(
  connection: DatabaseConnection,
  settings: MigrationSessionSettings,
  applicationName = "backend-migrate"
) {
  return new SQL({
    hostname: connection.host,
    port: connection.port,
    username: connection.user,
    password: connection.password,
    database: connection.database,
    tls: false,
    max: 1,
    idleTimeout: 0,
    maxLifetime: 0,
    connectionTimeout: 30,
    connection: {
      application_name: applicationName,
      statement_timeout: settings.statementTimeout,
      lock_timeout: settings.lockTimeout,
    },
  })
}

const LOCK_HOLDERS = `
  SELECT a.pid, a.application_name, a.client_addr::text AS client, a.backend_start, a.state
    FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
   WHERE l.locktype = 'advisory' AND l.granted AND l.classid = ${LOCK_CLASSID} AND l.objid = ${LOCK_OBJID}
     AND l.objsubid = 1 AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())`

/** Takes the migration lock on `session`, waiting up to `waitMs` for another runner. Returns how long it waited. */
export async function acquireMigrationLock(session: SQL, waitMs: number, log: MigrationLog = SILENT, pollMs = 1000) {
  const started = performance.now()
  let reported = false
  for (;;) {
    const [{ locked }] = await session.unsafe(`SELECT pg_try_advisory_lock(${MIGRATION_LOCK_KEY}) AS locked`)
    if (locked) return performance.now() - started
    const waited = performance.now() - started
    const holders = await session.unsafe(LOCK_HOLDERS)
    if (waited >= waitMs) throw new MigrationLockTimeoutError(waited, [...holders])
    if (!reported) log.info({ holders: [...holders] }, "[DB] Waiting for another migration runner to finish")
    reported = true
    await Bun.sleep(Math.min(pollMs, waitMs - waited))
  }
}

async function assertLockHeld(client: SQL) {
  const [{ held }] = await client.unsafe(
    `SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid = pg_backend_pid()
       AND classid = ${LOCK_CLASSID} AND objid = ${LOCK_OBJID} AND objsubid = 1) AS held`
  )
  if (!held) throw new Error("The migration session lost its advisory lock (its connection was replaced)")
}

/** Applies the pending migrations in one transaction, as Drizzle does. Returns their tags. */
async function applyPending(
  session: SQL,
  migrations: Migration[],
  settings: MigrationSessionSettings,
  log: MigrationLog
): Promise<string[]> {
  // The same objects drizzle-orm's migrate() creates (pg-core/dialect.js).
  await session.unsafe(`CREATE SCHEMA IF NOT EXISTS "drizzle"`)
  await session.unsafe(
    `CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)`
  )
  return session.begin(async (tx) => {
    await assertLockHeld(tx)
    const [last] = await tx.unsafe(`SELECT created_at FROM ${MIGRATIONS_TABLE} ORDER BY created_at DESC LIMIT 1`)
    const lastWhen = last ? Number(last.created_at) : null
    const applied: string[] = []
    for (const migration of migrations) {
      if (lastWhen !== null && lastWhen >= migration.when) continue
      const started = performance.now()
      // Statement by statement, through the simple protocol, exactly as drizzle-orm's bun-sql session runs them.
      for (const statement of migration.sql) await tx.unsafe(statement, [])
      await tx.unsafe(`INSERT INTO ${MIGRATIONS_TABLE} ("hash", "created_at") VALUES ($1, $2::bigint)`, [
        migration.hash,
        migration.when,
      ])
      // A migration's SET LOCAL would last until the batch commits: give the next migration the session's budgets.
      await tx.unsafe(`SELECT set_config('statement_timeout', $1, true), set_config('lock_timeout', $2, true)`, [
        settings.statementTimeout,
        settings.lockTimeout,
      ])
      applied.push(migration.tag)
      log.info({ migration: migration.tag, ms: Math.round(performance.now() - started) }, "[DB] Migration applied")
    }
    return applied
  })
}

export type RunMigrationsOptions = {
  migrationsFolder?: string
  /** Settings of the runner's session; the defaults are {@link MIGRATION_SESSION_DEFAULTS}. */
  session?: Partial<MigrationSessionSettings>
  /** How long to wait for another runner's lock. Default 10 minutes. */
  lockWaitMs?: number
  /** Attempts of the migration batch when it gives up on a lock. Default 4. */
  attempts?: number
  /** Delay before the second attempt, growing linearly. Default 5 s. */
  retryDelayMs?: number
  /** Indexes to build online before the batch, when their migration is pending. Default {@link ONLINE_INDEXES}. */
  onlineIndexes?: readonly OnlineIndex[]
  indexBuild?: Partial<IndexBuildOptions>
  /** Only build the online indexes; leave the migrations pending. */
  indexesOnly?: boolean
  /** application_name of the session, as pg_stat_activity shows it. */
  applicationName?: string
  log?: MigrationLog
}

export type MigrationReport = {
  /** Tags applied by this run, in order. Empty when another runner, or an earlier run, applied them. */
  applied: string[]
  /** Attempts of the migration batch (0 when nothing was pending). */
  attempts: number
  indexes: IndexBuildReport[]
  compatibility: SchemaCompatibility
  lockWaitMs: number
  durationMs: number
}

/**
 * Builds the pending migrations' online indexes, then applies the pending migrations, holding the migration lock.
 * A failed batch rolls back whole: the database stays on the previous release's schema, which keeps serving.
 */
export async function runMigrations(
  connection: DatabaseConnection,
  options: RunMigrationsOptions = {}
): Promise<MigrationReport> {
  const settings = { ...MIGRATION_SESSION_DEFAULTS, ...options.session }
  const log = options.log ?? SILENT
  const attempts = Math.max(1, options.attempts ?? 4)
  const retryDelayMs = options.retryDelayMs ?? 5000
  const applicationName = options.applicationName ?? "backend-migrate"
  const migrations = readMigrations(options.migrationsFolder)
  const started = performance.now()
  const session = openMigrationSession(connection, settings, applicationName)
  try {
    // A runner killed mid-statement (its pod evicted) should not leave its backend building an index, or holding the
    // lock, until the statement ends: PostgreSQL 14+ then checks the client every 5 s and cancels it.
    await session.unsafe(
      `SELECT set_config('client_connection_check_interval', '5s', false)
        WHERE current_setting('server_version_num')::int >= 140000`
    )
    const lockWaitMs = await acquireMigrationLock(session, options.lockWaitMs ?? 10 * 60_000, log)
    try {
      const before = await checkSchemaCompatibility(session, migrations)
      const owned = (options.onlineIndexes ?? ONLINE_INDEXES).filter(({ migration }) =>
        before.pending.includes(migration)
      )
      const indexes = await buildOnlineIndexes(session, owned, {
        ...options.indexBuild,
        session: settings,
        log,
        openMonitor: () => openMigrationSession(connection, settings, `${applicationName}-progress`),
      })
      let applied: string[] = []
      let attempt = 0
      while (!options.indexesOnly && before.pending.length > 0) {
        attempt++
        try {
          await assertLockHeld(session)
          applied = await applyPending(session, migrations, settings, log)
          break
        } catch (error) {
          if (!isRetryable(error) || attempt >= attempts) throw error
          log.warn(
            { err: error, attempt, attempts, sqlState: sqlState(error) },
            "[DB] The migration batch gave up on a lock and rolled back; retrying"
          )
          await Bun.sleep(retryDelayMs * attempt)
        }
      }
      const compatibility = await checkSchemaCompatibility(session, migrations)
      if (!options.indexesOnly && !compatibility.compatible) throw new SchemaIncompatibleError(compatibility)
      return {
        applied,
        attempts: attempt,
        indexes,
        compatibility,
        lockWaitMs: Math.round(lockWaitMs),
        durationMs: Math.round(performance.now() - started),
      }
    } finally {
      await session.unsafe(`SELECT pg_advisory_unlock(${MIGRATION_LOCK_KEY})`).catch(() => undefined)
    }
  } finally {
    await session.close()
  }
}
