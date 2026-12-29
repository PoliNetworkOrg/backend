import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { TRPCError } from "@trpc/server"
import {
  type CatalogueCourse,
  type CreditAccount,
  type CreditBreakdown,
  type CreditBucket,
  type CreditEntry,
  type CreditOpenPeriodResult,
  type CreditOverview,
  type CreditRules,
  creditBuckets,
  type PromotionCost,
  type PromotionTarget,
} from "./contract"
import { degreeCodes } from "./courses"
import { represents } from "./events"
import type { Mail, Record, Viewer } from "./service"

// Promotion credits (RRI reg. 4 art. 7 c. 4–7 and 10; see "Credits" in docs/associations/README.md): what a promotion
// costs, the semesters, and each association's ledger. Every amount is an integer in hundredths of a credit.

/** What an approval charged, saved with the promotion. */
export type FinalCost = NonNullable<PromotionCost["final"]>
/** A movement: append-only, a bucket's balance is the sum of its amounts. */
export type StoredCreditEntry = CreditEntry & { associationId: string; actorSub: string }
/** The grants of `periods` semesters from `fromPeriod` on are skipped. */
export type StoredSanction = {
  id: string
  associationId: string
  fromPeriod: string
  periods: number
  reason: string
  actorSub: string
  at: string
}
export type OpenedPeriod = { period: string; openedAt: string }
/** One association's credits, with what decides its next movements. */
export type CreditBook = {
  associationId: string
  rules: CreditRules
  /** Every semester opened, ascending. */
  opened: OpenedPeriod[]
  /** In the order they were written. */
  entries: StoredCreditEntry[]
  sanctions: StoredSanction[]
}
export type StoredCreditPeriod = CreditOverview["periods"][number]
/** What a sanction's email says to the association's responsibles. */
export type CreditNotice = {
  recipientName: string
  associationName: string
  reason: string
  /** How many semesters' credits are skipped, and the first of them. */
  semesters: number
  fromPeriod: string
  url: string
}

function fail(code: "FORBIDDEN" | "NOT_FOUND" | "CONFLICT" | "BAD_REQUEST", message: string): never {
  throw new TRPCError({ code, message })
}

/** The rules the migration seeds: the RRI's. `enabled` is the switch's default. */
export const DEFAULT_CREDIT_RULES: CreditRules = {
  enabled: false,
  semesterGrant: 300,
  semesterStarts: [
    { month: 9, day: 1 },
    { month: 2, day: 1 },
  ],
  costs: { levelGeneral: 200, courseAll: 300, examGroup: 50, courseBroadcast: 100, poliassociazioni: 0 },
  ownCourseMultiplierPercent: 50,
  bonus: { amount: 100, courseCodes: [] },
  sanctionSemesters: 2,
}

// Semesters: each is named by its first day in Europe/Rome (`2027-02-01`), one of the rules' `semesterStarts`.

type Starts = Pick<CreditRules, "semesterStarts">
const romeDay = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Rome",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
})
/** The date in Rome, `YYYY-MM-DD`. */
export const romeToday = (now: Date) => romeDay.format(now)

const pad = (n: number) => String(n).padStart(2, "0")
const startsOf = (rules: Starts, year: number) =>
  rules.semesterStarts.map((s) => `${year}-${pad(s.month)}-${pad(s.day)}`).sort()
const yearOf = (day: string) => Number(day.slice(0, 4))
/** The semester `now` falls in: the latest start on or before today in Rome. */
export function currentPeriod(rules: Starts, now: Date) {
  const today = romeToday(now)
  const starts = [...startsOf(rules, yearOf(today) - 1), ...startsOf(rules, yearOf(today))]
  // The rules have at least one start, so last year's is always there.
  return starts.filter((start) => start <= today).at(-1) ?? starts[0]
}
/** The semester after `period`. */
export function nextPeriod(rules: Starts, period: string) {
  const starts = [...startsOf(rules, yearOf(period)), ...startsOf(rules, yearOf(period) + 1)]
  return starts.find((start) => start > period) ?? starts[starts.length - 1]
}
/** How far a semester's start can move and still be the same one's. */
const MOVED_START_DAYS = 60
const daysBetween = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / 86_400_000
/**
 * Whether `start`, a start in the rules after the last semester opened, begins another one. The rules may have moved
 * the opened one's start meanwhile (1 to 15 September): the semester is already open, and its credits assigned.
 */
