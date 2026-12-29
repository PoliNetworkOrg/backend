import { isDeepStrictEqual } from "node:util"
import { TRPCError } from "@trpc/server"
import { asc, desc, eq, inArray, sql } from "drizzle-orm"
import type { DB } from "@/db"
import {
  associationCreditEntry,
  associationCreditPeriod,
  associationCreditRules,
  associationCreditSanction,
  associationMail,
  associationPromotion,
  associationRegistry,
} from "@/db/schema/web/association-portal"
import { readSwitch } from "@/switches/store-pg"
import type { CreditRules } from "./contract"
import { pgCourseCatalogue } from "./courses"
import {
  type CreditBook,
  type CreditStore,
  DEFAULT_CREDIT_RULES,
  getsCredits,
  mayGiveBonus,
  type StoredCreditEntry,
  type StoredSanction,
  settlementEntries,
} from "./credits"
import { requireLiveAssociationActor } from "./live-actor"
import type { Record } from "./service"

type Tx = Parameters<Parameters<typeof DB.transaction>[0]>[0]
type Reader = Pick<Tx, "select">

/**
 * The rules in force. `enabled` is the switch `association-credits`, read here from its row: a charge must not depend on
 * the value in memory, a few seconds old. The one stored with the rules only says what it was when they were saved.
 */
async function readRules(reader: Reader): Promise<CreditRules> {
  const enabled = await readSwitch(reader, "association-credits")
  const [row] = await reader
    .select({ rules: associationCreditRules.rules })
    .from(associationCreditRules)
    .orderBy(desc(associationCreditRules.id))
    .limit(1)
  return { ...(row?.rules ?? DEFAULT_CREDIT_RULES), enabled }
}
const readOpened = async (reader: Reader) =>
  (
    await reader
      .select({ period: associationCreditPeriod.period, openedAt: associationCreditPeriod.openedAt })
      .from(associationCreditPeriod)
      .orderBy(asc(associationCreditPeriod.period))
  ).map(({ period, openedAt }) => ({ period, openedAt: openedAt.toISOString() }))

const toSanction = (row: typeof associationCreditSanction.$inferSelect): StoredSanction => ({
  id: row.id,
  associationId: row.associationId,
  fromPeriod: row.fromPeriod,
  periods: row.periods,
  reason: row.reason,
  actorSub: row.actorSub,
  at: row.at.toISOString(),
})

async function readBook(reader: Reader, associationId: string): Promise<CreditBook> {
  const rules = await readRules(reader)
  const opened = await readOpened(reader)
  const entries = await reader
    .select({
      entry: associationCreditEntry,
      promotionTitle: sql<string | null>`${associationPromotion.content}->>'title'`,
    })
    .from(associationCreditEntry)
    .leftJoin(associationPromotion, eq(associationPromotion.id, associationCreditEntry.promotionId))
    .where(eq(associationCreditEntry.associationId, associationId))
    .orderBy(asc(associationCreditEntry.seq))
  const sanctions = await reader
    .select()
    .from(associationCreditSanction)
    .where(eq(associationCreditSanction.associationId, associationId))
    .orderBy(asc(associationCreditSanction.at))
  return {
    associationId,
    rules,
    opened,
    entries: entries.map(({ entry: { seq: _, at, ...entry }, promotionTitle }) => ({
      ...entry,
      promotionTitle,
      at: at.toISOString(),
    })),
    sanctions: sanctions.map(toSanction),
  }
}

/**
 * An association's credits, locked until the transaction ends: every movement is decided and written under this lock.
 * Taken after the association's row, its promotions and their groups, and by an opening in ascending order of
 * association, so that two transactions never wait for each other.
 */
