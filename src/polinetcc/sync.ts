/**
 * Keeps the links of a namespace on polinet.cc in step with the database: the groups' (`src/groups/short-links.ts`) and
 * the blog's (`src/posts/short-links.ts`).
 *
 * What is left to do is never queued: a code is pending when the link it should have there differs from the last one
 * pushed. So whatever fails, or changes meanwhile, is found again by the next run.
 */
import { sql } from "drizzle-orm"
import type { DB } from "@/db"
import type { logger as defaultLogger } from "@/logger"
import { recordJobAge } from "@/telemetry"
import { type PolinetccClient, PolinetccError } from "./types"

/** Links in one request, so that a slow shortener still takes a long list a piece at a time. */
const BATCH = 500
/** How long links may stay pending before it is worth an alert. */
const ALERT_MS = 60 * 60 * 1000
/** What is stored as pushed while nobody knows what the shortener has: a write was sent, its result not yet recorded. */
export const UNKNOWN = ""

/** A code, the link it should have (null for none) and the last one pushed (null for none, or {@link UNKNOWN}). */
export type SyncedLink = { code: string; tags: string[]; target: string | null; synced: string | null }
export type LinkMark = Pick<SyncedLink, "code" | "target">

/** The codes of a namespace, as the database has them. */
export type LinkStore = {
  /** Runs before each read, one process at a time. */
  prepare?(): Promise<void>
  /** Every code ever given. */
  all(): Promise<SyncedLink[]>
  /** The codes whose link differs from the last one pushed. */
  pending(): Promise<SyncedLink[]>
  countPending(): Promise<number>
  /** Records what the shortener has now. A link that changed since it was read is pending again by itself. */
  mark(marks: readonly LinkMark[]): Promise<void>
  /**
   * Stores {@link UNKNOWN}, before each write to the shortener. If its answer or its mark is lost, the shortener may have
   * the new link: the code must stay pending also when its link goes back to the one of before.
   */
  forget(codes: readonly string[]): Promise<void>
}

export type LinkRun = {
  /** Links created or given another target. */
  pushed: number
  removed: number
  /** Links still to push or remove after the run, also when it failed. */
  pending: number
  /** What stopped the run; the next one goes on from there. */
  error: unknown
}

export type LinkSyncOptions = {
  client: PolinetccClient | null
  db: typeof DB
  store: LinkStore
  /** Names the lock that processes share and the queue in `pn_job_oldest_age_seconds`. */
  queue: string
  /** Starts every log line. */
  label: string
  /**
   * The most links with a code this database never gave that the nightly run deletes. Codes are never deleted here, so
   * more of them than a person adds by hand mean that the database lost some, such as after restoring an old backup.
   */
  maxStrangers: number
  logger: Pick<typeof defaultLogger, "info" | "warn" | "error">
  now: () => number
}