export function startsAnother(rules: Starts, last: string, start: string) {
  if (start <= last) return false
  const distance = daysBetween(last, start)
  const before = [...startsOf(rules, yearOf(start) - 1), ...startsOf(rules, yearOf(start))].filter((s) => s < start)
  // Nearer to the one opened than to the start before it, unless the rules' semesters are themselves that short.
  return distance > MOVED_START_DAYS || distance * 2 >= daysBetween(before.at(-1) ?? last, start)
}
/** The semester after the last one opened. */
export function followingPeriod(rules: Starts, last: string) {
  let period = nextPeriod(rules, last)
  while (!startsAnother(rules, last, period)) period = nextPeriod(rules, period)
  return period
}
/** The semester running now: the last one opened, until another one starts. */
export function runningPeriod(rules: Starts, last: string | null, now: Date) {
  const current = currentPeriod(rules, now)
  return last && !startsAnother(rules, last, current) ? last : current
}
/** Whether a date is one of the rules' semester starts. */
export const isPeriodStart = (rules: Starts, period: string) => startsOf(rules, yearOf(period)).includes(period)
/** The first `count` semesters from `from` on, `from` included while the rules still start one then. */
export function periodsFrom(rules: Starts, from: string, count: number) {
  const periods: string[] = []
  let period = isPeriodStart(rules, from) ? from : nextPeriod(rules, from)
  for (let i = 0; i < count; i++) {
    periods.push(period)
    period = nextPeriod(rules, period)
  }
  return periods
}

// The cost of a promotion: one pure function, for the estimate and for what an approval charges.

export type CostInput = {
  rules: Pick<CreditRules, "costs" | "ownCourseMultiplierPercent" | "bonus">
  /** The association's published courses: the course discount (c. 6) and the bonus (c. 7) read only these. */
  courses: readonly number[]
  catalogue: readonly CatalogueCourse[]
  /** The courses whose tracks list an exam in the last year loaded, for an exam target without a course. */
  examCourses: ReadonlyMap<string, readonly number[]>
  /** What the bonus bucket holds: targets use it in order, each whole or not at all. */
  bonusBalance: number
  /** At approval, the confirmed groups of each target; the estimate counts the chosen ones, or one when there are none. */
  groupCount?: (targetIndex: number) => number
  /** At approval, the reviewer's price of each "other" target; unpriced in the estimate. */
  otherPrices?: ReadonlyMap<number, number>
}

/** The course or courses a target's discount and bonus look at. */
function targetCourses(target: PromotionTarget, examCourses: CostInput["examCourses"]): readonly number[] {
  switch (target.kind) {
    case "courseBroadcast":
    case "courseAll":
      return [target.courseCode]
    case "examGroup":
      return target.courseCode !== null ? [target.courseCode] : (examCourses.get(target.examCode) ?? [])
    default:
      return []
  }
}

/**
 * Each target's cost (c. 5): PoliAssociazioni, a course's broadcast channel and all of a course's groups are flat; a
 * level's general groups and exam groups are per group, Telegram and WhatsApp alike; "other" is the reviewer's price. In a course the association
 * publishes, by either of its degree's codes, it's multiplied by `ownCourseMultiplierPercent` (c. 6). A target is paid
 * from the bonus when its course is also one of the bonus's (c. 7) and the bonus left covers it whole; otherwise from
 * the general credits.
 */
export function promotionCost(
  targets: readonly PromotionTarget[],
  input: CostInput
): Pick<PromotionCost, "estimate" | "unpriced" | "breakdown"> {
  const { costs, ownCourseMultiplierPercent, bonus } = input.rules
  const published = degreeCodes(input.courses, input.catalogue)
  const eligible = degreeCodes(bonus.courseCodes, input.catalogue)
  let bonusLeft = Math.max(0, input.bonusBalance)
  const breakdown = targets.map((target, targetIndex): CreditBreakdown => {
    const base =
      target.kind === "other"
        ? (input.otherPrices?.get(targetIndex) ?? null)
        : target.kind === "levelGeneral" || target.kind === "examGroup"
          ? costs[target.kind] * (input.groupCount?.(targetIndex) ?? (target.groups?.length || 1))
          : costs[target.kind]
    if (base === null) return { targetIndex, amount: null, multiplied: false, bucket: "general" }
    const own = targetCourses(target, input.examCourses).filter((code) => published.has(code))
    const multiplied = own.length > 0
    const amount = multiplied ? Math.round((base * ownCourseMultiplierPercent) / 100) : base
    const paidByBonus = amount > 0 && amount <= bonusLeft && own.some((code) => eligible.has(code))
    if (paidByBonus) bonusLeft -= amount
    return { targetIndex, amount, multiplied, bucket: paidByBonus ? "bonus" : "general" }
  })
  return {
    estimate: breakdown.reduce((sum, b) => sum + (b.amount ?? 0), 0),
    unpriced: breakdown.some((b) => b.amount === null),
    breakdown,
  }
}

