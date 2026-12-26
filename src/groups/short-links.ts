/**
 * Keeps the groups' short links on polinet.cc pointing at their current invite links (README.md, "Short links").
 *
 * What is left to do is never queued: a code is pending when the link its group should have there differs from
 * `synced_target`, the last one pushed. So whatever fails, or changes meanwhile, is found again by the next run.
 */
import { and, eq, isNotNull, max, type SQL, sql } from "drizzle-orm"
import { DB, SCHEMA, VIEWS } from "@/db"
import { logger as defaultLogger } from "@/logger"
import { type PolinetccClient, PolinetccError, polinetcc } from "@/polinetcc"
import { recordJobAge } from "@/telemetry"

const JOIN_LINKS = SCHEMA.COMMON.groupJoinLinks
const GROUPS = VIEWS.GROUPS.groupsView

/** Links in one request, so that a slow shortener still takes a long list a piece at a time. */
const BATCH = 500
/** How long links may stay pending before it is worth an alert. */
const ALERT_MS = 60 * 60 * 1000

/**
 * The link a code should have on the shortener; null for none: the group was deleted, has no invite, or its column holds
 * something else than an invite. Hidden groups keep theirs.
 */
const target = sql<string | null>`CASE WHEN ${GROUPS.link} ~* '^https?://(t[.]me|chat[.]whatsapp[.]com)/.'
  THEN ${GROUPS.link} END`
const isPending = sql`${JOIN_LINKS.syncedTarget} IS DISTINCT FROM ${target}`

type Row = { code: string; platform: "tg" | "wa"; target: string | null }
type Mark = { code: string; target: string | null }

export type ShortLinkRun = {
  /** Links created or given another target. */
  pushed: number
  removed: number
  /** Links still to push or remove after the run, also when it failed. */
  pending: number
  /** What stopped the run; the next one goes on from there. */
  error: unknown
}

export type ShortLinkStatus = {
  /** Whether the shortener is configured. */
  enabled: boolean
  /** Links to push or remove; 0 while the shortener is off. */
  pending: number
  /** When the shortener last took a change or, each night, the whole list; null before the first time. */
  lastSyncedAt: Date | null
}

export type ShortLinkSyncOptions = {
  client: PolinetccClient | null
  db?: typeof DB
  logger?: Pick<typeof defaultLogger, "info" | "warn" | "error">
  now?: () => number
}

export function createShortLinkSync({ client, db = DB, logger = defaultLogger, now = Date.now }: ShortLinkSyncOptions) {
  let pendingSince: number | null = null
  let alertedAt: number | null = null
  let last: Promise<unknown> = Promise.resolve()
  let pushing = false
  let pushAgain = false

  const read = (where?: SQL): Promise<Row[]> =>
    db
      .select({ code: JOIN_LINKS.code, platform: JOIN_LINKS.platform, target })
      .from(JOIN_LINKS)
      .leftJoin(GROUPS, eq(GROUPS.code, JOIN_LINKS.code))
      .where(where)
      .orderBy(JOIN_LINKS.code)

  async function countPending() {
    const [row] = await db
      .select({ pending: sql`count(*)`.mapWith(Number) })
      .from(JOIN_LINKS)
      .leftJoin(GROUPS, eq(GROUPS.code, JOIN_LINKS.code))
      .where(isPending)
    return row.pending
  }

  /** Records what the shortener has now. A group that changed since it was read is pending again by itself. */
  async function mark(marks: readonly Mark[]) {
    if (marks.length === 0) return
    await db.execute(sql`UPDATE ${JOIN_LINKS} SET synced_target = pushed.target, synced_at = now()
      FROM jsonb_to_recordset(${JSON.stringify(marks)}::text::jsonb) AS pushed(code varchar, target varchar)
      WHERE ${JOIN_LINKS.code} = pushed.code`)
  }

  /**
   * One run at a time, across processes too: two at once could reach the shortener in the wrong order and leave an old
   * link there, marked as the new one. The transaction only holds the lock. `work` writes outside it, so that no group's
   * code stays locked while the shortener is slow: deleting the group would wait for it.
   */
  function exclusive(work: () => Promise<void>): Promise<void> {
    const run = last.then(() =>
      db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('group_short_links'))`)
        await work()
      })
    )
    last = run.catch(() => {})
    return run
  }

  const entry = ({ code, platform, target }: Row & { target: string }) => ({ code, url: target, tags: [platform] })
  const hasTarget = (row: Row): row is Row & { target: string } => row.target !== null

  async function push(client: PolinetccClient, done: ShortLinkRun, signal?: AbortSignal) {
    const rows = await read(isPending)
    const wanted = rows.filter(hasTarget)
    for (let start = 0; start < wanted.length; start += BATCH) {
      signal?.throwIfAborted()
      const batch = wanted.slice(start, start + BATCH)
      await client.sync(batch.map(entry), { prune: false })
      await mark(batch)
      done.pushed += batch.length
    }
    for (const { code } of rows.filter((row) => !hasTarget(row))) {
      signal?.throwIfAborted()
      await client.remove(code)
      await mark([{ code, target: null }])
      done.removed++
    }
  }

  async function syncAll(client: PolinetccClient, done: ShortLinkRun, signal?: AbortSignal) {
    const rows = await read()
    const wanted = rows.filter(hasTarget)
    // An empty list would empty the namespace, and the links' clicks with it: remove only the codes known to be there.
    if (wanted.length === 0) return push(client, done, signal)
    signal?.throwIfAborted()
    const result = await client.sync(wanted.map(entry), { prune: true })
    await mark(wanted)
    await db
      .update(JOIN_LINKS)
      .set({ syncedTarget: null, syncedAt: sql`now()` })
      .where(
        and(
          isNotNull(JOIN_LINKS.syncedTarget),
          sql`${JOIN_LINKS.code} IN (SELECT jsonb_array_elements_text(${JSON.stringify(
            rows.filter((row) => !hasTarget(row)).map((row) => row.code)
          )}::text::jsonb))`
        )
      )
    done.pushed = result.created + result.updated
    done.removed = result.deleted
  }

  async function run(name: string, work: typeof push, signal?: AbortSignal): Promise<ShortLinkRun | null> {
    if (!client) return null
    const done: ShortLinkRun = { pushed: 0, removed: 0, pending: 0, error: null }
    try {
      await exclusive(() => work(client, done, signal))
    } catch (error) {
      done.error = error
    }
    done.pending = await countPending()
    pendingSince = done.pending === 0 ? null : (pendingSince ?? now())
    recordJobAge("group_short_links", pendingSince === null ? null : now() - pendingSince)

    const { error, ...counts } = done
    if (error) {
      // An outage or a shutdown passes; a refusal, such as a revoked token, needs a person.
      const passes = signal?.aborted || (error instanceof PolinetccError && error.kind === "unavailable")
      logger[passes ? "warn" : "error"]({ err: error, ...counts }, `[groups] short links: ${name} stopped`)
    } else if (name === "full sync" || counts.pushed + counts.removed > 0) {
      logger.info(counts, `[groups] short links: ${name}`)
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
          "[groups] short links have been out of date for more than an hour"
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
          logger.error(error, "[groups] short links: push failed")
        } finally {
          pushing = false
        }
      })()
    },

    async status(): Promise<ShortLinkStatus> {
      const [row] = await db.select({ lastSyncedAt: max(JOIN_LINKS.syncedAt) }).from(JOIN_LINKS)
      return { enabled: client !== null, pending: client ? await countPending() : 0, lastSyncedAt: row.lastSyncedAt }
    },
  }
}

export const shortLinks = createShortLinkSync({ client: polinetcc })
