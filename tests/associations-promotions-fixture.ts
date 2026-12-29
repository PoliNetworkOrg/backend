import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { TRPCError } from "@trpc/server"
import type {
  CatalogueCourse,
  CreditRules,
  PromotionCommand,
  PromotionContent,
  PromotionGroupChoice,
} from "@/associations/contract"
import {
  type CreditBook,
  type CreditStore,
  createCreditService,
  createPricing,
  DEFAULT_CREDIT_RULES,
  getsCredits,
  rulesToSave,
  type StoredCreditEntry,
  type StoredCreditPeriod,
} from "@/associations/credits"
import { createHomeService } from "@/associations/home"
import { claimDelivery, expireDeliveries } from "@/associations/promotion-delivery"
import { type DirectoryGroup, groupKey } from "@/associations/promotion-groups"
import {
  bookings,
  confirmedGroup,
  createPromotionService,
  type GroupRow,
  type PromotionStore,
  type StoredPromotion,
} from "@/associations/promotions"
import type { Mail, Viewer } from "@/associations/service"
import { collaborator, eventHarness, owner, uploaded } from "./associations-fixture"

export const DAY = 86_400_000
export const inDays = (days: number) => new Date(Date.now() + days * DAY).toISOString()
export const manager: Viewer = { sub: "manager", name: "Manager", operator: false, creditsManager: true }
export const reviewer: Viewer = { sub: "reviewer", name: "Reviewer", operator: false, promotionReviewer: true }

/** Telegram and WhatsApp groups of the directory, and the courses and exams targets may name. */
export const GROUPS = { info: -1001, math: -1002, exam: -1003 }
export const WHATSAPP = { info: 1, exam: 3, hidden: 9 }
/** What the directory says of them: the first is the course's, the last the exam's. */
const group = (platform: "tg" | "wa", id: number, title: string, about: Partial<DirectoryGroup> = {}) => ({
  platform,
  id,
  title,
  hide: false,
  courses: [],
  levels: [],
  exams: [],
  ...about,
})
export const DIRECTORY: DirectoryGroup[] = [
  group("tg", GROUPS.info, "Informatica", { courses: [531], levels: ["bachelor"] }),
  group("tg", GROUPS.math, "Matematica", { levels: ["master"] }),
  group("tg", GROUPS.exam, "Fondamenti", { exams: [{ examCode: "088983", courseCode: null }] }),
  group("wa", WHATSAPP.info, "Informatica WA", { courses: [358], levels: ["bachelor"] }),
  group("wa", WHATSAPP.exam, "Fondamenti WA", { exams: [{ examCode: "088983", courseCode: 362 }] }),
  group("wa", WHATSAPP.hidden, "Nascosto", { hide: true }),
]
export const course = (code: number, active = true, name = `Course ${code}`): CatalogueCourse => ({
  code,
  name,
  level: "bachelor",
  school: "3i",
  regulation: "270/04",
  campuses: ["Milano Leonardo"],
  active,
})
export const promotion = (patch: Partial<PromotionContent> = {}): PromotionContent => ({
  title: "Serata giochi",
  text: "Vieni a giocare con noi",
  link: null,
  poster: null,
  targets: [{ kind: "courseAll", courseCode: 531 }],
  desiredAt: inDays(10),
  deadlineAt: null,
  noteForReviewers: "",
  ...patch,
})
export const infoGroup = [{ targetIndex: 0, telegramId: GROUPS.info, title: "Informatica" }]

type Action = PromotionCommand extends infer T
  ? T extends PromotionCommand
    ? Omit<T, "id" | "revision" | "internal" | "otherPrices"> & {
        internal?: boolean
        otherPrices?: { targetIndex: number; amount: number }[]
      }
    : never
  : never