export function createLinkSync({ client, db, store, queue, label, maxStrangers, logger, now }: LinkSyncOptions) {
  let pendingSince: number | null = null
  let alertedAt: number | null = null
  let last: Promise<unknown> = Promise.resolve()
  let pushing = false
  let pushAgain = false

  /**
   * One run at a time, across processes too: two at once could reach the shortener in the wrong order and leave an old
   * link there, marked as the new one. The transaction only holds the lock. `work` writes outside it, so that no code
   * stays locked while the shortener is slow: deleting its group or post would wait for it.
   */
  function exclusive(work: () => Promise<void>): Promise<void> {
    const run = last.then(() =>
      db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${queue}))`)
        await store.prepare?.()
        await work()
      })
    )
    last = run.catch(() => {})
    return run
  }

  const entry = ({ code, tags, target }: SyncedLink & { target: string }) => ({ code, url: target, tags })
  const hasTarget = (row: SyncedLink): row is SyncedLink & { target: string } => row.target !== null
  const forget = (rows: readonly SyncedLink[]) => store.forget(rows.map(({ code }) => code))

  async function removeEach(client: PolinetccClient, rows: readonly SyncedLink[], done: LinkRun, signal?: AbortSignal) {
    for (const row of rows) {
      signal?.throwIfAborted()
      await forget([row])
      await client.remove(row.code, { signal })
      await store.mark([{ code: row.code, target: null }])
      done.removed++
    }
  }

  async function push(client: PolinetccClient, done: LinkRun, signal?: AbortSignal) {
    const rows = await store.pending()
    const wanted = rows.filter(hasTarget)
    for (let start = 0; start < wanted.length; start += BATCH) {
      signal?.throwIfAborted()
      const batch = wanted.slice(start, start + BATCH)
      await forget(batch)
      await client.sync(batch.map(entry), { prune: false, signal })
      await store.mark(batch)
      done.pushed += batch.length
    }
    await removeEach(
      client,
      rows.filter((row) => !hasTarget(row)),
      done,
      signal
    )
  }

  async function syncAll(client: PolinetccClient, done: LinkRun, signal?: AbortSignal) {
    const rows = await store.all()
    const wanted = rows.filter(hasTarget)
    const unwanted = rows.filter((row) => !hasTarget(row))
    const known = new Set(rows.map(({ code }) => code))
    const present = new Set((await client.list({ signal })).map(({ code }) => code))
    const strangers = [...present].filter((code) => !known.has(code)).length
    if (strangers > maxStrangers)
      logger.error(
        { strangers, present: present.size, known: known.size },
        `${label}: polinet.cc has many links that this database never had, so none of them was deleted`
      )
    // Deleting a link deletes its clicks too, for good. An empty list would delete them all.
    const prune = wanted.length > 0 && strangers <= maxStrangers

    if (wanted.length > 0) {
      signal?.throwIfAborted()
      await forget((prune ? rows : wanted).filter((row) => row.synced !== row.target))
      const result = await client.sync(wanted.map(entry), { prune, signal })
      await store.mark(wanted)
      done.pushed = result.created + result.updated
      done.removed = result.deleted
    }
    if (!prune)
      await removeEach(
        client,
        unwanted.filter(({ code }) => present.has(code)),
        done,
        signal
      )
    // The others are gone, or never were there.
    await store.mark(unwanted.filter((row) => row.synced !== null))
  }

  async function run(name: string, work: typeof push, signal?: AbortSignal): Promise<LinkRun | null> {
    if (!client) return null
    const done: LinkRun = { pushed: 0, removed: 0, pending: 0, error: null }
    try {
      await exclusive(() => work(client, done, signal))
    } catch (error) {
      done.error = error
    }
    done.pending = await store.countPending()
    pendingSince = done.pending === 0 ? null : (pendingSince ?? now())
    recordJobAge(queue, pendingSince === null ? null : now() - pendingSince)

    const { error, ...counts } = done
    if (error) {
      // An outage or a shutdown passes; a refusal, such as a revoked token, needs a person.
      const passes = signal?.aborted || (error instanceof PolinetccError && error.kind === "unavailable")
      logger[passes ? "warn" : "error"]({ err: error, ...counts }, `${label}: ${name} stopped`)
    } else if (name === "full sync" || counts.pushed + counts.removed > 0) {
      logger.info(counts, `${label}: ${name}`)
    }
    return done
  }

  const pushPending = (signal?: AbortSignal) => run("push", push, signal)

  return {
    /** Pushes and removes what is pending. Null while the shortener is off. */
    pushPending,

    /** The job of every few minutes: `pushPending`, and an error an hour while links stay pending for that long. */
    async pushScheduled(signal?: AbortSignal) {
      const result = await pushPending(signal)
      if (pendingSince === null) alertedAt = null
      else if (now() - (alertedAt ?? pendingSince) >= ALERT_MS) {
        alertedAt = now()
        logger.error(
          { pending: result?.pending, since: new Date(pendingSince) },
          `${label} have been out of date for more than an hour`
        )
      }
      return result
    },

    /** The nightly job: sends every link and deletes the others, which repairs what was changed on the shortener. */
    syncAll: (signal?: AbortSignal) => run("full sync", syncAll, signal),

    /**
     * Pushes in the background what a mutation has just committed: the caller neither waits for the shortener nor fails
     * with it. Calls during a push share the next one.
     */
    changed(): void {
      if (!client) return
      pushAgain = true
      if (pushing) return
      pushing = true
      void (async () => {
        try {
          while (pushAgain) {
            pushAgain = false
            await pushPending()
          }
        } catch (error) {
          logger.error(error, `${label}: push failed`)
        } finally {
          pushing = false
        }
      })()
    },
  }
}
