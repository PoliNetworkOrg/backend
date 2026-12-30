/**
 * Keeps the groups' short links on polinet.cc pointing at their current invite links (README.md, "Short links"). A code is
 * pending when the link its group should have there differs from `synced_target`; `src/polinetcc/sync.ts` does the rest.
 */
import { type AnyColumn, eq, max, type SQL, sql } from "drizzle-orm"
import { DB, SCHEMA, VIEWS } from "@/db"
import { logger as defaultLogger } from "@/logger"
import { type PolinetccClient, polinetcc } from "@/polinetcc"
import { createLinkSync, type LinkStore, UNKNOWN } from "@/polinetcc/sync"

const JOIN_LINKS = SCHEMA.COMMON.groupJoinLinks
const GROUPS = VIEWS.GROUPS.groupsView

/**
 * The link a code should have on the shortener; null for none: the group was deleted, has no invite, or its column holds
 * something else than an invite. Hidden groups keep theirs.
 */
const targetOf = (link: AnyColumn) =>
  sql<string | null>`CASE WHEN ${link} ~* '^https?://(t[.]me|chat[.]whatsapp[.]com)/.' THEN ${link} END`
const target = targetOf(GROUPS.link)
const isPending = sql`${JOIN_LINKS.syncedTarget} IS DISTINCT FROM ${target}`

/** Whether the shortener is known to have the group's current link under its code. `link` is the group's column. */
export const isSynced = (link: AnyColumn) => sql<boolean>`${JOIN_LINKS.syncedTarget} = ${targetOf(link)}`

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
  const read = async (where?: SQL) => {
    const rows = await db
      .select({ code: JOIN_LINKS.code, platform: JOIN_LINKS.platform, target, synced: JOIN_LINKS.syncedTarget })
      .from(JOIN_LINKS)
      .leftJoin(GROUPS, eq(GROUPS.code, JOIN_LINKS.code))
      .where(where)
      .orderBy(JOIN_LINKS.code)
    return rows.map(({ platform, ...row }) => ({ ...row, tags: [platform] }))
  }

  const store: LinkStore = {
    all: () => read(),
    pending: () => read(isPending),
    async countPending() {
      const [row] = await db
        .select({ pending: sql`count(*)`.mapWith(Number) })
        .from(JOIN_LINKS)
        .leftJoin(GROUPS, eq(GROUPS.code, JOIN_LINKS.code))
        .where(isPending)
      return row.pending
    },
    async mark(marks) {
      if (marks.length === 0) return
      await db.execute(sql`UPDATE ${JOIN_LINKS} SET synced_target = pushed.target, synced_at = now()
        FROM jsonb_to_recordset(${JSON.stringify(marks)}::text::jsonb) AS pushed(code varchar, target varchar)
        WHERE ${JOIN_LINKS.code} = pushed.code`)
    },
    async forget(codes) {
      if (codes.length === 0) return
      await db.execute(sql`UPDATE ${JOIN_LINKS} SET synced_target = ${UNKNOWN}
        WHERE ${JOIN_LINKS.code} IN (SELECT jsonb_array_elements_text(${JSON.stringify(codes)}::text::jsonb))`)
    },
  }

  return {
    ...createLinkSync({
      client,
      db,
      store,
      queue: "group_short_links",
      label: "[groups] short links",
      maxStrangers: 10,
      logger,
      now,
    }),

    async status(): Promise<ShortLinkStatus> {
      const [row] = await db.select({ lastSyncedAt: max(JOIN_LINKS.syncedAt) }).from(JOIN_LINKS)
      return {
        enabled: client !== null,
        pending: client ? await store.countPending() : 0,
        lastSyncedAt: row.lastSyncedAt,
      }
    },
  }
}

export const shortLinks = createShortLinkSync({ client: polinetcc })
