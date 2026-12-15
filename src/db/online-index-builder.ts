/**
 * The online pre-step: builds the registered indexes (src/db/online-indexes.ts) with CREATE INDEX CONCURRENTLY,
 * outside any transaction, before the migration batch adopts them. Writes to the table go on during the build.
 *
 * For each index whose migration is pending:
 * - no table yet (fresh install): skipped, the migration creates the index on the new, empty table;
 * - an index of that name with another definition, on another table, or not an index: refused, never touched;
 * - the exact index, valid and ready: kept;
 * - the exact index left invalid by an interrupted build: dropped with DROP INDEX CONCURRENTLY, as its own step, then
 *   built again; unless another session is building it right now, which is refused;
 * - otherwise built, within a lock budget (lock_timeout), with progress from pg_stat_progress_create_index, retried
 *   after a lock timeout or deadlock (each failed attempt's invalid index dropped first), and verified afterwards:
 *   same definition as `pg_get_indexdef` prints it, `indisvalid` and `indisready`.
 *
 * Every outcome is recorded in drizzle.__online_index_builds.
 */
import type { SQL } from "bun"
import type { MigrationLog, MigrationSessionSettings } from "./migrator"
import type { OnlineIndex } from "./online-indexes"
import { isRetryable, sqlState } from "./postgres-errors"

export type IndexBuildOptions = {
  /** Lock budget of each build and cleanup: the table lock, and the waits for older transactions. Default 30 s. */
  lockTimeout: string
  /** Bound on one build. Default 3 h. */
  statementTimeout: string
  /** Builds attempted after a lock timeout or deadlock. Default 3. */
  attempts: number
  /** Delay before the second attempt, growing linearly. Default 15 s. */
  retryDelayMs: number
  /** How often progress is read and logged. Default 10 s. */
  progressIntervalMs: number
}

export const INDEX_BUILD_DEFAULTS: IndexBuildOptions = {
  lockTimeout: "30s",
  statementTimeout: "3h",
  attempts: 3,
  retryDelayMs: 15_000,
  progressIntervalMs: 10_000,
}

export type IndexProgress = {
  /** Milliseconds since the attempt started. */
  atMs: number
  attempt: number
  phase: string
  blocksDone: number
  blocksTotal: number
  tuplesDone: number
  tuplesTotal: number
  lockersDone: number
  lockersTotal: number
  /** The session the build waits for, in a "waiting for ..." phase. */
  waitingFor: { pid: number; state: string | null; xactStart: string | null; application: string | null } | null
}

export type IndexBuildReport = {
  name: string
  table: string
  migration: string
  outcome: "built" | "kept" | "skipped"
  reason?: string
  /** The definition as `pg_get_indexdef` prints it; null when skipped. */
  definition: string | null
  attempts: number
  /** Invalid builds dropped. */
  cleaned: number
  durationMs: number
  progress: IndexProgress[]
}

export class UnexpectedIndexError extends Error {
  constructor(index: OnlineIndex, found: string | null, expected: string) {
    super(
      `${index.name} exists but is not the index the migration ${index.migration} expects: refusing to touch it.\n` +
        `  found:    ${found ?? "(not an index of this table)"}\n  expected: ${expected}`
    )
    this.name = "UnexpectedIndexError"
  }
}

export class IndexBuildInProgressError extends Error {
  constructor(index: OnlineIndex, pid: number) {
    super(`${index.name} is being built by another session (pid ${pid}): wait for it, or cancel it, and run again`)
    this.name = "IndexBuildInProgressError"
  }
}

export class IndexVerificationError extends Error {
  constructor(index: OnlineIndex, state: IndexState) {
    super(
      `${index.name} is not usable after its build: definition ${state.definition ?? "(missing)"}, ` +
        `indisvalid ${state.valid}, indisready ${state.ready}; expected ${state.expected}`
    )
    this.name = "IndexVerificationError"
  }
}