/** Promotions over an in-memory store, on top of `eventHarness()`. */
export function promotionHarness() {
  const t = eventHarness()
  const rows = new Map<string, StoredPromotion>()
  const mails: Mail[] = []
  const all = () => structuredClone([...rows.values()])
  const groups: PromotionStore["groups"] = async (asked, _at, except) =>
    all().flatMap((p): GroupRow[] =>
      p.id === except
        ? []
        : bookings(p)
            .filter((held) => asked.some((g) => groupKey(g) === groupKey(held)))
            .map(({ at, ...held }) => ({
              ...held,
              promotionId: p.id,
              title: p.resolution?.groups.find((g) => isDeepStrictEqual(confirmedGroup(g), held))?.title ?? "",
              associationName: t.h.rows.get(p.associationId)!.profile.name,
              at,
            }))
    )
  // Credits, off until a test turns them on, over in-memory rows too.
  const credit = {
    rules: structuredClone(DEFAULT_CREDIT_RULES) as CreditRules,
    periods: [] as StoredCreditPeriod[],
    entries: [] as StoredCreditEntry[],
    sanctions: [] as CreditBook["sanctions"],
  }
  const book = (associationId: string): CreditBook =>
    structuredClone({
      associationId,
      rules: credit.rules,
      opened: credit.periods.toSorted((a, b) => a.period.localeCompare(b.period)),
      entries: credit.entries.filter((e) => e.associationId === associationId),
      sanctions: credit.sanctions.filter((s) => s.associationId === associationId),
    })
  const balance = (associationId: string, bucket: "general" | "bonus") =>
    book(associationId)
      .entries.filter((e) => e.bucket === bucket)
      .reduce((sum, e) => sum + e.amount, 0)
  const creditStore: CreditStore = {
    rules: async () => structuredClone(credit.rules),
    async saveRules(rules, _actor, from) {
      const before = credit.rules
      const saved = rulesToSave(before, rules, from)
      credit.rules = structuredClone(saved)
      return { rules: saved, before, changed: !isDeepStrictEqual(before, saved) }
    },
    book: async (associationId) => book(associationId),
    bonusBalances: async (ids) => new Map(ids.map((id) => [id, balance(id, "bonus")])),
    overview: async () => ({
      periods: structuredClone(credit.periods.toReversed()),
      accounts: new Map(
        [...t.h.rows.keys()].map((id) => [
          id,
          {
            general: balance(id, "general"),
            bonus: balance(id, "bonus"),
            lastGrant: book(id).entries.findLast((e) => e.kind === "grant")?.period ?? null,
          },
        ])
      ),
      sanctions: structuredClone(credit.sanctions),
    }),
    async openPeriod({ period, dryRun }, actor, check, post) {
      const opened = credit.periods.map((p) => p.period)
      check(credit.rules, opened)
      const entries = [...t.h.rows.values()].filter(getsCredits).flatMap((r) => post(book(r.id), r))
      if (!dryRun) {
        if (!opened.includes(period))
          credit.periods.push({ period, openedAt: new Date().toISOString(), openedByName: actor.name })
        credit.entries.push(...entries)
      }
      return { alreadyOpen: opened.includes(period) }
    },
    async change(associationId, _actor, operation) {
      const { entries, sanction, mail, result } = operation(
        structuredClone(t.h.rows.get(associationId)!),
        book(associationId)
      )
      credit.entries.push(...entries)
      if (sanction) credit.sanctions.push(sanction)
      mails.push(...(mail ?? []))
      return result
    },
  }
  /** Informatics under both regulations' codes, and two more courses. */
  const catalogue = async () => [
    course(531, true, "Ingegneria Informatica"),
    course(358, true, "Ingegneria Informatica"),
    course(400, false),
    course(362),
  ]
  const examCourses = async (codes: string[]) => new Map(codes.map((code) => [code, code === "088983" ? [358] : []]))
  const pricing = createPricing({ rules: creditStore.rules, catalogue, examCourses })
  const credits = createCreditService({
    store: creditStore,
    registry: t.h.store,
    catalogue,
    submitted: (associationId) => store.list({ associationId, status: "submitted" }),
    pricing,
    dashboardUrl: "https://admin.example.org",
  })
  const store: PromotionStore = {
    list: async ({ associationId, status, from, to }) =>
      all().filter(
        (p) =>
          (!associationId || p.associationId === associationId) &&
          (!status || p.status === status) &&
          (!from || Date.parse(p.content.desiredAt) >= Date.parse(from)) &&
          (!to || Date.parse(p.content.desiredAt) <= Date.parse(to))
      ),
    get: async (id) => structuredClone(rows.get(id) ?? null),
    groups,
    async create({ id, associationId }, _actor, operation) {
      const existing = rows.get(id)
      const p = operation(structuredClone(t.h.rows.get(associationId) ?? null), !!existing)
      if (!existing) rows.set(id, p)
      return { id, replayed: !!existing }
    },
    async change(id, _actor, operation) {
      const p = structuredClone(rows.get(id))
      if (!p) throw new TRPCError({ code: "NOT_FOUND" })
      const owner = structuredClone(t.h.rows.get(p.associationId)!)
      const posted: StoredCreditEntry[] = []
      const { mail, result } = await operation(
        p,
        owner,
        async (ids, at) => ({
          rows: await groups(ids, at, id),
          known: new Set(ids.map(groupKey).filter((key) => DIRECTORY.some((g) => groupKey(g) === key))),
        }),
        {
          book: async () => book(p.associationId),
          submitted: async () =>
            all().filter((o) => o.associationId === p.associationId && o.status === "submitted" && o.id !== id),
          post: async (entries) => void posted.push(...entries),
        }
      )
      credit.entries.push(...posted)
      rows.set(id, p)
      mails.push(...mail)
      return result
    },
    // Every one of theirs: which ones to show is decided by the service, PostgreSQL only skips the others.
    forHome: async (ids) => all().filter((p) => ids.includes(p.associationId)),
    counts: async (now) => {
      const of = (status: StoredPromotion["status"]) => all().filter((p) => p.status === status)
      return {
        promotions: of("submitted").length,
        promotionsToSchedule: of("approved").length,
        promotionsOverdue: of("scheduled").filter((p) => Date.parse(p.scheduledAt ?? "") < now.getTime()).length,
        promotionsToCheck: all().filter((p) =>
          p.deliveries.some((d) => d.state === "unknown" || (p.status === "scheduled" && d.state === "failed"))
        ).length,
      }
    },
    expiredDeliveries: async (now) =>
      all()
        .filter((p) => expireDeliveries(p, now.toISOString()))
        .map((p) => p.id),
    async claimDelivery(now, sendId) {
      const at = now.toISOString()
      for (const p of rows.values()) {
        const d = p.deliveries.find((row) => row.state === "pending" && row.nextAttemptAt <= at && row.notAfter > at)
        if (p.status !== "scheduled" || !d) continue
        claimDelivery(d, at, sendId)
        return structuredClone({
          promotionId: p.id,
          telegramId: d.telegramId,
          sendId,
          content: p.content,
          notAfter: d.notAfter,
          associationActive: t.h.rows.get(p.associationId)!.status === "active",
        })
      }
      return null
    },
  }
  const coursesAnswer = { down: false }
  const botSwitch = { on: false }
  const promotions = createPromotionService({
    store,
    registry: t.h.store,
    event: async (id) => structuredClone(t.rows.get(id) ?? null),
    catalogue: async () => {
      if (coursesAnswer.down) throw new Error("The course catalogue does not answer")
      return catalogue()
    },
    exams: {
      known: async (codes) => new Set(codes.filter((code) => code === "088983")),
      search: async () => [
        { examCode: "088983", nameIt: "Fondamenti di informatica", nameEn: "Computer science", courses: [358] },
      ],
      courses: examCourses,
    },
    groups: {
      search: async () => [{ telegramId: GROUPS.info, title: "Informatica", tag: null, labels: [] }],
      searchPublic: async () =>
        DIRECTORY.filter((g) => !g.hide).map(({ platform, id, title }) => ({ platform, id, title, labels: [] })),
      read: async (asked) =>
        new Map(
          DIRECTORY.filter((g) => asked.some((ref) => groupKey(ref) === groupKey(g))).map((g) => [groupKey(g), g])
        ),
    },
    credits: { pricing, bonusBalances: creditStore.bonusBalances },
    bot: { isOn: () => botSwitch.on, isOnNow: async () => botSwitch.on },
    isUpload: uploaded,
    dashboardUrl: "https://admin.example.org",
  })
  const command = (v: Viewer, id: string, action: Action) =>
    promotions.command(v, {
      internal: false,
      ...(action.action === "approve" && { otherPrices: [] }),
      ...action,
      id,
      revision: rows.get(id)!.revision,
    } as PromotionCommand)
  async function draft(associationId: string, patch: Partial<PromotionContent> = {}, v: Viewer = collaborator) {
    return (await promotions.create(v, { id: randomUUID(), associationId, content: promotion(patch) })).id
  }
  async function submitted(associationId: string, patch: Partial<PromotionContent> = {}) {
    const id = await draft(associationId, patch)
    await command(owner, id, { action: "submit" })
    return id
  }
  async function approved(
    associationId: string,
    patch: Partial<PromotionContent> = {},
    choices: PromotionGroupChoice[] = infoGroup
  ) {
    const id = await submitted(associationId, patch)
    await command(reviewer, id, { action: "approve", groups: choices })
    return id
  }
  const home = createHomeService(t.h.store, t.events, promotions)
  return {
    ...t,
    home,
    promotions,
    catalogue: coursesAnswer,
    promotionRows: rows,
    botSwitch,
    mails,
    credits,
    credit,
    balance,
    book,
    command,
    draft,
    submitted,
    approved,
  }
}