/** What a cost takes from each bucket. */
export function bucketTotals(breakdown: readonly CreditBreakdown[]) {
  const totals = { general: 0, bonus: 0 }
  for (const b of breakdown) totals[b.bucket] += b.amount ?? 0
  return totals
}

/** What prices promotions, read before any lock: null with credits off, when nothing is priced, checked or charged. */
export type Pricing = {
  rules: CreditRules
  catalogue: readonly CatalogueCourse[]
  /** An exam read after it, by a target changed since, is missing: that target is priced in full. */
  examCourses: ReadonlyMap<string, readonly number[]>
}
export type PricingSources = {
  rules(): Promise<CreditRules>
  catalogue(): Promise<CatalogueCourse[]>
  /** The courses whose tracks list each of these exams in the last academic year loaded. */
  examCourses(codes: string[]): Promise<Map<string, number[]>>
}
export type LoadPricing = (contents: { targets: readonly PromotionTarget[] }[]) => Promise<Pricing | null>
export function createPricing(sources: PricingSources): LoadPricing {
  return async (contents) => {
    const rules = await sources.rules()
    if (!rules.enabled) return null
    const exams = new Set(
      contents.flatMap((c) =>
        c.targets.flatMap((t) => (t.kind === "examGroup" && t.courseCode === null ? [t.examCode] : []))
      )
    )
    const [catalogue, examCourses] = await Promise.all([
      sources.catalogue(),
      exams.size ? sources.examCourses([...exams]) : new Map<string, number[]>(),
    ])
    return { rules, catalogue, examCourses }
  }
}

const publishedCourses = (r: Pick<Record, "published">) => r.published?.courses ?? []
type Priced = { content: { targets: readonly PromotionTarget[] } }
export const estimateCost = (p: Priced, r: Record, pricing: Pricing, bonusBalance: number) =>
  promotionCost(p.content.targets, { ...pricing, courses: publishedCourses(r), bonusBalance })
type Submitted = Priced & { id: string; createdAt: string }
/**
 * What submitted requests are expected to take from each bucket: priced together, as they share one bonus, and always
 * in the same order, as the order decides which of them the bonus covers.
 */
export function expectedUsage(submitted: readonly Submitted[], r: Record, pricing: Pricing, bonusBalance: number) {
  const targets = [...submitted]
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    .flatMap((p) => p.content.targets)
  return bucketTotals(estimateCost({ content: { targets } }, r, pricing, bonusBalance).breakdown)
}

// The ledger. These read a book and return the movements to write, under the association's lock (see credits-pg.ts).

export function balanceOf(book: Pick<CreditBook, "entries">) {
  const balance = { general: 0, bonus: 0 }
  for (const e of book.entries) balance[e.bucket] += e.amount
  return balance
}
const lastOpened = (book: Pick<CreditBook, "opened">) => book.opened.at(-1)?.period ?? null
/** The semester a debit, an adjustment or a sanction belongs to: the last one opened, or today's before the first. */
export const ledgerPeriod = (book: Pick<CreditBook, "opened" | "rules">, now: Date) =>
  lastOpened(book) ?? currentPeriod(book.rules, now)

type By = { actorSub: string; at: Date }
const newEntry = (
  associationId: string,
  { actorSub, at }: By,
  entry: Pick<StoredCreditEntry, "period" | "kind" | "bucket" | "amount"> & Partial<StoredCreditEntry>
): StoredCreditEntry => ({
  id: randomUUID(),
  associationId,
  actorSub,
  at: at.toISOString(),
  promotionId: null,
  promotionTitle: null,
  reversesId: null,
  reason: null,
  ...entry,
})

/**
 * The semesters opened since a sanction, which skips the first `periods` of them. It counts openings, not dates: the
 * rules may move the semesters' starts while it lasts.
 */
