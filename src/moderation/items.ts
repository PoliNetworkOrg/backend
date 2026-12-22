import { and, desc, eq, gt, inArray, isNotNull, isNull, lt, lte, ne, or, type SQL, sql } from "drizzle-orm"
import superjson from "superjson"
import { z } from "zod"
import { telegramNames } from "@/audit/names"
import { DB, SCHEMA } from "@/db"
import { logger } from "@/logger"
import { type CipherContext, FieldCipher } from "@/utils/cipher"
import {
  ITEM_ACTIONS,
  ITEM_KINDS,
  type ItemAction,
  type ItemKind,
  type ItemSnapshot,
  type ItemView,
  itemSnapshotFields,
} from "./contract"

const ITEMS = SCHEMA.TG.moderationItems
type ItemRow = typeof ITEMS.$inferSelect

const contentCipher = new FieldCipher("tg.moderation")
/** The cipher context of an item's content, for the row with this id. */
export function itemContentContext(id: string): CipherContext {
  return ["tg_moderation_items", id, "content"]
}

const contentSchema = z.object({
  ...itemSnapshotFields.pick({ target: true, chat: true, reporter: true, message: true, review: true, done: true })
    .shape,
  closedByName: z.string().nullable(),
})
type ItemContent = z.infer<typeof contentSchema>

/**
 * The permissions behind each button, one of which is enough: the same the bot asks for (RFC v3 §10.2). The bot lets
 * anyone in the log group ignore a report; here it takes a permission to act on reports.
 */
const ACTION_PERMISSIONS: Record<ItemKind, Partial<Record<ItemAction, string[]>>> = {
  report: {
    ignore: ["tg:messages:delete", "tg:moderate", "tg:moderate:global"],
    delete: ["tg:messages:delete"],
    kick: ["tg:moderate"],
    ban: ["tg:moderate"],
    ban_all: ["tg:moderate:global"],
  },
  campaign_review: { confirm: ["tg:moderate:global"], release: ["tg:moderate:global"] },
  granted_message: { delete: ["tg:grants:manage"], interrupt: ["tg:grants:manage"] },
}

/** Who sees the items: whoever may take one of their actions. */
export const VIEWER_PERMISSIONS = ["tg:moderate", "tg:moderate:global", "tg:messages:delete", "tg:grants:manage"]

type Can = (permission: string) => boolean

export function mayView(can: Can): boolean {
  return VIEWER_PERMISSIONS.some(can)
}

/** Whether the card has this button at all, and the viewer may press it. */
export function mayAct(kind: ItemKind, action: ItemAction, can: Can): "yes" | "no" | "not_an_action" {
  const permissions = ACTION_PERMISSIONS[kind][action]
  if (permissions === undefined) return "not_an_action"
  return permissions.some(can) ? "yes" : "no"
}

const endedAt = sql<Date>`coalesce(${ITEMS.closedAt}, ${ITEMS.expiresAt})`

function openCondition(now: Date): SQL | undefined {
  return and(isNull(ITEMS.outcome), gt(ITEMS.expiresAt, now))
}

function isOpen(row: Pick<ItemRow, "outcome" | "expiresAt">, now: Date): boolean {
  return row.outcome === null && row.expiresAt > now
}

/**
 * Stores an item's state, unless a newer one is stored already: the bot retries, and an action's answer can arrive
 * before the update it caused. Returns whether it was stored.
 *
 * The person's other items follow, in whatever order they arrive (see {@link closeSettled}).
 */
export async function storeItem(item: ItemSnapshot): Promise<boolean> {
  const content: ItemContent = {
    target: item.target,
    chat: item.chat,
    reporter: item.reporter,
    message: item.message,
    review: item.review,
    done: item.done,
    closedByName: item.resolution?.by?.name ?? null,
  }
  const values = {
    kind: item.kind,
    version: item.version,
    targetId: item.target.id,
    chatId: item.chat.id,
    reporterId: item.reporter?.id ?? null,
    content: contentCipher.encrypt(superjson.stringify(content), itemContentContext(item.id)),
    cardUrl: item.cardUrl,
    openedAt: item.openedAt,
    expiresAt: item.expiresAt,
    outcome: item.resolution?.outcome ?? null,
    closedAt: item.resolution?.at ?? null,
    closedByTgId: item.resolution?.by?.id ?? null,
    closedVia: item.resolution?.via ?? null,
  }
  return DB.transaction(async (tx) => {
    // One item of a person at a time: two that arrive together would not see each other.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`tg_moderation:${item.target.id}`}, 0))`)
    const [stored] = await tx
      .insert(ITEMS)
      .values({ id: item.id, ...values })
      .onConflictDoUpdate({
        target: ITEMS.id,
        set: { ...values, updatedAt: new Date() },
        setWhere: lt(ITEMS.version, item.version),
      })
      .returning({ id: ITEMS.id })
    if (stored) await closeSettled(tx, item)
    return stored !== undefined
  })
}

