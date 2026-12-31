import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { PromotionContent, PromotionTarget } from "@/associations/contract"
import { creditRulesSchema } from "@/associations/contract"
import {
  type CostInput,
  currentPeriod,
  DEFAULT_CREDIT_RULES,
  expectedUsage,
  followingPeriod,
  nextPeriod,
  periodsFrom,
  promotionCost,
  runningPeriod,
  settlementEntries,
} from "@/associations/credits"
import type { Viewer } from "@/associations/service"
import { collaborator, outsider, owner, staff } from "./associations-fixture"
import {
  course,
  GROUPS,
  inDays,
  infoGroup,
  manager,
  promotionHarness,
  reviewer,
  WHATSAPP,
} from "./associations-promotions-fixture"

const ON = { ...DEFAULT_CREDIT_RULES, enabled: true }
const PERIOD = "2027-02-01"
const at = (day: string) => vi.setSystemTime(new Date(`${day}T12:00:00Z`))
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] })
  at("2027-03-10")
})
afterEach(() => void vi.useRealTimers())

const level: PromotionTarget = { kind: "levelGeneral", level: "bachelor" }
const other: PromotionTarget = { kind: "other", description: "Un altro gruppo" }
const broadcast = (courseCode: number): PromotionTarget => ({ kind: "courseBroadcast", courseCode })
const exam = (courseCode: number | null): PromotionTarget => ({
  kind: "examGroup",
  courseCode,
  examCode: "088983",
})

/** A target with groups chosen on both platforms, Telegram's and WhatsApp's in turn. */
const chose = (target: PromotionTarget, count: number): PromotionTarget =>
  ({
    ...target,
    groups: Array.from({ length: count }, (_, i) => ({
      platform: i % 2 ? "wa" : "tg",
      id: i + 1,
      title: `Gruppo ${i}`,
    })),
  }) as PromotionTarget

describe("The cost of a promotion", () => {
  const catalogue = [
    course(531, true, "Ingegneria Informatica"),
    course(358, true, "Ingegneria Informatica"),
    course(362),
    course(400),
  ]
  const cost = (targets: PromotionTarget[], input: Partial<CostInput> = {}) =>
    promotionCost(targets, {
      rules: DEFAULT_CREDIT_RULES,
      courses: [],
      catalogue,
      examCourses: new Map([["088983", [358, 400]]]),
      bonusBalance: 0,
      ...input,
    })
  const three = () => 3
  it.each<[string, PromotionTarget, Partial<CostInput>, number, boolean]>([
    ["PoliAssociazioni is free", { kind: "poliassociazioni" }, {}, 0, false],
    ["a level's general group", level, {}, 200, false],
    ["a level's general groups, each", level, { groupCount: three }, 600, false],
    ["the exam groups chosen, each", chose(exam(null), 2), {}, 100, false],
    ["the exam groups chosen, half in an own course", chose(exam(null), 2), { courses: [531] }, 50, true],
    ["the level's groups chosen, each", chose(level, 2), {}, 400, false],
    ["some of a course's groups, as all", chose({ kind: "courseAll", courseCode: 362 }, 2), {}, 300, false],
    [
      "some of an own course's groups, as all",
      chose({ kind: "courseAll", courseCode: 362 }, 2),
      { courses: [362] },
      150,
      true,
    ],
    ["the confirmed groups, not the chosen ones", chose(exam(null), 2), { groupCount: three }, 150, false],
    ["all of a course's groups, flat", { kind: "courseAll", courseCode: 362 }, { groupCount: three }, 300, false],
    ["a course's broadcast channel, flat", broadcast(362), { groupCount: three }, 100, false],
    ["an exam group", exam(null), {}, 50, false],
    ["exam groups, each", exam(362), { groupCount: three }, 150, false],
    ["half in the association's own course", { kind: "courseAll", courseCode: 362 }, { courses: [362] }, 150, true],
    ["full in another course", broadcast(362), { courses: [400] }, 100, false],
    ["half in the same degree under another code", broadcast(358), { courses: [531] }, 50, true],
    ["half for an exam in an own course's tracks", exam(null), { courses: [531] }, 25, true],
    ["the exam's course, not its tracks, when it names one", exam(362), { courses: [531] }, 50, false],
    ["never half for a level", level, { courses: [362, 531] }, 200, false],
    ["the reviewer's price of anything else", other, { otherPrices: new Map([[0, 120]]) }, 120, false],
  ])("%s", (_name, target, input, amount, multiplied) => {
    expect(cost([target], input)).toEqual({
      estimate: amount,
      unpriced: false,
      breakdown: [{ targetIndex: 0, amount, multiplied, bucket: "general" }],
    })
  })

  it("leaves what only the reviewer prices out of the estimate", () => {
    expect(cost([broadcast(362), other])).toMatchObject({
      estimate: 100,
      unpriced: true,
      breakdown: [{ amount: 100 }, { amount: null, bucket: "general" }],
    })
  })

  it("takes from the bonus only whole targets, in an own course that is one of the bonus's", () => {
    const rules = { ...DEFAULT_CREDIT_RULES, bonus: { amount: 100, courseCodes: [358] } }
    const buckets = (targets: PromotionTarget[], input: Partial<CostInput>) =>
      cost(targets, { rules, ...input }).breakdown.map((b) => b.bucket)
    const own = { courses: [531], bonusBalance: 100 }
    expect(buckets([broadcast(531), broadcast(358), broadcast(531)], own)).toEqual(["bonus", "bonus", "general"])
    // 1.5 credits don't fit in the bonus: none of it is taken from there, and a smaller target after it is.
    expect(buckets([{ kind: "courseAll", courseCode: 531 }, broadcast(531)], own)).toEqual(["general", "bonus"])
    expect(buckets([broadcast(531)], { ...own, courses: [] })).toEqual(["general"])
    expect(buckets([broadcast(362)], { courses: [362], bonusBalance: 100 })).toEqual(["general"])
    expect(buckets([level, { kind: "poliassociazioni" }], own)).toEqual(["general", "general"])
  })
})