const openedSince = (opened: readonly OpenedPeriod[], s: StoredSanction) =>
  opened
    .filter((o) => o.period >= s.fromPeriod || Date.parse(o.openedAt) > Date.parse(s.at))
    .map(({ period }) => period)
/** Whether a sanction skips `period`, the last semester opened or the one being opened; the one it came in, too. */
const sanctionedIn = ({ opened, sanctions }: Pick<CreditBook, "opened" | "sanctions">, period: string) =>
  sanctions.some((s) => {
    const since = openedSince(opened, s)
    return (opened.some((o) => o.period === period) ? since.indexOf(period) : since.length) < s.periods
  })
/** The sanction still skipping a semester from today's on, the one that ends last if more than one, and its last. */
export function sanctionInForce(
  { opened, rules, sanctions }: Pick<CreditBook, "opened" | "rules" | "sanctions">,
  now: Date
) {
  const last = lastOpened({ opened })
  const current = runningPeriod(rules, last, now)
  const next = last ? followingPeriod(rules, last) : current
  return (
    sanctions
      .flatMap((s) => {
        const since = openedSince(opened, s)
        // Those still to open are expected at the rules' dates.
        const until = [
          ...since,
          ...periodsFrom(rules, next > current ? next : current, Math.max(0, s.periods - since.length)),
        ][s.periods - 1]
        return until && until >= current ? [{ ...s, until }] : []
      })
      .sort((a, b) => a.until.localeCompare(b.until) || Date.parse(a.at) - Date.parse(b.at))
      .at(-1) ?? null
  )
}

/** The bonus is for associations publishing one of its courses (c. 7). */
const eligibleForBonus = (rules: CreditRules, r: Record, catalogue: readonly CatalogueCourse[]) => {
  if (!rules.bonus.amount) return false
  const eligible = degreeCodes(rules.bonus.courseCodes, catalogue)
  return publishedCourses(r).some((code) => eligible.has(code))
}
/** Whether a semester's movements need the catalogue: without a bonus course, no one gets the bonus. */
export const mayGiveBonus = (rules: CreditRules) => rules.bonus.amount > 0 && rules.bonus.courseCodes.length > 0

/**
 * What opening `period` writes for an association: what is left of the semesters before it expires, as credits don't
 * accumulate, then its grant and, for a bonus course, the bonus, which a sanction skips. Only what it still lacks, so
 * running it again adds nothing.
 */
export function semesterEntries(
  book: CreditBook,
  r: Record,
  period: string,
  catalogue: readonly CatalogueCourse[],
  by: By
) {
  const has = (kind: CreditEntry["kind"], bucket: CreditBucket) =>
    book.entries.some((e) => e.period === period && e.kind === kind && e.bucket === bucket)
  const sanctioned = sanctionedIn(book, period)
  const entries: StoredCreditEntry[] = []
  const balance = balanceOf(book)
  const before = balanceOf({ entries: book.entries.filter((e) => e.period < period) })
  for (const bucket of creditBuckets) {
    const left = Math.min(balance[bucket], before[bucket])
    if (left > 0 && !has("expiry", bucket))
      entries.push(newEntry(r.id, by, { period, kind: "expiry", bucket, amount: -left }))
  }
  const { semesterGrant, bonus } = book.rules
  if (!sanctioned && semesterGrant > 0 && !has("grant", "general"))
    entries.push(newEntry(r.id, by, { period, kind: "grant", bucket: "general", amount: semesterGrant }))
  if (!sanctioned && !has("bonus", "bonus") && eligibleForBonus(book.rules, r, catalogue))
    entries.push(newEntry(r.id, by, { period, kind: "bonus", bucket: "bonus", amount: bonus.amount }))
  return { entries, sanctioned }
}

/**
 * What an association gets outside an opening, once it is registered or restored or publishes other courses: what it
 * lacks of the last semester opened, or only the expiry of what it had left if that semester is over.
 */
export function settlementEntries(book: CreditBook, r: Record, catalogue: readonly CatalogueCourse[], by: By) {
  const period = lastOpened(book)
  if (!period || !book.rules.enabled) return []
  const { entries } = semesterEntries(book, r, period, catalogue, by)
  return period === runningPeriod(book.rules, period, by.at) ? entries : entries.filter((e) => e.kind === "expiry")
}