type Transaction = Parameters<Parameters<typeof DB.transaction>[0]>[0]

/**
 * Closes the person's open items that no longer need a decision:
 * - a person has one campaign review at a time in a group, the newest: the earlier ones are superseded;
 * - a ban from all groups settles the reports and reviews opened before it, whatever their group.
 */
async function closeSettled(tx: Transaction, item: ItemSnapshot): Promise<void> {
  const target = eq(ITEMS.targetId, item.target.id)
  /** Still waiting at that moment: an item that had already expired stays expired. */
  const waitingAt = (at: Date) => and(isNull(ITEMS.outcome), gt(ITEMS.expiresAt, at))

  if (item.kind === "campaign_review") {
    const sameReview = and(target, eq(ITEMS.kind, item.kind), eq(ITEMS.chatId, item.chat.id))
    const [newest] = await tx
      .select({ id: ITEMS.id, openedAt: ITEMS.openedAt })
      .from(ITEMS)
      .where(sameReview)
      .orderBy(desc(ITEMS.openedAt), desc(ITEMS.id))
      .limit(1)
    if (newest)
      await tx
        .update(ITEMS)
        .set({ outcome: "superseded", closedAt: newest.openedAt, closedVia: "telegram" })
        .where(and(sameReview, waitingAt(newest.openedAt), ne(ITEMS.id, newest.id)))
  }

  if (item.kind === "granted_message") return
  const [ban] = await tx
    .select({ at: ITEMS.closedAt, by: ITEMS.closedByTgId, via: ITEMS.closedVia })
    .from(ITEMS)
    .where(and(target, inArray(ITEMS.outcome, ["ban_all", "confirmed"]), isNotNull(ITEMS.closedAt)))
    .orderBy(desc(ITEMS.closedAt))
    .limit(1)
  if (ban?.at)
    await tx
      .update(ITEMS)
      .set({ outcome: "handled", closedAt: ban.at, closedByTgId: ban.by, closedVia: ban.via })
      .where(
        and(target, inArray(ITEMS.kind, ["report", "campaign_review"]), lte(ITEMS.openedAt, ban.at), waitingAt(ban.at))
      )
}

/** Ends an item whose buttons no longer work: the bot lost its state. */
export async function expireItem(id: string, now: Date): Promise<void> {
  await DB.update(ITEMS)
    .set({ expiresAt: now })
    .where(and(eq(ITEMS.id, id), openCondition(now)))
}

function readContent(row: ItemRow): ItemContent | null {
  if (row.content === null) return null
  try {
    return contentSchema.parse(superjson.parse(contentCipher.decrypt(row.content, itemContentContext(row.id))))
  } catch (error) {
    logger.error({ err: error, id: row.id }, "[MODERATION] cannot read an item's content")
    return null
  }
}

/** Splits "Ada Lovelace (@ada)", as `telegramNames` writes it. */
function knownName(label: string | undefined): { name: string | null; username: string | null } {
  if (!label) return { name: null, username: null }
  const match = /^(.*) \(@(\w+)\)$/su.exec(label)
  return match ? { name: match[1] ?? null, username: match[2] ?? null } : { name: label, username: null }
}

async function groupTitles(ids: number[]): Promise<Map<number, string>> {
  if (ids.length === 0) return new Map()
  const groups = SCHEMA.TG.groups
  const rows = await DB.select({ id: groups.telegramId, title: groups.title })
    .from(groups)
    .where(inArray(groups.telegramId, ids))
  return new Map(rows.map((row) => [row.id, row.title]))
}

