import { isDeepStrictEqual } from "node:util"
import { TRPCError } from "@trpc/server"
import { and, asc, count, desc, eq, gt, gte, inArray, isNull, lt, lte, ne, or, type SQL, sql } from "drizzle-orm"
import type { DB } from "@/db"
import {
  associationEvent,
  associationMail,
  associationPromotion,
  associationPromotionGroup,
  associationPromotionTransition,
  associationRegistry,
} from "@/db/schema/web/association-portal"
import type { StoredCreditEntry } from "./credits"
import { lockedBook, postEntries } from "./credits-pg"
import { requireLiveAssociationActor } from "./live-actor"
import { knownGroups } from "./promotion-sources"
import {
  BEFORE_PUBLICATION,
  effectiveAt,
  GROUP_GAP_MS,
  type GroupRow,
  heldGroups,
  type PromotionStore,
  type StoredPromotion,
  withdrawForAssociation,
} from "./promotions"

type Tx = Parameters<Parameters<typeof DB.transaction>[0]>[0]
type Reader = Tx | typeof DB
type Row = typeof associationPromotion.$inferSelect
type TransitionRow = typeof associationPromotionTransition.$inferSelect

const DAY_MS = 86_400_000

const toPromotion = (row: Row, transitions: TransitionRow[] = []): StoredPromotion => ({
  id: row.id,
  associationId: row.associationId,
  eventId: row.eventId,
  authorSub: row.authorSub,
  authorName: row.authorName,
  submittedBySub: row.submittedBySub,
  submittedByName: row.submittedByName,
  status: row.status,
  revision: row.revision,
  content: row.content,
  resolution: row.resolution,
  scheduledAt: row.scheduledAt?.toISOString() ?? null,
  published: row.published,
  cost: row.cost,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
  transitions: transitions.map((t) => ({
    id: t.id,
    kind: t.kind,
    from: t.fromStatus,
    to: t.toStatus,
    at: t.at.toISOString(),
    actorSub: t.actorSub,
    actorName: t.actorName,
    body: t.body,
    internal: t.internal,
    data: t.data,
  })),
})
const toRow = ({ transitions: _, ...p }: StoredPromotion) => ({
  ...p,
  desiredAt: new Date(p.content.desiredAt),
  deadlineAt: p.content.deadlineAt ? new Date(p.content.deadlineAt) : null,
  scheduledAt: p.scheduledAt ? new Date(p.scheduledAt) : null,
  createdAt: new Date(p.createdAt),
  updatedAt: new Date(p.updatedAt),
})