/** The movements an approval's cost writes, one per bucket it takes from. */
export const debitEntries = (
  associationId: string,
  promotion: { id: string; title: string },
  cost: FinalCost,
  by: By
) => {
  const needs = bucketTotals(cost.breakdown)
  return creditBuckets.flatMap((bucket) =>
    needs[bucket] > 0
      ? [
          newEntry(associationId, by, {
            period: cost.period,
            kind: "debit",
            bucket,
            amount: -needs[bucket],
            promotionId: promotion.id,
            promotionTitle: promotion.title,
          }),
        ]
      : []
  )
}

/**
 * A promotion charged and then rejected or withdrawn: its debits come back unless a later semester was opened, when
 * they would have expired, or the association was sanctioned since, which took all it had. After a merge the debits
 * stay with the association that was charged, whose credits ended with it: nothing comes back to the other.
 */
export function releaseEntries(book: CreditBook, promotionId: string, by: By) {
  const debits = book.entries.filter((e) => e.promotionId === promotionId && e.kind === "debit")
  const opened = lastOpened(book)
  const returned =
    debits.length > 0 &&
    debits.every(
      (d) => (!opened || d.period >= opened) && !book.sanctions.some((s) => Date.parse(s.at) >= Date.parse(d.at))
    )
  return {
    outcome: returned ? ("returned" as const) : ("notReturned" as const),
    entries: returned
      ? debits.map((d) =>
          newEntry(d.associationId, by, {
            period: d.period,
            kind: "reversal",
            bucket: d.bucket,
            amount: -d.amount,
            promotionId,
            promotionTitle: d.promotionTitle,
            reversesId: d.id,
          })
        )
      : [],
  }
}

/**
 * The rules to save over those in force, which keep their `enabled`: only the switch changes it, so asking for another
 * one is refused. Not when it only moved since the caller read `from`, which is no change of theirs. Refused too when
 * the rest of those in force is no longer `from`'s, unless it is already what is asked for.
 */
export function rulesToSave(before: CreditRules, rules: CreditRules, from?: CreditRules): CreditRules {
  if (rules.enabled !== (from ?? before).enabled) fail("BAD_REQUEST", "Turn credits on and off in Switches")
  const { enabled } = before
  const saved = { ...rules, enabled }
  if (from && !isDeepStrictEqual(before, saved) && !isDeepStrictEqual(before, { ...from, enabled }))
    fail("CONFLICT", "The credit rules changed in the meantime")
  return saved
}

export type CreditStore = {
  rules(): Promise<CreditRules>
  /**
   * Adds what `rulesToSave` makes of the rules as the latest, unless they are the same; returns them and those before.
   */
  saveRules(
    rules: CreditRules,
    actor: string,
    from?: CreditRules
  ): Promise<{ rules: CreditRules; before: CreditRules; changed: boolean }>
  /** An association's credits, in one snapshot. */
  book(associationId: string): Promise<CreditBook>
  /** What each association's bonus bucket holds. */
  bonusBalances(associationIds: string[]): Promise<Map<string, number>>
  /** The semesters opened, newest first, each association's balances and last grant, and every sanction. */
  overview(): Promise<{
    periods: StoredCreditPeriod[]
    accounts: Map<string, { general: number; bonus: number; lastGrant: string | null }>
    sanctions: StoredSanction[]
  }>
  /**
   * Opens a semester, one opening at a time: `check` reads the rules and the semesters opened and refuses, `post` what
   * each association that gets credits is owed. With `dryRun`, nothing is written.
   */
  openPeriod(
    input: { period: string; dryRun: boolean },
    actor: { sub: string; name: string },
    check: (rules: CreditRules, opened: string[]) => void,
    post: (book: CreditBook, r: Record) => StoredCreditEntry[]
  ): Promise<{ alreadyOpen: boolean }>
  /** Changes an association's credits under its lock: writes the movements, the sanction and the emails returned. */
  change<T>(
    associationId: string,
    actor: string,
    operation: (r: Record, book: CreditBook) => CreditChange<T>
  ): Promise<T>
}
export type CreditChange<T> = { entries: StoredCreditEntry[]; sanction?: StoredSanction; mail?: Mail[]; result: T }

export type CreditDependencies = {
  store: CreditStore
  registry: { get(id: string): Promise<Record | null>; list(): Promise<Record[]> }
  catalogue(): Promise<CatalogueCourse[]>
  /** An association's submitted promotions. */
  submitted(associationId: string): Promise<Submitted[]>
  pricing: LoadPricing
  dashboardUrl: string
}