type IndexState = {
  tableExists: boolean
  expected: string
  createStatement: string
  dropStatement: string
  indexOid: number | null
  isIndex: boolean
  onTable: boolean
  valid: boolean
  ready: boolean
  definition: string | null
  buildingPid: number | null
}

// Identifiers are quoted by the server (format %I), as pg_get_indexdef quotes them.
const INSPECT = `
  SELECT tc.oid IS NOT NULL AS table_exists,
         CASE WHEN tc.oid IS NOT NULL
           THEN format('CREATE INDEX %I ON %I.%I USING ', $1::text, tn.nspname, tc.relname) || $3::text END AS expected,
         CASE WHEN tc.oid IS NOT NULL
           THEN format('CREATE INDEX CONCURRENTLY %I ON %I.%I USING ', $1::text, tn.nspname, tc.relname) || $3::text
         END AS create_statement,
         CASE WHEN tc.oid IS NOT NULL THEN format('DROP INDEX CONCURRENTLY %I.%I', tn.nspname, $1::text) END
           AS drop_statement,
         ic.oid::bigint AS index_oid,
         coalesce(ic.relkind IN ('i', 'I'), false) AS is_index,
         coalesce(i.indrelid = t.oid, false) AS on_table,
         coalesce(i.indisvalid, false) AS valid,
         coalesce(i.indisready, false) AS ready,
         CASE WHEN ic.relkind IN ('i', 'I') THEN pg_get_indexdef(ic.oid) END AS definition,
         (SELECT p.pid FROM pg_stat_progress_create_index p WHERE p.index_relid = ic.oid AND ic.oid IS NOT NULL
           LIMIT 1) AS building_pid
    FROM (SELECT to_regclass(quote_ident($2::text)) AS oid) t
    LEFT JOIN pg_class tc ON tc.oid = t.oid
    LEFT JOIN pg_namespace tn ON tn.oid = tc.relnamespace
    LEFT JOIN pg_class ic ON ic.relnamespace = tc.relnamespace AND ic.relname = $1::text
    LEFT JOIN pg_index i ON i.indexrelid = ic.oid`

async function inspect(client: SQL, index: OnlineIndex): Promise<IndexState> {
  const [row] = await client.unsafe(INSPECT, [index.name, index.table, index.using])
  return {
    tableExists: row.table_exists,
    expected: row.expected,
    createStatement: row.create_statement,
    dropStatement: row.drop_statement,
    indexOid: row.index_oid === null ? null : Number(row.index_oid),
    isIndex: row.is_index,
    onTable: row.on_table,
    valid: row.valid,
    ready: row.ready,
    definition: row.definition,
    buildingPid: row.building_pid === null ? null : Number(row.building_pid),
  }
}

const isExact = (state: IndexState) => state.isIndex && state.onTable && state.definition === state.expected

const PROGRESS = `
  SELECT p.phase, p.blocks_done, p.blocks_total, p.tuples_done, p.tuples_total, p.lockers_done, p.lockers_total,
         nullif(p.current_locker_pid, 0) AS locker_pid, a.state AS locker_state, a.xact_start::text AS locker_xact_start,
         a.application_name AS locker_application
    FROM pg_stat_progress_create_index p
    LEFT JOIN pg_stat_activity a ON a.pid = nullif(p.current_locker_pid, 0)
   WHERE p.pid = $1`