async function history(reader: Reader, id: string) {
  return reader
    .select()
    .from(associationPromotionTransition)
    .where(eq(associationPromotionTransition.promotionId, id))
    .orderBy(asc(associationPromotionTransition.at))
}
/** Only the transitions the operation added: the stored ones never change. */
async function insertTransitions(tx: Tx, p: StoredPromotion, stored: number) {
  const added = p.transitions.slice(stored)
  if (added.length)
    await tx.insert(associationPromotionTransition).values(
      added.map((t) => ({
        id: t.id,
        promotionId: p.id,
        kind: t.kind,
        fromStatus: t.from,
        toStatus: t.to,
        actorSub: t.actorSub,
        actorName: t.actorName,
        body: t.body,
        internal: t.internal,
        data: t.data,
        at: new Date(t.at),
      }))
    )
}
/** Shared: promotions of one association wait for a change to its membership, and the reverse, but not for each other. */
async function lockOwner(tx: Tx, associationId: string) {
  const [row] = await tx
    .select({ state: associationRegistry.state })
    .from(associationRegistry)
    .where(eq(associationRegistry.id, associationId))
    .for("share")
  return row?.state ?? null
}
/** One at a time per Telegram group, until the transaction ends. Always in ascending order, so that two never deadlock. */
async function lockGroups(tx: Tx, telegramIds: number[]) {
  for (const id of [...telegramIds].sort((a, b) => a - b))
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`web_association_promotion_group:${id}`}, 0))`)
}
/** The promotions other than `except` in these groups, from 15 days before `at` on: all that can clash, then or later. */
async function readGroups(reader: Reader, telegramIds: number[], at: string, except: string): Promise<GroupRow[]> {
  if (!telegramIds.length) return []
  const rows = await reader
    .select({
      promotionId: associationPromotionGroup.promotionId,
      telegramId: associationPromotionGroup.telegramId,
      at: associationPromotionGroup.at,
      resolution: associationPromotion.resolution,
      associationName: sql<string>`${associationRegistry.state}->'profile'->>'name'`,
    })
    .from(associationPromotionGroup)
    .innerJoin(associationPromotion, eq(associationPromotion.id, associationPromotionGroup.promotionId))
    .innerJoin(associationRegistry, eq(associationRegistry.id, associationPromotion.associationId))
    .where(
      and(
        inArray(associationPromotionGroup.telegramId, telegramIds),
        ne(associationPromotionGroup.promotionId, except),
        gt(associationPromotionGroup.at, new Date(Date.parse(at) - GROUP_GAP_MS))
      )
    )
  return rows.map(({ resolution, ...row }) => ({
    ...row,
    at: row.at.toISOString(),
    title: resolution?.groups.find((group) => group.telegramId === row.telegramId)?.title ?? String(row.telegramId),
  }))
}
/** The groups the promotion holds now, and when it is there. */
async function saveGroups(tx: Tx, p: StoredPromotion) {
  await tx.delete(associationPromotionGroup).where(eq(associationPromotionGroup.promotionId, p.id))
  const held = heldGroups(p)
  if (!held.length) return
  await lockGroups(tx, held)
  const at = new Date(effectiveAt(p))
  await tx.insert(associationPromotionGroup).values(held.map((telegramId) => ({ promotionId: p.id, telegramId, at })))
}

const creditLedger = (tx: Tx, associationId: string) => ({
  book: () => lockedBook(tx, associationId),
  post: (entries: StoredCreditEntry[]) => postEntries(tx, entries),
})

/**
 * The association was archived or deleted, in the same transaction and under its row lock: every promotion still open is
 * withdrawn (see `withdrawForAssociation`). No email: no one represents the association any more.
 */
export async function withdrawPromotions(tx: Tx, associationId: string, reason: string) {
  const rows = await tx
    .select()
    .from(associationPromotion)
    .where(
      and(
        eq(associationPromotion.associationId, associationId),
        inArray(associationPromotion.status, BEFORE_PUBLICATION)
      )
    )
    .orderBy(associationPromotion.id)
    .for("update")
  const at = new Date().toISOString()
  for (const row of rows) {
    const p = toPromotion(row)
    await withdrawForAssociation(p, reason, at, creditLedger(tx, associationId))
    await tx.update(associationPromotion).set(toRow(p)).where(eq(associationPromotion.id, p.id))
    await insertTransitions(tx, p, 0)
    await saveGroups(tx, p)
  }
}

/** The association was merged into another, in the same transaction and under both row locks: its promotions follow. */
export async function movePromotions(tx: Tx, from: string, into: string) {
  await tx
    .update(associationPromotion)
    // A page opened before the merge must reload before changing the promotion.
    .set({ associationId: into, revision: sql`${associationPromotion.revision} + 1` })
    .where(eq(associationPromotion.associationId, from))
  // Their notices still to send too: they go only to who represents the association named, which no longer has anyone.
  // Moving `next_attempt` ends a claim taken before the merge, as when accounts are merged (see `applyAssociationMerge`).
  await tx
    .update(associationMail)
    .set({
      mail: sql`jsonb_set(${associationMail.mail}, '{recipient,associationId}', to_jsonb(${into}::text))`,
      nextAttempt: sql`CASE WHEN ${associationMail.state} IN ('dispatching', 'unknown') THEN ${associationMail.nextAttempt} ELSE least(now(), ${new Date()}::timestamptz) END`,
    })
    .where(
      and(
        isNull(associationMail.sentAt),
        sql`${associationMail.mail} ? 'promotion'`,
        sql`${associationMail.mail} #>> '{recipient,associationId}' = ${from}`
      )
    )
}