/** An association with an approved registration that is neither archived nor deleted: those a semester's credits go to. */
export const getsCredits = (r: Record) => r.registered && r.status !== "archived" && !r.deletedAt

export function createCreditService(deps: CreditDependencies) {
  const { store, registry } = deps
  const requireManager = (v: Viewer) => {
    if (!v.creditsManager) fail("FORBIDDEN", "Credit management permission is required")
  }
  const requireAccount = (r: Record) => {
    if (r.deletedAt) fail("NOT_FOUND", "Association not found")
    if (!r.registered) fail("BAD_REQUEST", "Only registered associations have credits")
  }

  return {
    /** The rules in force, which every signed-in account may read: they are the RRI's costs. */
    rules: () => store.rules(),
    /** Past movements keep the amounts they were written with. */
    async saveRules(v: Viewer, rules: CreditRules, from?: CreditRules) {
      requireManager(v)
      if (rules.bonus.courseCodes.length) {
        const known = new Set((await deps.catalogue()).map((course) => course.code))
        for (const code of rules.bonus.courseCodes) if (!known.has(code)) fail("BAD_REQUEST", `Unknown course ${code}`)
      }
      return store.saveRules(rules, v.sub, from)
    },
    /** For the association's representatives, operators, promotion reviewers and credit managers. */
    async account(v: Viewer, associationId: string): Promise<CreditAccount> {
      const r = await registry.get(associationId)
      if (!r || r.deletedAt || !(represents(r, v.sub) || v.operator || v.promotionReviewer || v.creditsManager))
        fail("NOT_FOUND", "Association not found")
      requireAccount(r)
      const [book, submitted] = await Promise.all([store.book(associationId), deps.submitted(associationId)])
      const pricing = await deps.pricing(submitted.map((p) => p.content))
      const balance = balanceOf(book)
      const sanction = sanctionInForce(book, new Date())
      return {
        associationId,
        period: lastOpened(book),
        balance,
        expected: pricing ? expectedUsage(submitted, r, pricing, balance.bonus) : { general: 0, bonus: 0 },
        courses: publishedCourses(r),
        sanction: sanction && {
          fromPeriod: sanction.fromPeriod,
          periods: sanction.periods,
          reason: sanction.reason,
          at: sanction.at,
        },
        entries: book.entries.toReversed().map(({ associationId: _, actorSub: __, ...e }) => e),
      }
    },
    async overview(v: Viewer): Promise<CreditOverview> {
      requireManager(v)
      const [rules, { periods, accounts, sanctions }, records] = await Promise.all([
        store.rules(),
        store.overview(),
        registry.list(),
      ])
      const now = new Date()
      const opened = periods.toReversed()
      const current = runningPeriod(rules, lastOpened({ opened }), now)
      return {
        current,
        open: periods.some((p) => p.period === current),
        periods,
        associations: records
          .filter((r) => r.registered && !r.deletedAt)
          .sort((a, b) => a.profile.name.localeCompare(b.profile.name, "it"))
          .map((r) => {
            const { general = 0, bonus = 0, lastGrant = null } = accounts.get(r.id) ?? {}
            const own = sanctions.filter((s) => s.associationId === r.id)
            return {
              associationId: r.id,
              name: r.profile.name,
              general,
              bonus,
              lastGrant,
              sanctionedUntil: sanctionInForce({ opened, rules, sanctions: own }, now)?.until ?? null,
            }
          }),
      }
    },
    /**
     * Assigns a semester's credits to every association that gets them (see `semesterEntries`). Run again, only those
     * still without theirs get them, as after the rules changed. `dryRun` only counts. `changed` lists the associations
     * whose credits moved, also only because what they had left expired: the audit records each.
     */
    async openPeriod(
      v: Viewer,
      input: { period: string; dryRun: boolean }
    ): Promise<CreditOpenPeriodResult & { changed: string[] }> {
      requireManager(v)
      const { period } = input
      const catalogue = await deps.catalogue()
      const by = { actorSub: v.sub, at: new Date() }
      const counts = { granted: 0, bonus: 0, sanctioned: 0 }
      const changed: string[] = []
      const { alreadyOpen } = await store.openPeriod(
        input,
        v,
        (rules, opened) => {
          if (!rules.enabled) fail("BAD_REQUEST", "Turn credits on before opening a semester")
          // One already open can be opened again, for those still without their credits, wherever its start moved.
          if (!opened.includes(period) && !isPeriodStart(rules, period))
            fail("BAD_REQUEST", "Choose the first day of a semester in the rules")
          if (period > romeToday(by.at)) fail("BAD_REQUEST", "This semester has not started yet")
          const last = opened.at(-1)
          if (!last || last === period) return
          if (last > period) fail("BAD_REQUEST", "A later semester is already open")
          if (!startsAnother(rules, last, period))
            fail("BAD_REQUEST", "This semester is already open, from its start before the rules changed")
        },
        (book, r) => {
          const { entries, sanctioned } = semesterEntries(book, r, period, catalogue, by)
          if (sanctioned) counts.sanctioned++
          if (entries.some((e) => e.kind === "grant")) counts.granted++
          if (entries.some((e) => e.kind === "bonus")) counts.bonus++
          if (entries.length) changed.push(r.id)
          return entries
        }
      )
      return { ...input, alreadyOpen, ...counts, changed: input.dryRun ? [] : changed }
    },
    /**
     * Adds or takes credits from one bucket, with a reason the association reads; never below zero. `id` names the
     * movement: sent again, as when the answer was lost, it writes nothing and answers null.
     */
    async adjust(
      v: Viewer,
      {
        associationId,
        bucket,
        amount,
        reason,
        id = randomUUID(),
      }: { associationId: string; bucket: CreditBucket; amount: number; reason: string; id?: string }
    ) {
      requireManager(v)
      return store.change(associationId, v.sub, (r, book) => {
        requireAccount(r)
        const written = book.entries.find((e) => e.id === id)
        if (written) {
          if (written.bucket !== bucket || written.amount !== amount || written.reason !== reason)
            fail("CONFLICT", "This adjustment was already recorded with other values")
          return { entries: [], result: null }
        }
        if (balanceOf(book)[bucket] + amount < 0) fail("BAD_REQUEST", "A balance cannot go below zero")
        const at = new Date()
        const period = ledgerPeriod(book, at)
        return {
          entries: [
            newEntry(r.id, { actorSub: v.sub, at }, { id, period, kind: "adjustment", bucket, amount, reason }),
          ],
          result: { associationId, bucket, amount, period },
        }
      })
    },
    /**
     * A violation (c. 10): both buckets to zero now, and the next `sanctionSemesters` semesters give nothing. As with
     * an adjustment, one with an `id` already recorded sanctions no further and answers null.
     */
    async sanction(
      v: Viewer,
      { associationId, reason, id = randomUUID() }: { associationId: string; reason: string; id?: string }
    ) {
      requireManager(v)
      return store.change(associationId, v.sub, (r, book) => {
        requireAccount(r)
        const written = book.sanctions.find((s) => s.id === id)
        if (written) {
          if (written.reason !== reason) fail("CONFLICT", "This sanction was already recorded with another reason")
          return { entries: [], result: null }
        }
        const by = { actorSub: v.sub, at: new Date() }
        const balance = balanceOf(book)
        const period = ledgerPeriod(book, by.at)
        const last = lastOpened(book)
        const fromPeriod = last ? followingPeriod(book.rules, last) : currentPeriod(book.rules, by.at)
        const periods = book.rules.sanctionSemesters
        return {
          entries: creditBuckets.flatMap((bucket) =>
            balance[bucket] > 0
              ? [newEntry(r.id, by, { period, kind: "sanction", bucket, amount: -balance[bucket], reason })]
              : []
          ),
          sanction: { id, associationId, fromPeriod, periods, reason, actorSub: v.sub, at: by.at.toISOString() },
          mail: sanctionMail(r, { reason, semesters: periods, fromPeriod }),
          result: { associationId, period, ...balance, fromPeriod, periods },
        }
      })
    },
  }

  /** To every responsible: the outbox reads their address, and checks they still represent the association, on sending. */
  function sanctionMail(r: Record, notice: Pick<CreditNotice, "reason" | "semesters" | "fromPeriod">): Mail[] {
    return r.members
      .filter((m) => m.role === "responsible" && represents(r, m.sub))
      .map((m) => ({
        id: randomUUID(),
        to: "",
        subject: `Crediti azzerati — ${r.profile.name}`,
        text: "",
        recipient: { associationId: r.id, sub: m.sub },
        credits: {
          ...notice,
          recipientName: m.name,
          associationName: r.profile.name,
          url: `${deps.dashboardUrl}/dashboard/associations/${r.id}?tab=crediti`,
        },
      }))
  }
}