/** Reads the build's progress from a second session until stopped. */
function watchProgress(
  open: () => SQL,
  pid: number,
  index: OnlineIndex,
  attempt: number,
  intervalMs: number,
  log: MigrationLog,
  samples: IndexProgress[]
) {
  const started = performance.now()
  let stopped = false
  let wake: () => void = () => {}
  let client: SQL | null = null
  const loop = (async () => {
    while (!stopped) {
      await new Promise<void>((resolve) => {
        wake = resolve
        setTimeout(resolve, intervalMs)
      })
      if (stopped) break
      try {
        client ??= open()
        const [row] = await client.unsafe(PROGRESS, [pid])
        if (!row || stopped) continue
        const sample: IndexProgress = {
          atMs: Math.round(performance.now() - started),
          attempt,
          phase: row.phase,
          blocksDone: Number(row.blocks_done),
          blocksTotal: Number(row.blocks_total),
          tuplesDone: Number(row.tuples_done),
          tuplesTotal: Number(row.tuples_total),
          lockersDone: Number(row.lockers_done),
          lockersTotal: Number(row.lockers_total),
          waitingFor:
            row.locker_pid === null
              ? null
              : {
                  pid: Number(row.locker_pid),
                  state: row.locker_state,
                  xactStart: row.locker_xact_start,
                  application: row.locker_application,
                },
        }
        samples.push(sample)
        const done = sample.blocksTotal > 0 ? sample.blocksDone / sample.blocksTotal : null
        const tuples = sample.tuplesTotal > 0 ? sample.tuplesDone / sample.tuplesTotal : null
        const share = done ?? tuples
        log.info(
          { index: index.name, ...sample },
          `[DB] ${index.name}: ${sample.phase}${share === null ? "" : ` ${Math.round(share * 100)}%`}`
        )
      } catch (error) {
        log.warn({ err: error, index: index.name }, "[DB] Could not read the index build's progress")
      }
    }
  })()
  return async () => {
    stopped = true
    wake()
    await loop
    await client?.close()
  }
}

const TRACKING = `"drizzle"."__online_index_builds"`