export async function lockedBook(tx: Tx, associationId: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`web_association_credit:${associationId}`}, 0))`)
  return readBook(tx, associationId)
}
export async function postEntries(tx: Tx, entries: StoredCreditEntry[]) {
  // One by one, so that they are numbered in this order.
  for (const { promotionTitle: _, at, ...entry } of entries)
    await tx.insert(associationCreditEntry).values({ ...entry, at: new Date(at) })
}

/** Openings and changes of the rules one at a time, and none while a registration approved at once is being saved. */
const lockPeriods = (tx: Tx, mode: "exclusive" | "shared") =>
  tx.execute(
    mode === "exclusive"
      ? sql`select pg_advisory_xact_lock(hashtextextended('web_association_credit_period', 0))`
      : sql`select pg_advisory_xact_lock_shared(hashtextextended('web_association_credit_period', 0))`
  )
/**
 * Before inserting an association already registered: an opening cannot see its row yet, so either it waits for this
 * transaction and then grants, or this one waits and finds the semester open.
 */
export const beforeRegisteredInsert = (tx: Tx) => lockPeriods(tx, "shared")

/**
 * The association was just registered or restored, or published other courses, in the same transaction and under its
 * row lock (or before anyone can see it): it gets now what an opening would give it (see `settlementEntries`). An
 * application approved while a semester is being opened may see neither: opening the semester again gives it its
 * credits.
 */
export async function settleCredits(tx: Tx, r: Record, actorSub: string) {
  if (!getsCredits(r)) return
  const rules = await readRules(tx)
  if (!rules.enabled) return
  const catalogue = mayGiveBonus(rules) && r.published?.courses.length ? await pgCourseCatalogue(tx)() : []
  const book = await lockedBook(tx, r.id)
  await postEntries(tx, settlementEntries(book, r, catalogue, { actorSub, at: new Date() }))
}

export function createCreditStore(db: typeof DB): CreditStore {
  const snapshot = <T>(read: (tx: Tx) => Promise<T>) =>
    db.transaction(read, { isolationLevel: "repeatable read", accessMode: "read only" })
  return {
    rules: () => readRules(db),
    saveRules(rules, actor, from) {
      return db.transaction(async (tx) => {
        await requireLiveAssociationActor(tx, actor)
        // One save at a time, so that each records the rules it replaced; never halfway through an opening.
        await lockPeriods(tx, "exclusive")
        const before = await readRules(tx)
        if (rules.enabled !== before.enabled)
          throw new TRPCError({ code: "BAD_REQUEST", message: "Turn credits on and off in Switches" })
        if (isDeepStrictEqual(before, rules)) return { before, changed: false }
        // Not a change of the rules: the switch may have moved since they were read.
        if (from && !isDeepStrictEqual(before, { ...from, enabled: before.enabled }))
          throw new TRPCError({ code: "CONFLICT", message: "The credit rules changed in the meantime" })
        await tx.insert(associationCreditRules).values({ rules, actorSub: actor })
        return { before, changed: true }
      })
    },
    book: (associationId) => snapshot((tx) => readBook(tx, associationId)),
    async bonusBalances(associationIds) {
      if (!associationIds.length) return new Map()
      const rows = await db
        .select({
          id: associationCreditEntry.associationId,
          bonus: sql<number>`coalesce(sum(${associationCreditEntry.amount}), 0)::int`,
        })
        .from(associationCreditEntry)
        .where(
          sql`${inArray(associationCreditEntry.associationId, associationIds)} AND ${associationCreditEntry.bucket} = 'bonus'`
        )
        .groupBy(associationCreditEntry.associationId)
      return new Map(rows.map(({ id, bonus }) => [id, bonus]))
    },
    overview: () =>
      snapshot(async (tx) => {
        const { amount, bucket, kind, period } = associationCreditEntry
        const periods = await tx.select().from(associationCreditPeriod).orderBy(desc(associationCreditPeriod.period))
        const accounts = await tx
          .select({
            id: associationCreditEntry.associationId,
            general: sql<number>`coalesce(sum(${amount}) FILTER (WHERE ${bucket} = 'general'), 0)::int`,
            bonus: sql<number>`coalesce(sum(${amount}) FILTER (WHERE ${bucket} = 'bonus'), 0)::int`,
            lastGrant: sql<string | null>`max(${period}) FILTER (WHERE ${kind} = 'grant')`,
          })
          .from(associationCreditEntry)
          .groupBy(associationCreditEntry.associationId)
        const sanctions = await tx.select().from(associationCreditSanction)
        return {
          periods: periods.map((p) => ({
            period: p.period,
            openedAt: p.openedAt.toISOString(),
            openedByName: p.openedByName,
          })),
          accounts: new Map(accounts.map(({ id, ...account }) => [id, account])),
          sanctions: sanctions.map(toSanction),
        }
      }),
    openPeriod({ period, dryRun }, actor, check, post) {
      return db.transaction(async (tx) => {
        await requireLiveAssociationActor(tx, actor.sub)
        if (!dryRun) await lockPeriods(tx, "exclusive")
        const opened = await readOpened(tx)
        check(
          await readRules(tx),
          opened.map((o) => o.period)
        )
        // Shared locks on every association, before their credits: one being registered, archived or deleted at this
        // moment is waited for, and then read as it became. A preview reads without them, so that it stops no one.
        const query = tx
          .select({ state: associationRegistry.state })
          .from(associationRegistry)
          .orderBy(associationRegistry.id)
        const records = (await (dryRun ? query : query.for("share"))).map(({ state }) => state).filter(getsCredits)
        const alreadyOpen = opened.some((o) => o.period === period)
        if (!dryRun && !alreadyOpen)
          await tx
            .insert(associationCreditPeriod)
            .values({ period, openedAt: new Date(), openedBy: actor.sub, openedByName: actor.name })
        for (const r of records) {
          const entries = post(await (dryRun ? readBook : lockedBook)(tx, r.id), r)
          if (!dryRun) await postEntries(tx, entries)
        }
        return { alreadyOpen }
      })
    },
    change(associationId, actor, operation) {
      return db.transaction(async (tx) => {
        await requireLiveAssociationActor(tx, actor)
        const [row] = await tx
          .select({ state: associationRegistry.state })
          .from(associationRegistry)
          .where(eq(associationRegistry.id, associationId))
          .for("share")
        if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Association not found" })
        const { entries, sanction, mail, result } = operation(row.state, await lockedBook(tx, associationId))
        await postEntries(tx, entries)
        if (sanction) await tx.insert(associationCreditSanction).values({ ...sanction, at: new Date(sanction.at) })
        if (mail?.length) await tx.insert(associationMail).values(mail.map((m) => ({ id: m.id, mail: m })))
        return result
      })
    },
  }
}