describe("Semesters", () => {
  it.each([
    ["2027-01-31T22:59:59Z", "2026-09-01"],
    // Midnight in Rome, still the day before in UTC.
    ["2027-01-31T23:00:00Z", "2027-02-01"],
    ["2027-08-31T21:59:59Z", "2027-02-01"],
    ["2027-08-31T22:00:00Z", "2027-09-01"],
    ["2027-01-01T12:00:00Z", "2026-09-01"],
  ])("at %s, the semester is %s", (now, period) => {
    expect(currentPeriod(ON, new Date(now))).toBe(period)
  })
  it("follow one another across years, whatever the rules' order", () => {
    expect(nextPeriod(ON, "2026-09-01")).toBe("2027-02-01")
    expect(nextPeriod(ON, "2027-02-01")).toBe("2027-09-01")
    expect(periodsFrom(ON, "2026-09-01", 3)).toEqual(["2026-09-01", "2027-02-01", "2027-09-01"])
    expect(periodsFrom({ semesterStarts: [{ month: 10, day: 1 }] }, "2026-09-01", 2)).toEqual([
      "2026-10-01",
      "2027-10-01",
    ])
  })
  it.each([
    ["1 September", [2, 1], [9, 1], "2028-02-01"],
    ["moved later", [2, 1], [9, 15], "2028-02-01"],
    ["moved earlier", [2, 1], [8, 25], "2028-02-01"],
    ["both moved", [1, 20], [9, 15], "2028-01-20"],
  ])("opened on 1 September runs until the next one, with its start %s", (_name, second, first, next) => {
    const start = ([month, day]: number[]) => ({ month, day })
    const rules = { semesterStarts: [start(second), start(first)] }
    const last = "2027-09-01"
    for (const day of ["2027-09-02", "2027-09-20", "2027-12-31"])
      expect(runningPeriod(rules, last, new Date(`${day}T12:00:00Z`))).toBe(last)
    expect(followingPeriod(rules, last)).toBe(next)
    expect(runningPeriod(rules, last, new Date(`${next}T12:00:00Z`))).toBe(next)
  })
  it("another start ends the one open, when it's months later or the rules' semesters are short", () => {
    const starts = (...days: number[][]) => ({ semesterStarts: days.map(([month, day]) => ({ month, day })) })
    expect(followingPeriod(starts([1, 1]), "2027-09-01")).toBe("2028-01-01")
    expect(followingPeriod(starts([2, 1], [9, 1], [10, 1]), "2027-09-01")).toBe("2027-10-01")
    expect(runningPeriod(starts([2, 1]), null, new Date("2027-09-02T12:00:00Z"))).toBe("2027-02-01")
  })
  it("start on days every year has, each once", () => {
    const rules = (semesterStarts: { month: number; day: number }[]) =>
      creditRulesSchema.safeParse({ ...ON, semesterStarts }).success
    expect(rules([{ month: 2, day: 28 }])).toBe(true)
    expect(rules([{ month: 2, day: 29 }])).toBe(false)
    expect(rules([{ month: 4, day: 31 }])).toBe(false)
    expect(rules([])).toBe(false)
    expect(
      rules([
        { month: 9, day: 1 },
        { month: 9, day: 1 },
      ])
    ).toBe(false)
  })
})

/** Credits on, one association publishing Ingegneria Informatica, and the semester open. */
async function open(rules = ON) {
  const t = promotionHarness()
  const associationId = await t.association()
  t.h.rows.get(associationId)!.published = { ...t.h.rows.get(associationId)!.profile, courses: [531] }
  t.credit.rules = rules
  await t.credits.openPeriod(manager, { period: PERIOD, dryRun: false })
  return { ...t, associationId }
}
const content = (targets: PromotionTarget[]): Partial<PromotionContent> => ({
  targets,
  desiredAt: "2027-03-30T10:00:00.000Z",
})
const groupsFor = (targets: PromotionTarget[]) =>
  targets.map((_, targetIndex) => ({
    targetIndex,
    telegramId: [GROUPS.info, GROUPS.math, GROUPS.exam][targetIndex],
    title: "Group",
  }))