/** The rows as `can`'s holder sees them. Names an item no longer has come from the users the bot knows. */
async function viewItems(rows: ItemRow[], can: Can, now: Date): Promise<ItemView[]> {
  const items = rows.map((row) => ({ row, content: readContent(row) }))
  const people = new Set<number>()
  const chats = new Set<number>()
  for (const { row, content } of items) {
    if (row.closedByTgId !== null && !content?.closedByName) people.add(row.closedByTgId)
    if (content) continue
    people.add(row.targetId)
    chats.add(row.chatId)
    if (row.reporterId !== null) people.add(row.reporterId)
  }
  const [names, titles] = await Promise.all([telegramNames([...people]), groupTitles([...chats])])
  const named = (id: number) => ({ id, ...knownName(names.get(id)) })

  return items.map(({ row, content }) => ({
    id: row.id,
    kind: row.kind,
    openedAt: row.openedAt,
    expiresAt: row.expiresAt,
    target: content?.target ?? named(row.targetId),
    chat: content?.chat ?? { id: row.chatId, title: titles.get(row.chatId) ?? null },
    reporter: content?.reporter ?? (row.reporterId === null ? null : named(row.reporterId)),
    cardUrl: row.cardUrl,
    message: content?.message ?? null,
    review: content?.review ?? null,
    contentCleared: content === null,
    done: content?.done ?? [],
    resolution:
      row.outcome === null || row.closedAt === null
        ? null
        : {
            outcome: row.outcome,
            at: row.closedAt,
            via: row.closedVia ?? "telegram",
            by:
              row.closedByTgId === null
                ? null
                : {
                    id: row.closedByTgId,
                    name: content?.closedByName ?? knownName(names.get(row.closedByTgId)).name,
                  },
          },
    actions: isOpen(row, now)
      ? ITEM_ACTIONS[row.kind].filter(
          (action) => !content?.done.includes(action) && mayAct(row.kind, action, can) === "yes"
        )
      : [],
  }))
}

export type ItemCursor = { at: Date; id: string }

/** The items waiting for a moderator, or those that ended (decided, superseded or expired), newest first. */
export async function listItems(
  input: { state: "open" | "ended"; kind?: ItemKind; limit: number; cursor?: ItemCursor },
  can: Can,
  now = new Date()
): Promise<{ items: ItemView[]; nextCursor: ItemCursor | null }> {
  const open = input.state === "open"
  const at = open ? sql<Date>`${ITEMS.openedAt}` : endedAt
  const rows = await DB.select()
    .from(ITEMS)
    .where(
      and(
        open ? openCondition(now) : or(isNotNull(ITEMS.outcome), lte(ITEMS.expiresAt, now)),
        input.kind ? eq(ITEMS.kind, input.kind) : undefined,
        input.cursor
          ? sql`(${at}, ${ITEMS.id}) < (${input.cursor.at.toISOString()}::timestamptz, ${input.cursor.id})`
          : undefined
      )
    )
    .orderBy(desc(at), desc(ITEMS.id))
    .limit(input.limit + 1)
  const page = rows.slice(0, input.limit)
  const last = rows.length > input.limit ? page.at(-1) : undefined
  return {
    items: await viewItems(page, can, now),
    nextCursor: last ? { at: open ? last.openedAt : (last.closedAt ?? last.expiresAt), id: last.id } : null,
  }
}

/** How many items of each kind wait for a moderator. */
export async function countOpenItems(now = new Date()): Promise<Record<ItemKind, number>> {
  const rows = await DB.select({ kind: ITEMS.kind, count: sql<number>`count(*)::int` })
    .from(ITEMS)
    .where(openCondition(now))
    .groupBy(ITEMS.kind)
  const counts = new Map(rows.map((row) => [row.kind, row.count]))
  return Object.fromEntries(ITEM_KINDS.map((kind) => [kind, counts.get(kind) ?? 0])) as Record<ItemKind, number>
}

/** One item, with whether it still waits for a decision. */
export async function findItem(
  id: string,
  can: Can,
  now = new Date()
): Promise<{ view: ItemView; open: boolean } | null> {
  const [row] = await DB.select().from(ITEMS).where(eq(ITEMS.id, id)).limit(1)
  if (!row) return null
  const [view] = await viewItems([row], can, now)
  return view ? { view, open: isOpen(row, now) } : null
}