async function track(
  client: SQL,
  index: OnlineIndex,
  outcome: "built" | "kept" | "cleaned" | "failed",
  attempt: number,
  definition: string,
  startedAt: Date,
  error?: unknown
) {
  await client.unsafe(
    `INSERT INTO ${TRACKING} (index_name, migration, definition, outcome, attempt, started_at, error)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      index.name,
      index.migration,
      definition,
      outcome,
      attempt,
      startedAt.toISOString(),
      error === undefined ? null : String((error as Error).message ?? error).slice(0, 2000),
    ]
  )
}

async function setBudgets(client: SQL, statementTimeout: string, lockTimeout: string) {
  await client.unsafe(`SELECT set_config('statement_timeout', $1, false), set_config('lock_timeout', $2, false)`, [
    statementTimeout,
    lockTimeout,
  ])
}

type BuildContext = IndexBuildOptions & {
  session: MigrationSessionSettings
  log: MigrationLog
  openMonitor: () => SQL
}

/** Drops our own invalid build, in its own statement, within the lock budget. */
async function cleanup(client: SQL, index: OnlineIndex, state: IndexState, context: BuildContext, attempt: number) {
  const startedAt = new Date()
  context.log.warn({ index: index.name, definition: state.definition }, "[DB] Dropping an invalid build of the index")
  await client.unsafe(state.dropStatement)
  await track(client, index, "cleaned", attempt, state.expected, startedAt)
}

async function buildOne(client: SQL, index: OnlineIndex, context: BuildContext): Promise<IndexBuildReport> {
  const started = performance.now()
  const report: IndexBuildReport = {
    name: index.name,
    table: index.table,
    migration: index.migration,
    outcome: "skipped",
    definition: null,
    attempts: 0,
    cleaned: 0,
    durationMs: 0,
    progress: [],
  }
  const finish = (outcome: IndexBuildReport["outcome"], definition: string | null, reason?: string) => ({
    ...report,
    outcome,
    definition,
    reason,
    durationMs: Math.round(performance.now() - started),
  })
  const [{ pid }] = await client.unsafe("SELECT pg_backend_pid() AS pid")

  for (;;) {
    const state = await inspect(client, index)
    if (!state.tableExists) return finish("skipped", null, "no table yet: the migration creates the index")
    if (state.indexOid !== null) {
      if (!isExact(state)) throw new UnexpectedIndexError(index, state.definition, state.expected)
      if (state.valid && state.ready) {
        await track(client, index, "kept", report.attempts, state.expected, new Date())
        context.log.info({ index: index.name }, "[DB] The index was already built: kept")
        return finish("kept", state.definition, "already built")
      }
      if (state.buildingPid !== null) throw new IndexBuildInProgressError(index, state.buildingPid)
    }

    // One attempt: drop the invalid build left before, if any, then build. Both wait for older transactions within
    // the lock budget, so either may give up and be retried.
    report.attempts++
    const attempt = report.attempts
    const startedAt = new Date()
    let stop: (() => Promise<void>) | null = null
    try {
      if (state.indexOid !== null) {
        await cleanup(client, index, state, context, attempt)
        report.cleaned++
      }
      context.log.info(
        { index: index.name, attempt, lockTimeout: context.lockTimeout, statement: state.createStatement },
        "[DB] Building the index concurrently"
      )
      stop = watchProgress(
        context.openMonitor,
        Number(pid),
        index,
        attempt,
        context.progressIntervalMs,
        context.log,
        report.progress
      )
      await client.unsafe(state.createStatement)
    } catch (error) {
      await stop?.()
      if (sqlState(error) === "42703") {
        // undefined_column: a pending migration adds the columns, so the migration builds the index itself.
        return finish("skipped", null, "a pending migration adds its columns: the migration creates the index")
      }
      await track(client, index, "failed", attempt, state.expected, startedAt, error)
      if (isRetryable(error) && attempt < context.attempts) {
        context.log.warn(
          { err: error, index: index.name, attempt, attempts: context.attempts, sqlState: sqlState(error) },
          "[DB] The index build gave up on a lock; its invalid index is dropped and the build retried"
        )
        await Bun.sleep(context.retryDelayMs * attempt)
        continue // The next attempt drops the invalid index this one left.
      }
      // Leave no invalid index behind: writes would keep maintaining it. Best effort; the next run retries.
      try {
        const left = await inspect(client, index)
        if (left.indexOid !== null && isExact(left) && !(left.valid && left.ready) && left.buildingPid === null) {
          await cleanup(client, index, left, context, attempt)
        }
      } catch (cleanupError) {
        context.log.warn(
          { err: cleanupError, index: index.name },
          `[DB] Could not drop the invalid index: run ${state.dropStatement}`
        )
      }
      throw error
    }
    await stop?.()
    const built = await inspect(client, index)
    if (!isExact(built) || !built.valid || !built.ready) throw new IndexVerificationError(index, built)
    await track(client, index, "built", attempt, built.expected, startedAt)
    const result = finish("built", built.definition)
    context.log.info({ index: index.name, attempt, ms: result.durationMs }, "[DB] Index built concurrently")
    return result
  }
}

/**
 * Runs the online pre-step for `indexes` on `client`, a session outside any transaction that holds the migration
 * lock. Restores the session's own budgets afterwards.
 */
export async function buildOnlineIndexes(
  client: SQL,
  indexes: readonly OnlineIndex[],
  options: Partial<IndexBuildOptions> & Omit<BuildContext, keyof IndexBuildOptions>
): Promise<IndexBuildReport[]> {
  if (indexes.length === 0) return []
  const context: BuildContext = { ...INDEX_BUILD_DEFAULTS, ...options }
  await client.unsafe(`CREATE SCHEMA IF NOT EXISTS "drizzle"`)
  await client.unsafe(
    `CREATE TABLE IF NOT EXISTS ${TRACKING} (
       id serial PRIMARY KEY,
       index_name text NOT NULL,
       migration text NOT NULL,
       definition text NOT NULL,
       outcome text NOT NULL,
       attempt integer NOT NULL,
       started_at timestamptz NOT NULL,
       finished_at timestamptz NOT NULL DEFAULT now(),
       error text
     )`
  )
  const reports: IndexBuildReport[] = []
  try {
    await setBudgets(client, context.statementTimeout, context.lockTimeout)
    for (const index of indexes) reports.push(await buildOne(client, index, context))
  } finally {
    await setBudgets(client, context.session.statementTimeout, context.session.lockTimeout)
  }
  return reports
}