describe("Opening a semester", () => {
  it("grants once, however many times it runs", async () => {
    const t = await open()
    expect(t.credit.entries.map((e) => [e.kind, e.bucket, e.amount, e.period])).toEqual([
      ["grant", "general", 300, PERIOD],
    ])
    expect(await t.credits.openPeriod(manager, { period: PERIOD, dryRun: false })).toEqual({
      period: PERIOD,
      dryRun: false,
      alreadyOpen: true,
      granted: 0,
      bonus: 0,
      sanctioned: 0,
      changed: [],
    })
    expect(t.credit.entries).toHaveLength(1)
    // An association registered meanwhile gets its own.
    const late = await t.association()
    expect(await t.credits.openPeriod(manager, { period: PERIOD, dryRun: false })).toMatchObject({
      granted: 1,
      changed: [late],
    })
    expect(t.balance(late, "general")).toBe(300)
  })

  it("lets what is left expire: credits don't accumulate", async () => {
    const t = await open()
    await t.credits.adjust(manager, { associationId: t.associationId, bucket: "bonus", amount: 40, reason: "Errore" })
    at("2027-09-02")
    await t.credits.openPeriod(manager, { period: "2027-09-01", dryRun: false })
    expect(t.credit.entries.slice(2).map((e) => [e.kind, e.bucket, e.amount, e.period])).toEqual([
      ["expiry", "general", -300, "2027-09-01"],
      ["expiry", "bonus", -40, "2027-09-01"],
      ["grant", "general", 300, "2027-09-01"],
    ])
    expect(t.balance(t.associationId, "general")).toBe(300)
    expect(t.balance(t.associationId, "bonus")).toBe(0)
  })

  it("gives the bonus only to associations of its courses, by degree", async () => {
    const t = promotionHarness()
    const small = await t.association()
    const large = await t.association()
    t.h.rows.get(small)!.published = { ...t.h.rows.get(small)!.profile, courses: [531] }
    t.h.rows.get(large)!.published = { ...t.h.rows.get(large)!.profile, courses: [362] }
    // Courses proposed but not published yet don't count.
    t.h.rows.get(large)!.profile = { ...t.h.rows.get(large)!.profile, courses: [358] }
    t.credit.rules = { ...ON, bonus: { amount: 100, courseCodes: [358] } }
    expect(await t.credits.openPeriod(manager, { period: PERIOD, dryRun: false })).toMatchObject({
      granted: 2,
      bonus: 1,
    })
    expect([t.balance(small, "bonus"), t.balance(large, "bonus")]).toEqual([100, 0])
  })

  it("skips archived and deleted associations, and a sanctioned one for exactly the semesters in the rules", async () => {
    const t = await open()
    const archived = await t.association()
    const deleted = await t.association()
    t.h.rows.get(archived)!.status = "archived"
    t.h.rows.get(deleted)!.deletedAt = new Date().toISOString()
    await t.credits.sanction(manager, { associationId: t.associationId, reason: "Messaggi non autorizzati" })
    expect(t.balance(t.associationId, "general")).toBe(0)
    const grants: string[] = []
    for (const [day, period] of [
      ["2027-09-02", "2027-09-01"],
      ["2028-02-02", "2028-02-01"],
      ["2028-09-02", "2028-09-01"],
    ]) {
      at(day)
      const { granted, sanctioned } = await t.credits.openPeriod(manager, { period, dryRun: false })
      grants.push(`${period} ${granted} ${sanctioned}`)
    }
    expect(grants).toEqual(["2027-09-01 0 1", "2028-02-01 0 1", "2028-09-01 1 0"])
    expect([t.balance(archived, "general"), t.balance(deleted, "general")]).toEqual([0, 0])
  })

  it("counts the semesters a sanction skips by opening, however the rules move their starts", async () => {
    for (const day of [25, 15]) {
      const t = await open()
      const { associationId } = t
      await t.credits.sanction(manager, { associationId, reason: "Violazione" })
      const semester = async (period: string) => {
        at(period)
        return (await t.credits.openPeriod(manager, { period, dryRun: false })).sanctioned
      }
      const until = async () => (await t.credits.overview(manager)).associations[0]?.sanctionedUntil
      const second = { month: 2, day: 1 }
      const skipped: number[] = []
      if (day === 25) {
        // Moved earlier before the first one opens.
        await t.credits.saveRules(manager, { ...ON, semesterStarts: [second, { month: 8, day }] })
        skipped.push(await semester("2027-08-25"))
        expect(await until()).toBe("2028-02-01")
      } else {
        // Moved later once the first one is open: it's still the same semester, however it is named now.
        skipped.push(await semester("2027-09-01"))
        await t.credits.saveRules(manager, { ...ON, semesterStarts: [second, { month: 9, day }] })
        expect(await until()).toBe("2028-02-01")
        await expect(semester("2027-09-15")).rejects.toThrow(/already open/)
      }
      skipped.push(await semester("2028-02-01"))
      expect(skipped).toEqual([1, 1])
      expect(await semester(day === 25 ? "2028-08-25" : "2028-09-15")).toBe(0)
      expect(t.balance(associationId, "general")).toBe(300)
      expect(await until()).toBeNull()
      vi.setSystemTime(new Date("2027-03-10T12:00:00Z"))
    }
  })

  it("settles outside an opening what an association lacks, and a sanctioned one never", async () => {
    const t = await open()
    const { associationId } = t
    const r = t.h.rows.get(associationId)!
    const settle = (rules = t.credit.rules) => {
      const book = { ...t.book(associationId), rules }
      return settlementEntries(book, r, [course(531)], { actorSub: "staff", at: new Date() }).map((e) => [
        e.period,
        e.kind,
        e.bucket,
        e.amount,
      ])
    }
    expect(settle()).toEqual([])
    // It publishes a bonus course.
    const bonus = { ...ON, bonus: { amount: 100, courseCodes: [531] } }
    expect(settle(bonus)).toEqual([[PERIOD, "bonus", "bonus", 100]])
    expect(settle({ ...bonus, enabled: false })).toEqual([])
    // Archived while the next semester opened, then restored: what was left expires, and it gets its grant.
    r.status = "archived"
    at("2027-09-02")
    await t.credits.openPeriod(manager, { period: "2027-09-01", dryRun: false })
    r.status = "active"
    expect(settle()).toEqual([
      ["2027-09-01", "expiry", "general", -300],
      ["2027-09-01", "grant", "general", 300],
    ])
    // Restored after that semester ended, before the next is opened: only the expiry.
    at("2028-02-02")
    expect(settle()).toEqual([["2027-09-01", "expiry", "general", -300]])
    at("2027-09-03")
    await t.credits.sanction(manager, { associationId, reason: "Violazione" })
    expect(settle(bonus)).toEqual([])
  })

  it("records a sanction sent again once, and refuses its id with another reason", async () => {
    const t = await open()
    const sanction = { id: crypto.randomUUID(), associationId: t.associationId, reason: "Violazione" }
    await t.credits.sanction(manager, sanction)
    const written = structuredClone(t.credit.entries)
    expect(await t.credits.sanction(manager, sanction)).toBeNull()
    await expect(t.credits.sanction(manager, { ...sanction, reason: "Altro" })).rejects.toThrow(/another reason/)
    expect(t.credit.entries).toEqual(written)
  })

  it("stays open, its credits assigned once, when the rules move its start", async () => {
    const t = await open()
    at("2027-09-02")
    await t.credits.openPeriod(manager, { period: "2027-09-01", dryRun: false })
    for (const day of [25, 15]) {
      await t.credits.saveRules(manager, {
        ...ON,
        semesterStarts: [
          { month: 2, day: 1 },
          { month: day === 25 ? 8 : 9, day },
        ],
      })
      at("2027-10-01")
      expect(await t.credits.overview(manager)).toMatchObject({ current: "2027-09-01", open: true })
      // Run again under its own name, for an association registered meanwhile; never under the new one.
      expect(await t.credits.openPeriod(manager, { period: "2027-09-01", dryRun: false })).toMatchObject({
        alreadyOpen: true,
        granted: 0,
      })
      await expect(
        t.credits.openPeriod(manager, { period: day === 25 ? "2027-08-25" : "2027-09-15", dryRun: false })
      ).rejects.toThrow(/already open/)
    }
    expect(t.balance(t.associationId, "general")).toBe(300)
    at("2028-02-01")
    expect(await t.credits.overview(manager)).toMatchObject({ current: "2028-02-01", open: false })
  })

  it("previews without changing anything", async () => {
    const t = promotionHarness()
    await t.association()
    t.credit.rules = ON
    expect(await t.credits.openPeriod(manager, { period: PERIOD, dryRun: true })).toEqual({
      period: PERIOD,
      dryRun: true,
      alreadyOpen: false,
      granted: 1,
      bonus: 0,
      sanctioned: 0,
      changed: [],
    })
    expect([t.credit.entries, t.credit.periods]).toEqual([[], []])
  })

  it.each([
    ["a day that starts no semester", "2027-02-02", /first day of a semester/],
    ["a semester not started yet", "2027-09-01", /not started/],
    ["a semester before the last one opened", "2026-09-01", /later semester/],
  ])("refuses %s", async (_name, period, message) => {
    const t = await open()
    await expect(t.credits.openPeriod(manager, { period, dryRun: true })).rejects.toThrow(message)
  })
  it("refuses while credits are off", async () => {
    const t = promotionHarness()
    await expect(t.credits.openPeriod(manager, { period: PERIOD, dryRun: false })).rejects.toThrow(/Turn credits on/)
  })
})

