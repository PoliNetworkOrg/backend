import { isDeepStrictEqual } from "node:util"
import { TRPCError } from "@trpc/server"
import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  gt,
  gte,
  inArray,
  isNull,
  lt,
  lte,
  ne,
  or,
  type SQL,
  sql,
} from "drizzle-orm"
import type { DB } from "@/db"
import {
  associationEvent,
  associationMail,
  associationPromotion,
  associationPromotionDelivery,
  associationPromotionGroup,
  associationPromotionTransition,
  associationPromotionWhatsappGroup,
  associationRegistry,
} from "@/db/schema/web/association-portal"
import type { StoredCreditEntry } from "./credits"
import { lockedBook, postEntries } from "./credits-pg"
import { requireLiveAssociationActor } from "./live-actor"
import { ANSWER_LOST_MS, claimDelivery, deliveryStarted, moveDelivery, type StoredDelivery } from "./promotion-delivery"
import { byGroup, chosenGroups, type GroupRef, groupKey, knownGroups, uniqueGroups } from "./promotion-groups"
import {
  BEFORE_PUBLICATION,
  bookings,
  confirmedGroup,
  GROUP_GAP_MS,
  type GroupRow,
  HOLDS_GROUPS,
  heldGroups,
  type PromotionStore,
  publishIfPosted,
  type StoredPromotion,
  sameContent,
  withdrawForAssociation,
} from "./promotions"

type Tx = Parameters<Parameters<typeof DB.transaction>[0]>[0]
type Reader = Tx | typeof DB
type Row = typeof associationPromotion.$inferSelect
type TransitionRow = typeof associationPromotionTransition.$inferSelect

const DAY_MS = 86_400_000