/**
 * The chat of the Telegram group `from` migrated to a supergroup, whose ID is `to`: the promotions confirmed there follow
 * it, or the 15-day rule would find the new group free. `tx` also removes the group `from`: an approval that waited for
 * its lock finds it gone, and is refused.
 */
export async function movePromotionGroup(tx: Tx, from: number, to: number) {
  const holding = async () =>
    (
      await tx
        .select({ promotion: associationPromotion })
        .from(associationPromotion)
        .innerJoin(associationPromotionGroup, eq(associationPromotionGroup.promotionId, associationPromotion.id))
        .where(eq(associationPromotionGroup.telegramId, from))
        .orderBy(associationPromotion.id)
        .for("update", { of: associationPromotion })
    ).map(({ promotion }) => toPromotion(promotion))
  // The promotions first, then the groups, as when a promotion changes. Always `from`, even with no promotion there: an
  // approval may be booking it now.
  const booked = await holding()
  await lockGroups(tx, [...new Set([from, to, ...booked.flatMap(heldGroups)])])
  // Read again: the approvals that held the lock before have committed, and no other can book `from` any more.
  const rows = await holding()
  const moved = <T extends { telegramId: number | null }>(group: T): T =>
    group.telegramId === from ? { ...group, telegramId: to } : group
  for (const p of rows) {
    if (p.resolution) p.resolution = { ...p.resolution, groups: p.resolution.groups.map(moved) }
    if (p.published) p.published = { ...p.published, links: p.published.links.map(moved) }
  }
  for (const p of rows) {
    await tx
      .update(associationPromotion)
      .set({ resolution: p.resolution, published: p.published })
      .where(eq(associationPromotion.id, p.id))
    await saveGroups(tx, p)
  }
}