describe("Promotions and credits", () => {
  it("counts what other requests need of each bucket, whichever is sent first", async () => {
    const ownChannel = [broadcast(358)]
    const elsewhere: PromotionTarget[] = [{ kind: "courseAll", courseCode: 362 }]
    for (const [first, second] of [
      [ownChannel, elsewhere],
      [elsewhere, ownChannel],
    ]) {
      const t = await open({ ...ON, bonus: { amount: 100, courseCodes: [531] } })
      await t.submitted(t.associationId, content(first))
      await t.submitted(t.associationId, content(second))
      // 3 general credits for the other course, half of the bonus for its own channel.
      expect((await t.credits.account(owner, t.associationId)).expected).toEqual({ general: 300, bonus: 50 })
      await t.submitted(t.associationId, content(ownChannel))
      // The bonus is taken, and the general credits too.
      await expect(t.submitted(t.associationId, content(ownChannel))).rejects.toThrow(/Not enough credits/)
    }
  })

  it("counts the same use of the bonus, in whatever order the submitted requests are read", async () => {
    const t = await open({ ...ON, bonus: { amount: 150, courseCodes: [531] } })
    const r = t.h.rows.get(t.associationId)!
    const pricing = {
      rules: { ...ON, bonus: { amount: 150, courseCodes: [531] } },
      catalogue: [course(531, true, "Ingegneria Informatica"), course(358, true, "Ingegneria Informatica")],
      examCourses: new Map(),
    }
    // Halved in its own course, 150 and 50 credits: the bonus covers either, not both.
    const all = {
      id: "b",
      createdAt: "2027-03-01T10:00:00.000Z",
      content: { targets: [{ kind: "courseAll", courseCode: 358 } as const] },
    }
    const channel = { id: "a", createdAt: "2027-03-02T10:00:00.000Z", content: { targets: [broadcast(358)] } }
    for (const read of [
      [all, channel],
      [channel, all],
    ])
      expect(expectedUsage(read, r, pricing, 150)).toEqual({ general: 50, bonus: 150 })
    // Created together, the id decides.
    const together = { ...channel, createdAt: all.createdAt }
    for (const read of [
      [all, together],
      [together, all],
    ])
      expect(expectedUsage(read, r, pricing, 150)).toEqual({ general: 150, bonus: 50 })
  })

  it("charges what it estimated when the chosen groups are confirmed, a WhatsApp one as a Telegram one", async () => {
    // Its own course's exam: half of 0.5 credits for each group.
    const t = await open()
    const groups = [
      { platform: "tg" as const, id: GROUPS.exam, title: "" },
      { platform: "wa" as const, id: WHATSAPP.exam, title: "" },
    ]
    const id = await t.submitted(t.associationId, { targets: [{ ...exam(null), groups } as PromotionTarget] })
    expect((await t.promotions.get(owner, id)).cost).toMatchObject({ estimate: 50 })
    // The submitted request counts its own groups against the others.
    expect((await t.credits.account(owner, t.associationId)).expected).toEqual({ general: 50, bonus: 0 })
    const single = await t.submitted(t.associationId, { targets: [exam(null)], desiredAt: inDays(40) })
    expect((await t.credits.account(owner, t.associationId)).expected).toEqual({ general: 75, bonus: 0 })
    await t.command(reviewer, id, {
      action: "approve",
      groups: [
        { targetIndex: 0, telegramId: GROUPS.exam, title: "Fondamenti" },
        { targetIndex: 0, telegramId: null, whatsappId: WHATSAPP.exam, title: "Fondamenti WA" },
      ],
    })
    expect(t.promotionRows.get(id)!.cost?.amount).toBe(50)
    expect(t.balance(t.associationId, "general")).toBe(250)
    // One WhatsApp group, confirmed instead of the Telegram one.
    await t.command(reviewer, single, {
      action: "approve",
      groups: [{ targetIndex: 0, telegramId: null, whatsappId: WHATSAPP.info, title: "Informatica WA" }],
    })
    expect(t.balance(t.associationId, "general")).toBe(225)
  })

  it("prices a request still to send with the bonus the submitted ones leave, as when it is sent", async () => {
    const t = await open({ ...ON, bonus: { amount: 100, courseCodes: [531] } })
    const own = [broadcast(358)]
    const buckets = async (id: string) => (await t.promotions.get(owner, id)).cost?.breakdown.map((b) => b.bucket)
    const draft = await t.draft(t.associationId, content(own))
    expect(await buckets(draft)).toEqual(["bonus"])
    const sent = [await t.submitted(t.associationId, content(own)), await t.submitted(t.associationId, content(own))]
    expect(await buckets(draft)).toEqual(["general"])
    // The same in the lists, where the submitted ones keep the bonus they were sent with.
    for (const listed of [await t.promotions.list(owner, t.associationId), await t.promotions.queue(reviewer, {})])
      expect(Object.fromEntries(listed.map((p) => [p.id, p.cost?.breakdown[0]?.bucket]))).toEqual({
        [draft]: "general",
        [sent[0]!]: "bonus",
        [sent[1]!]: "bonus",
      })
    await t.command(owner, sent[0]!, { action: "withdraw" })
    expect(await buckets(draft)).toEqual(["bonus"])
  })

  it("shows the estimate, charges the confirmed groups and keeps the final cost", async () => {
    const t = await open()
    const targets = [level, broadcast(358)]
    const id = await t.submitted(t.associationId, content(targets))
    expect((await t.promotions.get(owner, id)).cost).toEqual({
      estimate: 250,
      unpriced: false,
      breakdown: [
        { targetIndex: 0, amount: 200, multiplied: false, bucket: "general" },
        { targetIndex: 1, amount: 50, multiplied: true, bucket: "general" },
      ],
      final: null,
    })
    expect(await t.credits.account(owner, t.associationId)).toMatchObject({
      period: PERIOD,
      balance: { general: 300, bonus: 0 },
      expected: { general: 250, bonus: 0 },
      courses: [531],
    })
    const result = await t.command(reviewer, id, { action: "approve", groups: groupsFor(targets) })
    expect(result.credits).toEqual({ amount: 250, period: PERIOD, outcome: "charged" })
    expect(t.balance(t.associationId, "general")).toBe(50)
    expect(t.credit.entries.at(-1)).toMatchObject({ kind: "debit", promotionId: id, amount: -250, period: PERIOD })
    expect((await t.promotions.get(owner, id)).cost?.final).toMatchObject({ amount: 250, period: PERIOD })
    expect(await t.credits.account(owner, t.associationId)).toMatchObject({ expected: { general: 0, bonus: 0 } })
  })

  it("refuses a group chosen twice for a target, which would be charged twice", async () => {
    const t = await open()
    const id = await t.submitted(t.associationId, content([level]))
    const [group] = groupsFor([level])
    await expect(t.command(reviewer, id, { action: "approve", groups: [group, group] })).rejects.toThrow(
      "Choose each group once for a target"
    )
    expect(t.balance(t.associationId, "general")).toBe(300)
  })

  it("takes what the bonus covers from it, and the rest from the general credits", async () => {
    const t = await open({ ...ON, bonus: { amount: 100, courseCodes: [531] } })
    const targets = [broadcast(531), broadcast(362)]
    const id = await t.submitted(t.associationId, content(targets))
    await t.command(reviewer, id, { action: "approve", groups: groupsFor(targets) })
    expect(t.credit.entries.filter((e) => e.kind === "debit").map((e) => [e.bucket, e.amount])).toEqual([
      ["general", -100],
      ["bonus", -50],
    ])
    await t.command(reviewer, id, { action: "reject", reason: "No" })
    expect([t.balance(t.associationId, "general"), t.balance(t.associationId, "bonus")]).toEqual([300, 100])
  })

  it("refuses a request the credits left by the others don't cover", async () => {
    const t = await open()
    await t.submitted(t.associationId, content([level]))
    const second = await t.draft(t.associationId, content([level]))
    await expect(t.command(owner, second, { action: "submit" })).rejects.toThrow("Not enough credits for this request")
    // What costs nothing can always be asked for.
    const free = await t.draft(t.associationId, content([{ kind: "poliassociazioni" }]))
    await t.command(owner, free, { action: "submit" })
  })

  it("refuses an approval the balance doesn't cover, and changes nothing", async () => {
    const t = await open()
    const id = await t.submitted(t.associationId, content([level]))
    const groups = [GROUPS.info, GROUPS.math].map((telegramId) => ({ targetIndex: 0, telegramId, title: "Group" }))
    await expect(t.command(reviewer, id, { action: "approve", groups })).rejects.toMatchObject({
      code: "CONFLICT",
      message: "Not enough credits",
    })
    expect(t.promotionRows.get(id)).toMatchObject({ status: "submitted", cost: null })
    expect(t.balance(t.associationId, "general")).toBe(300)
  })

  it('needs the reviewer\'s price of every "other" target, and of no other', async () => {
    const t = await open()
    const targets = [other, broadcast(362)]
    const id = await t.submitted(t.associationId, content(targets))
    const approve = (otherPrices?: { targetIndex: number; amount: number }[]) =>
      t.command(reviewer, id, { action: "approve", groups: groupsFor(targets), ...(otherPrices && { otherPrices }) })
    await expect(approve()).rejects.toThrow('Give a price for every "other" target')
    await expect(
      approve([
        { targetIndex: 0, amount: 10 },
        { targetIndex: 1, amount: 10 },
      ])
    ).rejects.toThrow('Only "other" targets take a price')
    await approve([{ targetIndex: 0, amount: 120 }])
    expect(t.balance(t.associationId, "general")).toBe(80)
  })

  it.each([
    ["rejected", reviewer, { action: "reject" as const, reason: "No" }],
    ["withdrawn", owner, { action: "withdraw" as const }],
  ])("gives back what a promotion %s in the same semester took, once", async (status, who, action) => {
    const t = await open()
    const id = await t.submitted(t.associationId, content([level]))
    await t.command(reviewer, id, { action: "approve", groups: infoGroup })
    await t.command(reviewer, id, { action: "schedule", at: "2027-03-31T10:00:00.000Z" })
    // Also with credits turned off since.
    t.credit.rules = DEFAULT_CREDIT_RULES
    expect((await t.command(who, id, action)).credits).toEqual({ amount: 200, period: PERIOD, outcome: "returned" })
    const debit = t.credit.entries.find((e) => e.kind === "debit")!
    expect(t.credit.entries.at(-1)).toMatchObject({ kind: "reversal", amount: 200, reversesId: debit.id })
    expect(t.balance(t.associationId, "general")).toBe(300)
    expect(t.promotionRows.get(id)).toMatchObject({ status, transitions: expect.anything() })
    expect(t.promotionRows.get(id)!.transitions.at(-1)!.data).toEqual({ credits: "returned" })
  })

  it("gives nothing back after a new semester opened, or a sanction", async () => {
    for (const later of ["semester", "sanction"]) {
      at("2027-03-10")
      const t = await open()
      const id = await t.submitted(t.associationId, content([level]))
      await t.command(reviewer, id, { action: "approve", groups: infoGroup })
      if (later === "semester") {
        at("2027-09-02")
        await t.credits.openPeriod(manager, { period: "2027-09-01", dryRun: false })
      } else await t.credits.sanction(manager, { associationId: t.associationId, reason: "Violazione" })
      const before = t.credit.entries.length
      const result = await t.command(reviewer, id, { action: "reject", reason: "No" })
      expect(result.credits, later).toMatchObject({ outcome: "notReturned" })
      expect(t.promotionRows.get(id)!.transitions.at(-1)!.data).toEqual({ credits: "notReturned" })
      expect(t.credit.entries).toHaveLength(before)
    }
  })

  it("prices, checks and charges nothing while credits are off", async () => {
    const t = promotionHarness()
    const associationId = await t.association()
    const id = await t.submitted(associationId, content([level, other]))
    expect((await t.promotions.get(owner, id)).cost).toBeNull()
    const result = await t.command(reviewer, id, { action: "approve", groups: groupsFor([level, other]) })
    expect(result.credits).toBeNull()
    expect(t.credit.entries).toEqual([])
    // Turned on afterwards: what was approved before is never charged, nor given back.
    t.credit.rules = ON
    expect((await t.command(reviewer, id, { action: "reject", reason: "No" })).credits).toBeNull()
    expect(t.promotionRows.get(id)!.transitions.at(-1)!.data).toBeNull()
    expect(t.credit.entries).toEqual([])
    expect(await t.credits.account(owner, associationId)).toMatchObject({
      period: null,
      expected: { general: 0, bonus: 0 },
      entries: [],
    })
  })

  it("lets nothing through unpriced when credits are turned on while it is being decided", async () => {
    const t = promotionHarness()
    const associationId = await t.association()
    const id = await t.submitted(associationId, content([level]))
    const waiting = await t.draft(associationId, content([level]))
    // Off when the prices are read, on when the association's credits are, under the lock.
    const turnedOnMeanwhile = () => {
      const reads = [DEFAULT_CREDIT_RULES]
      Object.defineProperty(t.credit, "rules", { configurable: true, get: () => reads.shift() ?? ON })
    }
    const refused = { code: "CONFLICT", message: "The credit rules changed in the meantime" }
    turnedOnMeanwhile()
    await expect(t.command(reviewer, id, { action: "approve", groups: groupsFor([level]) })).rejects.toMatchObject(
      refused
    )
    expect(t.promotionRows.get(id)!.status).toBe("submitted")
    turnedOnMeanwhile()
    await expect(t.command(owner, waiting, { action: "submit" })).rejects.toMatchObject(refused)
    expect(t.promotionRows.get(waiting)!.status).toBe("draft")
  })
})

