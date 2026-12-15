/**
 * Rebuilds the prepared group search text (./prepared-search.ts) with `common_group_search_refresh()`
 * (drizzle/0076_group_search_prepared.sql): in full, from one REPEATABLE READ snapshot, one worker at a time across
 * every backend process. The process wiring (src/cron.ts) calls `groupSearchRefresher.tick()` every few seconds.
 */
import { sql } from "drizzle-orm"
import { DB } from "@/db"
import { GROUP_SEARCH_FORMAT_VERSION } from "@/db/schema/common/group-search"
import { env } from "@/env"
import { logger } from "@/logger"
import { type PreparedTextState, readPreparedText, sqlState } from "./prepared-search"

type Db = Pick<typeof DB, "execute" | "transaction">

export type RefreshResult = PreparedTextState & {
  /**
   * `refreshed`: rebuilt. `clean`: nothing to rebuild. `busy`: another worker is refreshing. `conflict`: every attempt
   * met a concurrent refresh or a deadlock. The state fields are read after the attempt.
   */
  status: "refreshed" | "clean" | "busy" | "conflict"
  attempts: number
  durationMs: number
  /** When refreshed: the rows built, and the invalidations its snapshot saw and cleared. */
  built?: number
  cleared?: number
}

export type RefreshOptions = {
  db?: Db
  /** Rebuild even when the prepared text is ready. */
  force?: boolean
  /** Attempts on a serialization failure or a deadlock, the first included. */
  maxAttempts?: number
  retryDelayMs?: number
}

const RETRYABLE = new Set(["40001", "40P01"])

type RefreshRow = { result: { status: "refreshed" | "busy"; rows?: number; invalidations?: number } }

/**
 * One refresh, if the prepared text is not ready (or `force`). It never throws for contention: a concurrent worker
 * gives `busy`, and serialization failures are retried up to `maxAttempts`, then give `conflict`. Other errors (the
 * database is down) are thrown; prepared reads then keep falling back to the live query by themselves.
 */
export async function refreshOnce(options: RefreshOptions = {}): Promise<RefreshResult> {
  const db = options.db ?? DB
  const maxAttempts = options.maxAttempts ?? 3
  const retryDelayMs = options.retryDelayMs ?? 50
  const started = performance.now()
  const done = async (fields: Pick<RefreshResult, "status" | "attempts" | "built" | "cleared">) => ({
    ...fields,
    ...(await readPreparedText(db)),
    durationMs: Math.round((performance.now() - started) * 10) / 10,
  })

  if (!options.force) {
    const [{ ready }] = (await db.execute(
      sql`SELECT common_group_search_ready(${GROUP_SEARCH_FORMAT_VERSION}) AS ready`
    )) as unknown as [{ ready: boolean }]
    if (ready) return done({ status: "clean", attempts: 0 })
  }
  for (let attempt = 1; ; attempt++) {
    try {
      const { result } = await db.transaction(
        async (tx) => {
          const [row] = (await tx.execute(
            sql`SELECT common_group_search_refresh() AS result`
          )) as unknown as RefreshRow[]
          return row
        },
        { isolationLevel: "repeatable read" }
      )
      if (result.status === "busy") return done({ status: "busy", attempts: attempt })
      return done({ status: "refreshed", attempts: attempt, built: result.rows, cleared: result.invalidations })
    } catch (error) {
      const code = sqlState(error)
      if (!code || !RETRYABLE.has(code)) throw error
      if (attempt >= maxAttempts) return done({ status: "conflict", attempts: attempt })
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs * attempt * (0.5 + Math.random())))
    }
  }
}

export type RefreshTick =
  | RefreshResult
  | { status: "disabled" }
  /** A tick still running, or the wait after a refresh or a failure. */
  | { status: "running" }
  | { status: "waiting"; retryInMs: number }
  | { status: "failed"; failures: number; retryInMs: number }

export type RefresherOptions = {
  /** `GROUP_SEARCH_REFRESH=on` unless given. */
  enabled?: boolean
  /** The least time between two refreshes, and the first wait after a failure. */
  minIntervalMs?: number
  /** The longest wait after failures, which double it each time. */
  maxBackoffMs?: number
  refresh?: () => Promise<RefreshResult>
  now?: () => number
}

/**
 * A scheduler-ready refresher: call `tick()` as often as wanted (every 5 seconds or so). It never throws, never overlaps
 * itself, checks readiness at most once a tick, refreshes at most once every `minIntervalMs`, and backs off after
 * failures up to `maxBackoffMs`.
 */
export function createGroupSearchRefresher(options: RefresherOptions = {}) {
  const enabled = options.enabled ?? env.GROUP_SEARCH_REFRESH === "on"
  const minIntervalMs = options.minIntervalMs ?? 5_000
  const maxBackoffMs = options.maxBackoffMs ?? 5 * 60_000
  const refresh = options.refresh ?? (() => refreshOnce())
  const now = options.now ?? Date.now
  let running = false
  let notBefore = 0
  let failures = 0
  let last: RefreshTick | undefined
  const backOff = () => {
    failures++
    const retryInMs = Math.min(maxBackoffMs, minIntervalMs * 2 ** (failures - 1))
    notBefore = now() + retryInMs
    return retryInMs
  }

  async function tick(): Promise<RefreshTick> {
    if (!enabled) return { status: "disabled" }
    if (running) return { status: "running" }
    if (now() < notBefore) return { status: "waiting", retryInMs: notBefore - now() }
    running = true
    let ticked: RefreshTick
    try {
      const result = await refresh()
      if (result.status === "conflict") {
        const retryInMs = backOff()
        logger.warn(
          { attempts: result.attempts, retryInMs },
          "[groups] prepared search refresh met concurrent refreshes"
        )
      } else {
        failures = 0
        if (result.status !== "clean") notBefore = now() + minIntervalMs
      }
      if (result.status === "refreshed")
        logger.debug(
          { built: result.built, cleared: result.cleared, durationMs: result.durationMs, backlog: result.backlog },
          "[groups] prepared search refreshed"
        )
      ticked = result
    } catch (error) {
      const retryInMs = backOff()
      // Searches keep using the live query: the invalidations stay, so the prepared text stays not ready.
      logger.error({ err: error, failures, retryInMs }, "[groups] prepared search refresh failed")
      ticked = { status: "failed", failures, retryInMs }
    } finally {
      running = false
    }
    last = ticked
    return ticked
  }

  return {
    tick,
    status: () => ({ enabled, running, failures, notBefore: notBefore || null, last: last ?? null }),
  }
}

/** The process's refresher, for the scheduler in src/cron.ts. */
export const groupSearchRefresher = createGroupSearchRefresher()