export function createPromotionStore(db: typeof DB): PromotionStore {
  const select = async (...where: (SQL | undefined)[]) =>
    (
      await db
        .select()
        .from(associationPromotion)
        .where(and(...where))
        .orderBy(desc(associationPromotion.updatedAt), asc(associationPromotion.id))
    ).map((row) => toPromotion(row))
  return {
    list: ({ associationId, status, from, to }) =>
      select(
        associationId ? eq(associationPromotion.associationId, associationId) : undefined,
        status ? eq(associationPromotion.status, status) : undefined,
        from ? gte(associationPromotion.desiredAt, new Date(from)) : undefined,
        to ? lte(associationPromotion.desiredAt, new Date(to)) : undefined
      ),
    get: (id) =>
      // One snapshot, so that the promotion's status and revision match the history returned with it.
      db.transaction(
        async (tx) => {
          const [row] = await tx.select().from(associationPromotion).where(eq(associationPromotion.id, id))
          return row ? toPromotion(row, await history(tx, id)) : null
        },
        { isolationLevel: "repeatable read", accessMode: "read only" }
      ),
    groups: (telegramIds, at, except) => readGroups(db, telegramIds, at, except),
    create({ id, associationId, eventId }, actor, operation) {
      return db.transaction(async (tx) => {
        await requireLiveAssociationActor(tx, actor)
        // The event first, as the merge of associations locks events before associations.
        if (eventId)
          await tx
            .select({ id: associationEvent.id })
            .from(associationEvent)
            .where(eq(associationEvent.id, eventId))
            .for("key share")
        const owner = await lockOwner(tx, associationId)
        const stored = async () =>
          (
            await tx
              .select({
                associationId: associationPromotion.associationId,
                authorSub: associationPromotion.authorSub,
                eventId: associationPromotion.eventId,
                content: associationPromotion.content,
              })
              .from(associationPromotion)
              .where(eq(associationPromotion.id, id))
          )[0]
        const replay = (existing: Awaited<ReturnType<typeof stored>>, p: StoredPromotion) => {
          if (
            existing?.associationId !== associationId ||
            existing.authorSub !== actor ||
            existing.eventId !== p.eventId
          )
            throw new TRPCError({
              code: "CONFLICT",
              message: "This promotion ID is already in use. Reload and try again.",
            })
          // A retry that carries other content would lose it silently: the promotion was saved, but not like this.
          if (!isDeepStrictEqual(existing.content, p.content))
            throw new TRPCError({
              code: "CONFLICT",
              message: "The promotion was already saved. Reload it before changing it.",
            })
          return { id, replayed: true }
        }
        const existing = await stored()
        const p = operation(owner, !!existing)
        if (existing) return replay(existing, p)
        const [inserted] = await tx
          .insert(associationPromotion)
          .values(toRow(p))
          .onConflictDoNothing({ target: associationPromotion.id })
          .returning({ id: associationPromotion.id })
        if (!inserted) return replay(await stored(), p)
        await insertTransitions(tx, p, 0)
        return { id, replayed: false }
      })
    },
    change(id, actor, operation) {
      return db.transaction(async (tx) => {
        const missing = () => new TRPCError({ code: "NOT_FOUND", message: "Promotion not found" })
        await requireLiveAssociationActor(tx, actor)
        const [found] = await tx
          .select({ associationId: associationPromotion.associationId })
          .from(associationPromotion)
          .where(eq(associationPromotion.id, id))
        if (!found) throw missing()
        // The association first, as its archiving, deletion and merge lock it before its promotions.
        const owner = await lockOwner(tx, found.associationId)
        const [row] = await tx.select().from(associationPromotion).where(eq(associationPromotion.id, id)).for("update")
        if (!owner || !row) throw missing()
        // Merged between the two locks.
        if (row.associationId !== owner.id)
          throw new TRPCError({ code: "CONFLICT", message: "The promotion changed, reload it" })
        const stored = await history(tx, id)
        const p = toPromotion(row, stored)
        const { mail, result } = await operation(
          p,
          owner,
          async (telegramIds, at) => {
            await lockGroups(tx, telegramIds)
            // One after the other, on the transaction's connection. Read under the lock a migration of the group takes.
            const rows = await readGroups(tx, telegramIds, at, id)
            return { rows, known: await knownGroups(tx, telegramIds) }
          },
          {
            ...creditLedger(tx, owner.id),
            submitted: async () =>
              (
                await tx
                  .select()
                  .from(associationPromotion)
                  .where(
                    and(
                      eq(associationPromotion.associationId, owner.id),
                      eq(associationPromotion.status, "submitted"),
                      ne(associationPromotion.id, id)
                    )
                  )
              ).map((other) => toPromotion(other)),
          }
        )
        await tx.update(associationPromotion).set(toRow(p)).where(eq(associationPromotion.id, id))
        await insertTransitions(tx, p, stored.length)
        if (p.status !== row.status || p.scheduledAt !== (row.scheduledAt?.toISOString() ?? null))
          await saveGroups(tx, p)
        if (mail.length) await tx.insert(associationMail).values(mail.map((m) => ({ id: m.id, mail: m })))
        return result
      })
    },
    async forHome(associationIds, now) {
      if (!associationIds.length) return []
      const week = 7 * DAY_MS
      return select(
        inArray(associationPromotion.associationId, associationIds),
        or(
          inArray(associationPromotion.status, ["changes_requested", "draft"]),
          and(
            eq(associationPromotion.status, "scheduled"),
            gte(associationPromotion.scheduledAt, now),
            lte(associationPromotion.scheduledAt, new Date(now.getTime() + week))
          ),
          and(
            eq(associationPromotion.status, "published"),
            sql`(${associationPromotion.published}->>'at')::timestamptz >= ${new Date(now.getTime() - week)}::timestamptz`
          )
        )
      )
    },
    async counts(now) {
      const [counts] = await db
        .select({
          promotions: sql<number>`count(*) FILTER (WHERE ${associationPromotion.status} = 'submitted')::int`,
          promotionsToSchedule: sql<number>`count(*) FILTER (WHERE ${associationPromotion.status} = 'approved')::int`,
          promotionsOverdue: count(
            sql`CASE WHEN ${and(eq(associationPromotion.status, "scheduled"), lt(associationPromotion.scheduledAt, now))} THEN 1 END`
          ),
        })
        .from(associationPromotion)
        .where(inArray(associationPromotion.status, ["submitted", "approved", "scheduled"]))
      return counts
    },
  }
}