describe("Managing credits", () => {
  const someone: Viewer[] = [owner, collaborator, staff, reviewer, outsider]
  it("is only for managers", async () => {
    const t = await open()
    const { associationId } = t
    for (const v of someone) {
      const refused = { code: "FORBIDDEN" }
      await expect(t.credits.overview(v)).rejects.toMatchObject(refused)
      await expect(t.credits.saveRules(v, ON)).rejects.toMatchObject(refused)
      await expect(t.credits.openPeriod(v, { period: PERIOD, dryRun: true })).rejects.toMatchObject(refused)
      await expect(
        t.credits.adjust(v, { associationId, bucket: "general", amount: 1, reason: "x" })
      ).rejects.toMatchObject(refused)
      await expect(t.credits.sanction(v, { associationId, reason: "x" })).rejects.toMatchObject(refused)
    }
    expect(t.credit.entries).toHaveLength(1)
  })

  it("shows an account to its representatives, operators, reviewers and managers only", async () => {
    const t = await open()
    for (const v of [owner, collaborator, staff, reviewer, manager])
      expect((await t.credits.account(v, t.associationId)).balance.general).toBe(300)
    await expect(t.credits.account(outsider, t.associationId)).rejects.toMatchObject({ code: "NOT_FOUND" })
    t.h.rows.get(t.associationId)!.members.find((m) => m.sub === collaborator.sub)!.active = false
    await expect(t.credits.account(collaborator, t.associationId)).rejects.toMatchObject({ code: "NOT_FOUND" })
    // Who moved the credits stays with PoliNetwork.
    expect(JSON.stringify(await t.credits.account(owner, t.associationId))).not.toContain("manager")
  })

  it("adjusts a balance with a reason, never below zero", async () => {
    const t = await open()
    const adjust = (amount: number) =>
      t.credits.adjust(manager, { associationId: t.associationId, bucket: "general", amount, reason: "Correzione" })
    await expect(adjust(-301)).rejects.toThrow(/below zero/)
    expect(await adjust(-300)).toEqual({
      associationId: t.associationId,
      bucket: "general",
      amount: -300,
      period: PERIOD,
    })
    expect((await t.credits.account(owner, t.associationId)).entries[0]).toMatchObject({
      kind: "adjustment",
      amount: -300,
      reason: "Correzione",
    })
  })

  it("sanctions: nothing left, the next semesters skipped, and an email to the responsibles", async () => {
    const t = await open({ ...ON, bonus: { amount: 100, courseCodes: [531] } })
    const { associationId } = t
    expect(await t.credits.sanction(manager, { associationId, reason: "Violazione" })).toEqual({
      associationId,
      period: PERIOD,
      general: 300,
      bonus: 100,
      fromPeriod: "2027-09-01",
      periods: 2,
    })
    const account = await t.credits.account(owner, associationId)
    expect(account).toMatchObject({
      balance: { general: 0, bonus: 0 },
      sanction: { fromPeriod: "2027-09-01", periods: 2, reason: "Violazione" },
    })
    expect(t.mails.map((m) => [m.recipient, m.credits, m.to])).toEqual([
      [
        { associationId, sub: owner.sub },
        {
          recipientName: owner.name,
          associationName: "Association",
          reason: "Violazione",
          semesters: 2,
          fromPeriod: "2027-09-01",
          url: `https://admin.example.org/dashboard/associations/${associationId}?tab=crediti`,
        },
        "",
      ],
    ])
    const [row] = (await t.credits.overview(manager)).associations
    expect(row).toMatchObject({ general: 0, bonus: 0, lastGrant: PERIOD, sanctionedUntil: "2028-02-01" })
    for (const period of ["2027-09-01", "2028-02-01"]) {
      at(period)
      await t.credits.openPeriod(manager, { period, dryRun: false })
      expect((await t.credits.account(owner, associationId)).sanction).not.toBeNull()
    }
    at("2028-09-01")
    expect((await t.credits.account(owner, associationId)).sanction).toBeNull()
  })

  it("shows the sanction that ends last", async () => {
    const t = await open()
    const { associationId } = t
    await t.credits.sanction(manager, { associationId, reason: "Lunga" })
    await t.credits.saveRules(manager, { ...ON, sanctionSemesters: 1 })
    at("2027-03-11")
    await t.credits.sanction(manager, { associationId, reason: "Breve" })
    expect((await t.credits.overview(manager)).associations[0]?.sanctionedUntil).toBe("2028-02-01")
    expect((await t.credits.account(owner, associationId)).sanction).toMatchObject({ reason: "Lunga", periods: 2 })
  })

  it("before any semester was opened, a sanction skips today's too", async () => {
    const t = promotionHarness()
    const associationId = await t.association()
    t.credit.rules = ON
    expect(await t.credits.sanction(manager, { associationId, reason: "Violazione" })).toMatchObject({
      fromPeriod: PERIOD,
      general: 0,
    })
    expect(await t.credits.openPeriod(manager, { period: PERIOD, dryRun: false })).toMatchObject({
      granted: 0,
      sanctioned: 1,
    })
  })

  it("accepts only courses of the catalogue as the bonus's, and says what was replaced", async () => {
    const t = promotionHarness()
    await expect(t.credits.saveRules(manager, { ...ON, bonus: { amount: 100, courseCodes: [999] } })).rejects.toThrow(
      "Unknown course 999"
    )
    const longer = { ...DEFAULT_CREDIT_RULES, sanctionSemesters: 3 }
    expect(await t.credits.saveRules(manager, longer)).toEqual({
      rules: longer,
      before: DEFAULT_CREDIT_RULES,
      changed: true,
    })
    expect(await t.credits.saveRules(manager, longer)).toMatchObject({ changed: false })
    // Made on rules someone else has changed since.
    const shorter = { ...longer, sanctionSemesters: 1 }
    await expect(t.credits.saveRules(manager, shorter, DEFAULT_CREDIT_RULES)).rejects.toMatchObject({
      code: "CONFLICT",
    })
    expect(await t.credits.rules()).toEqual(longer)
    expect(await t.credits.saveRules(manager, shorter, longer)).toMatchObject({ changed: true })
  })

  it.each([true, false])("changes the prices, not whether credits are on (now %s)", async (enabled) => {
    const t = promotionHarness()
    const now = { ...DEFAULT_CREDIT_RULES, enabled }
    t.credit.rules = now
    await expect(t.credits.saveRules(manager, { ...now, enabled: !enabled }, now)).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Turn credits on and off in Switches",
    })
    expect(await t.credits.rules()).toEqual(now)
    // The switch may have been flipped since the page was loaded: that is no conflict.
    const dearer = { ...now, costs: { ...now.costs, examGroup: 100 } }
    const stale = { ...now, enabled: !enabled }
    const saved = await t.credits.saveRules(manager, { ...dearer, enabled: !enabled }, stale)
    expect(saved).toEqual({ rules: dearer, before: now, changed: true })
    expect(await t.credits.rules()).toEqual(dearer)
    // Nothing else changed: the page only had the old state.
    expect(
      await t.credits.saveRules(manager, { ...dearer, enabled: !enabled }, { ...dearer, enabled: !enabled })
    ).toEqual({ rules: dearer, before: dearer, changed: false })
    // The page has the new state, and still asks for the other one.
    await expect(t.credits.saveRules(manager, { ...dearer, enabled: !enabled }, dearer)).rejects.toMatchObject({
      code: "BAD_REQUEST",
    })
  })
})