const toPromotion = (
  row: Row,
  transitions: TransitionRow[] = [],
  deliveries: StoredDelivery[] = []
): StoredPromotion => ({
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
  delivery: row.delivery,
  deliveries,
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
const toRow = ({ transitions: _, deliveries: __, ...p }: StoredPromotion) => ({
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
/** The bot's groups of these promotions, by promotion. */
async function deliveriesOf(reader: Reader, ids: string[]): Promise<Map<string, StoredDelivery[]>> {
  if (!ids.length) return new Map()
  const rows = await reader
    .select()
    .from(associationPromotionDelivery)
    .where(inArray(associationPromotionDelivery.promotionId, ids))
    .orderBy(asc(associationPromotionDelivery.promotionId), asc(associationPromotionDelivery.telegramId))
  const deliveries = new Map<string, StoredDelivery[]>()
  for (const { promotionId, askedAt, postAt, nextAttemptAt, notAfter, updatedAt, ...row } of rows)
    deliveries.set(promotionId, [
      ...(deliveries.get(promotionId) ?? []),
      {
        ...row,
        askedAt: askedAt?.toISOString() ?? null,
        postAt: postAt.toISOString(),
        nextAttemptAt: nextAttemptAt.toISOString(),
        notAfter: notAfter.toISOString(),
        updatedAt: updatedAt.toISOString(),
      },
    ])
  return deliveries
}
/** Under the promotion's lock, which every writer of its groups takes. */
async function saveDeliveries(tx: Tx, p: StoredPromotion) {
  await tx.delete(associationPromotionDelivery).where(eq(associationPromotionDelivery.promotionId, p.id))
  if (p.deliveries.length)
    await tx.insert(associationPromotionDelivery).values(
      p.deliveries.map(({ askedAt, postAt, nextAttemptAt, notAfter, updatedAt, ...d }) => ({
        ...d,
        promotionId: p.id,
        askedAt: askedAt ? new Date(askedAt) : null,
        postAt: new Date(postAt),
        nextAttemptAt: new Date(nextAttemptAt),
        notAfter: new Date(notAfter),
        updatedAt: new Date(updatedAt),
      }))
    )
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
/** The bookings of each platform's groups. */
const BOOKINGS = {
  tg: { table: associationPromotionGroup, id: associationPromotionGroup.telegramId },
  wa: { table: associationPromotionWhatsappGroup, id: associationPromotionWhatsappGroup.whatsappId },
}
const PLATFORMS = ["tg", "wa"] as const
const LOCKS = { tg: "web_association_promotion_group", wa: "web_association_promotion_whatsapp_group" }
/** One at a time per group, until the transaction ends. Always in `byGroup` order, so that two never deadlock. */
async function lockGroups(tx: Tx, groups: GroupRef[]) {
  for (const { platform, id } of groups.toSorted(byGroup))
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`${LOCKS[platform]}:${id}`}, 0))`)
}
/** The promotions other than `except` in these groups, from 15 days before `at` on: all that can clash, then or later. */
async function readGroups(reader: Reader, groups: GroupRef[], at: string, except: string | null): Promise<GroupRow[]> {
  const found: GroupRow[] = []
  // One after the other: a transaction has one connection.
  for (const platform of PLATFORMS) {
    const { table, id } = BOOKINGS[platform]
    const ids = groups.filter((group) => group.platform === platform).map((group) => group.id)
    if (!ids.length) continue
    const rows = await reader
      .select({
        promotionId: table.promotionId,
        id,
        at: table.at,
        resolution: associationPromotion.resolution,
        associationName: sql<string>`${associationRegistry.state}->'profile'->>'name'`,
      })
      .from(table)
      .innerJoin(associationPromotion, eq(associationPromotion.id, table.promotionId))
      .innerJoin(associationRegistry, eq(associationRegistry.id, associationPromotion.associationId))
      .where(
        and(
          inArray(id, ids),
          // An older release that rejects or withdraws a promotion leaves its WhatsApp bookings.
          inArray(associationPromotion.status, HOLDS_GROUPS),
          except ? ne(table.promotionId, except) : undefined,
          gt(table.at, new Date(Date.parse(at) - GROUP_GAP_MS))
        )
      )
    found.push(
      ...rows.map(({ resolution, ...row }) => {
        const key = groupKey({ platform, id: row.id })
        const confirmed = resolution?.groups.find((choice) => {
          const group = confirmedGroup(choice)
          return group && groupKey(group) === key
        })
        return { ...row, platform, at: row.at.toISOString(), title: confirmed?.title ?? String(row.id) }
      })
    )
  }
  return found
}
/** The groups the promotion holds now, and when it is there. */
async function saveGroups(tx: Tx, p: StoredPromotion) {
  for (const platform of PLATFORMS) {
    const { table } = BOOKINGS[platform]
    await tx.delete(table).where(eq(table.promotionId, p.id))
  }
  const held = bookings(p)
  if (!held.length) return
  await lockGroups(tx, held)
  const telegram = held.filter((group) => group.platform === "tg")
  const whatsapp = held.filter((group) => group.platform === "wa")
  if (telegram.length)
    await tx
      .insert(associationPromotionGroup)
      .values(telegram.map(({ id, at }) => ({ promotionId: p.id, telegramId: id, at: new Date(at) })))
  if (whatsapp.length)
    await tx
      .insert(associationPromotionWhatsappGroup)
      .values(whatsapp.map(({ id, at }) => ({ promotionId: p.id, whatsappId: id, at: new Date(at) })))
}

const creditLedger = (tx: Tx, associationId: string) => ({
  book: () => lockedBook(tx, associationId),
  post: (entries: StoredCreditEntry[]) => postEntries(tx, entries),
})

/**
 * The association was archived or deleted, in the same transaction and under its row lock: every promotion still open is
 * withdrawn, or published where the bot has already posted (see `withdrawForAssociation`). No email: no one represents
 * the association any more.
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
  const deliveries = await deliveriesOf(
    tx,
    rows.map((row) => row.id)
  )
  const promotions = rows.map((row) => toPromotion(row, [], deliveries.get(row.id)))
  // The ones published keep their groups: all locked at once, as one promotion at a time would not follow `byGroup`, and
  // before the credits, which every transaction takes last.
  await lockGroups(tx, uniqueGroups(promotions.filter(deliveryStarted).flatMap(heldGroups)))
  const at = new Date().toISOString()
  for (const p of promotions) {
    await withdrawForAssociation(p, reason, at, creditLedger(tx, associationId))
    await tx.update(associationPromotion).set(toRow(p)).where(eq(associationPromotion.id, p.id))
    await insertTransitions(tx, p, 0)
    await saveDeliveries(tx, p)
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
 * it, or the 15-day rule would find the new group free, and so do the bot's posts there. `tx` also removes the group
 * `from`: an approval that waited for its lock finds it gone, and is refused. A promotion left with nothing to post is
 * published, without an email: nothing was posted now.
 */
export async function movePromotionGroup(tx: Tx, from: number, to: number) {
  const locked = async (where: SQL | undefined) =>
    (await tx.select().from(associationPromotion).where(where).orderBy(associationPromotion.id).for("update")).map(
      (row) => toPromotion(row)
    )
  const booking = exists(
    tx
      .select({ id: associationPromotionGroup.promotionId })
      .from(associationPromotionGroup)
      .where(
        and(
          eq(associationPromotionGroup.promotionId, associationPromotion.id),
          eq(associationPromotionGroup.telegramId, from)
        )
      )
  )
  // Also the ones that only ask for it. One being saved now keeps `from`, and is refused at submission.
  const choosing = sql`${associationPromotion.content} @> ${JSON.stringify({
    targets: [{ groups: [{ platform: "tg", id: from }] }],
  })}::text::jsonb`
  // Also the ones the bot was to post in, without a booking since they were published without that group.
  const delivering = exists(
    tx
      .select({ id: associationPromotionDelivery.promotionId })
      .from(associationPromotionDelivery)
      .where(
        and(
          eq(associationPromotionDelivery.promotionId, associationPromotion.id),
          eq(associationPromotionDelivery.telegramId, from)
        )
      )
  )
  // The promotions first, then the groups, as when a promotion changes. Always `from`, even with no promotion there: an
  // approval may be booking it now.
  const before = await locked(or(booking, choosing, delivering))
  const ends: GroupRef[] = [
    { platform: "tg", id: from },
    { platform: "tg", id: to },
  ]
  await lockGroups(tx, uniqueGroups([...ends, ...before.flatMap(heldGroups)]))
  // Read again: the approvals that held the lock before have committed, and no other can book `from` any more.
  const rows = [...new Map([...before, ...(await locked(booking))].map((p) => [p.id, p])).values()]
  // Under the promotions' locks, so that the bot's job neither claims nor answers in between.
  const deliveries = await deliveriesOf(
    tx,
    rows.map((p) => p.id)
  )
  const moved = <T extends { telegramId: number | null }>(group: T): T =>
    group.telegramId === from ? { ...group, telegramId: to } : group
  for (const p of rows) {
    const chose = p.content.targets.flatMap(chosenGroups).some((g) => g.platform === "tg" && g.id === from)
    // A request that chose both chats keeps the group once, in the first target that named it.
    const chosen = new Set<string>()
    const once = (g: GroupRef) => !chosen.has(groupKey(g)) && !!chosen.add(groupKey(g))
    const targets = p.content.targets.map((target) =>
      "groups" in target && target.groups
        ? {
            ...target,
            groups: target.groups
              .map((g) => (g.platform === "tg" && g.id === from ? { ...g, id: to } : g))
              .filter(once),
          }
        : target
    )
    p.content = { ...p.content, targets }
    if (p.resolution) p.resolution = { ...p.resolution, groups: p.resolution.groups.map(moved) }
    if (p.published) p.published = { ...p.published, links: p.published.links.map(moved) }
    p.deliveries = moveDelivery(deliveries.get(p.id) ?? [], from, to)
    publishIfPosted(p, { at: new Date().toISOString() })
    await tx
      .update(associationPromotion)
      .set({
        content: p.content,
        resolution: p.resolution,
        published: p.published,
        status: p.status,
        // So a save that read the old chat before this is refused, instead of putting it back.
        revision: chose ? p.revision + 1 : p.revision,
        updatedAt: new Date(p.updatedAt),
      })
      .where(eq(associationPromotion.id, p.id))
    await insertTransitions(tx, p, 0)
    await saveDeliveries(tx, p)
    await saveGroups(tx, p)
  }
}

export function createPromotionStore(db: typeof DB): PromotionStore {
  const select = async (reader: Reader, ...where: (SQL | undefined)[]) =>
    (
      await reader
        .select()
        .from(associationPromotion)
        .where(and(...where))
        .orderBy(desc(associationPromotion.updatedAt), asc(associationPromotion.id))
    ).map((row) => toPromotion(row))
  return {
    list: ({ associationId, status, from, to }) =>
      // One snapshot, or an answer saved in between would show a promotion still scheduled with every group posted.
      db.transaction(
        async (tx) => {
          const promotions = await select(
            tx,
            associationId ? eq(associationPromotion.associationId, associationId) : undefined,
            status ? eq(associationPromotion.status, status) : undefined,
            from ? gte(associationPromotion.desiredAt, new Date(from)) : undefined,
            to ? lte(associationPromotion.desiredAt, new Date(to)) : undefined
          )
          const deliveries = await deliveriesOf(
            tx,
            promotions.flatMap((p) => (p.delivery === "bot" ? [p.id] : []))
          )
          return promotions.map((p) => ({ ...p, deliveries: deliveries.get(p.id) ?? [] }))
        },
        { isolationLevel: "repeatable read", accessMode: "read only" }
      ),
    get: (id) =>
      // One snapshot, so that the promotion's status and revision match the history returned with it.
      db.transaction(
        async (tx) => {
          const [row] = await tx.select().from(associationPromotion).where(eq(associationPromotion.id, id))
          return row ? toPromotion(row, await history(tx, id), (await deliveriesOf(tx, [id])).get(id)) : null
        },
        { isolationLevel: "repeatable read", accessMode: "read only" }
      ),
    groups: (groups, at, except) => readGroups(db, groups, at, except),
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
          if (!sameContent(existing.content, p.content))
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
        const deliveries = (await deliveriesOf(tx, [id])).get(id) ?? []
        const p = toPromotion(row, stored, structuredClone(deliveries))
        const booked = bookings(p)
        const { mail, result } = await operation(
          p,
          owner,
          async (groups, at) => {
            await lockGroups(tx, groups)
            // One after the other, on the transaction's connection. Read under the lock a migration of the group takes.
            const rows = await readGroups(tx, groups, at, id)
            return { rows, known: await knownGroups(tx, groups) }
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
        if (!isDeepStrictEqual(p.deliveries, deliveries)) await saveDeliveries(tx, p)
        if (
          p.status !== row.status ||
          p.scheduledAt !== (row.scheduledAt?.toISOString() ?? null) ||
          !isDeepStrictEqual(bookings(p), booked)
        )
          await saveGroups(tx, p)
        if (mail.length) await tx.insert(associationMail).values(mail.map((m) => ({ id: m.id, mail: m })))
        return result
      })
    },
    async forHome(associationIds, now) {
      if (!associationIds.length) return []
      const week = 7 * DAY_MS
      return select(
        db,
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
      const [toCheck] = await db
        .select({
          promotionsToCheck: sql<number>`count(DISTINCT ${associationPromotionDelivery.promotionId})::int`,
        })
        .from(associationPromotionDelivery)
        .innerJoin(associationPromotion, eq(associationPromotion.id, associationPromotionDelivery.promotionId))
        .innerJoin(associationRegistry, eq(associationRegistry.id, associationPromotion.associationId))
        .where(
          and(
            // The queue does not show a deleted association's.
            sql`${associationRegistry.state}->>'deletedAt' IS NULL`,
            or(
              and(
                eq(associationPromotion.status, "scheduled"),
                inArray(associationPromotionDelivery.state, ["failed", "unknown"])
              ),
              // The association ended halfway: only a group in doubt still matters.
              and(eq(associationPromotion.status, "published"), eq(associationPromotionDelivery.state, "unknown"))
            )
          )
        )
      return { ...counts, promotionsToCheck: toCheck?.promotionsToCheck ?? 0 }
    },
    async expiredDeliveries(now) {
      const rows = await db
        .selectDistinct({ id: associationPromotionDelivery.promotionId })
        .from(associationPromotionDelivery)
        .where(
          or(
            and(eq(associationPromotionDelivery.state, "pending"), lte(associationPromotionDelivery.notAfter, now)),
            and(
              eq(associationPromotionDelivery.state, "sending"),
              lte(associationPromotionDelivery.askedAt, new Date(now.getTime() - ANSWER_LOST_MS))
            )
          )
        )
      return rows.map((row) => row.id)
    },
    claimDelivery(now, sendId) {
      return db.transaction(async (tx) => {
        const [due] = await tx
          .select({
            promotionId: associationPromotion.id,
            telegramId: associationPromotionDelivery.telegramId,
            content: associationPromotion.content,
            notAfter: associationPromotionDelivery.notAfter,
            associationStatus: sql<string>`${associationRegistry.state}->>'status'`,
          })
          .from(associationPromotionDelivery)
          .innerJoin(associationPromotion, eq(associationPromotion.id, associationPromotionDelivery.promotionId))
          .innerJoin(associationRegistry, eq(associationRegistry.id, associationPromotion.associationId))
          .where(
            and(
              eq(associationPromotionDelivery.state, "pending"),
              lte(associationPromotionDelivery.nextAttemptAt, now),
              gt(associationPromotionDelivery.notAfter, now),
              eq(associationPromotion.status, "scheduled"),
              eq(associationPromotion.delivery, "bot")
            )
          )
          .orderBy(
            asc(associationPromotionDelivery.nextAttemptAt),
            asc(associationPromotionDelivery.promotionId),
            asc(associationPromotionDelivery.telegramId)
          )
          .limit(1)
          // Both rows: the promotion, against a command on it; the group, or one claimed since this read would be
          // claimed again, as nothing changes on its promotion.
          .for("update", { of: [associationPromotion, associationPromotionDelivery], skipLocked: true })
        if (!due) return null
        const { promotionId, telegramId, content, notAfter } = due
        const d = (await deliveriesOf(tx, [promotionId])).get(promotionId)?.find((row) => row.telegramId === telegramId)
        if (d?.state !== "pending") return null
        claimDelivery(d, now.toISOString(), sendId)
        await tx
          .update(associationPromotionDelivery)
          .set({ state: d.state, reason: d.reason, sendId, askedAt: now, attempts: d.attempts, updatedAt: now })
          .where(
            and(
              eq(associationPromotionDelivery.promotionId, promotionId),
              eq(associationPromotionDelivery.telegramId, telegramId)
            )
          )
        return {
          promotionId,
          telegramId,
          sendId,
          content,
          notAfter: notAfter.toISOString(),
          associationActive: due.associationStatus === "active",
        }
      })
    },
  }
}
