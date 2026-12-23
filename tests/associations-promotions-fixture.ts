import { randomUUID } from "node:crypto"
import { TRPCError } from "@trpc/server"
import type { CatalogueCourse, PromotionCommand, PromotionContent, PromotionGroupChoice } from "@/associations/contract"
import { createHomeService } from "@/associations/home"
import {
  createPromotionService,
  effectiveAt,
  type GroupRow,
  heldGroups,
  type PromotionStore,
  type StoredPromotion,
} from "@/associations/promotions"
import type { Mail, Viewer } from "@/associations/service"
import { collaborator, eventHarness, owner, uploaded } from "./associations-fixture"

export const DAY = 86_400_000
export const inDays = (days: number) => new Date(Date.now() + days * DAY).toISOString()
export const reviewer: Viewer = { sub: "reviewer", name: "Reviewer", operator: false, promotionReviewer: true }

/** Telegram groups the bot knows, and the courses and exams targets may name. */
export const GROUPS = { info: -1001, math: -1002, exam: -1003 }
const course = (code: number, active: boolean): CatalogueCourse => ({
  code,
  name: `Course ${code}`,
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
    ? Omit<T, "id" | "revision" | "internal"> & { internal?: boolean }
    : never
  : never

/** Promotions over an in-memory store, on top of `eventHarness()`. */
export function promotionHarness() {
  const t = eventHarness()
  const rows = new Map<string, StoredPromotion>()
  const mails: Mail[] = []
  const all = () => structuredClone([...rows.values()])
  const groups: PromotionStore["groups"] = async (telegramIds, _at, except) =>
    all().flatMap((p): GroupRow[] =>
      p.id === except
        ? []
        : heldGroups(p)
            .filter((telegramId) => telegramIds.includes(telegramId))
            .map((telegramId) => ({
              promotionId: p.id,
              telegramId,
              title: p.resolution?.groups.find((g) => g.telegramId === telegramId)?.title ?? "",
              associationName: t.h.rows.get(p.associationId)!.profile.name,
              at: effectiveAt(p),
            }))
    )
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
      const { mail, result } = await operation(p, owner, async (ids, at) => ({
        rows: await groups(ids, at, id),
        known: new Set(ids.filter((telegramId) => Object.values(GROUPS).includes(telegramId))),
      }))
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
      }
    },
  }
  const catalogue = { down: false }
  const promotions = createPromotionService({
    store,
    registry: t.h.store,
    event: async (id) => structuredClone(t.rows.get(id) ?? null),
    catalogue: async () => {
      if (catalogue.down) throw new Error("The course catalogue does not answer")
      return [course(531, true), course(400, false)]
    },
    exams: {
      known: async (codes) => new Set(codes.filter((code) => code === "088983")),
      search: async () => [{ examCode: "088983", nameIt: "Fondamenti di informatica", nameEn: "Computer science" }],
    },
    groups: {
      search: async () => [{ telegramId: GROUPS.info, title: "Informatica", tag: null, labels: [] }],
    },
    isUpload: uploaded,
    dashboardUrl: "https://admin.example.org",
  })
  const command = (v: Viewer, id: string, action: Action) =>
    promotions.command(v, { internal: false, ...action, id, revision: rows.get(id)!.revision } as PromotionCommand)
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
  return { ...t, home, promotions, catalogue, promotionRows: rows, mails, command, draft, submitted, approved }
}
