import { randomUUID } from "node:crypto"
import { describe, expect, it } from "vitest"
import {
  type PromotionCommand,
  type PromotionContent,
  type PromotionStatus,
  type PromotionTarget,
  type PromotionTargetGroup,
  promotionContentSchema,
} from "@/associations/contract"
import { groupConflicts, nextFreeAt } from "@/associations/promotions"
import type { Viewer } from "@/associations/service"
import { collaborator, outsider, owner, partner, staff, uploadedUrl } from "./associations-fixture"
import {
  DAY,
  GROUPS,
  inDays,
  infoGroup,
  promotion,
  promotionHarness,
  reviewer,
  WHATSAPP,
} from "./associations-promotions-fixture"

type Harness = ReturnType<typeof promotionHarness>
const statusOf = (t: Harness, id: string) => t.promotionRows.get(id)!.status
/** A promotion in each status, reached through the commands. */
async function inStatus(t: Harness, associationId: string, status: PromotionStatus) {
  if (status === "draft") return t.draft(associationId)
  if (["approved", "scheduled", "published"].includes(status)) {
    const id = await t.approved(associationId)
    if (status === "scheduled") await t.command(reviewer, id, { action: "schedule", at: inDays(10) })
    if (status === "published")
      await t.command(reviewer, id, {
        action: "markPublished",
        at: inDays(0),
        links: [{ resolutionIndex: 0, url: "https://t.me/c/1/2" }],
      })
    return id
  }
  const id = await t.submitted(associationId)
  if (status === "changes_requested") await t.command(reviewer, id, { action: "requestChanges", reason: "Link" })
  if (status === "rejected") await t.command(reviewer, id, { action: "reject", reason: "No" })
  if (status === "withdrawn") await t.command(owner, id, { action: "withdraw" })
  return id
}

describe("Promotion state machine", () => {
  const STATUSES: PromotionStatus[] = [
    "draft",
    "submitted",
    "changes_requested",
    "approved",
    "scheduled",
    "published",
    "rejected",
    "withdrawn",
  ]
  const actions = {
    save: () => ({ action: "save" as const, content: promotion({ title: "Nuovo" }) }),
    submit: () => ({ action: "submit" as const }),
    withdraw: () => ({ action: "withdraw" as const }),
    requestChanges: () => ({ action: "requestChanges" as const, reason: "Link" }),
    approve: () => ({ action: "approve" as const, groups: infoGroup }),
    reject: () => ({ action: "reject" as const, reason: "No" }),
    schedule: () => ({ action: "schedule" as const, at: inDays(11) }),
    markPublished: () => ({
      action: "markPublished" as const,
      at: inDays(0),
      links: [{ resolutionIndex: 0, url: null }],
    }),
  }
  it.each<[keyof typeof actions, Viewer, PromotionStatus[], PromotionStatus | null]>([
    ["save", owner, ["draft", "changes_requested"], null],
    ["submit", owner, ["draft", "changes_requested"], "submitted"],
    ["withdraw", owner, ["draft", "submitted", "changes_requested", "approved", "scheduled"], "withdrawn"],
    ["requestChanges", reviewer, ["submitted"], "changes_requested"],
    ["approve", reviewer, ["submitted"], "approved"],
    ["reject", reviewer, ["submitted", "approved", "scheduled"], "rejected"],
    ["schedule", reviewer, ["approved", "scheduled"], "scheduled"],
    ["markPublished", reviewer, ["approved", "scheduled"], "published"],
  ])("%s runs only from its own statuses, for its own people", async (action, who, from, to) => {
    for (const status of STATUSES) {
      const t = promotionHarness()
      const associationId = await t.association()
      const id = await inStatus(t, associationId, status)
      const before = structuredClone(t.promotionRows.get(id)!)
      // The other side never can: a reviewer cannot act for the association, nor a representative for PoliNetwork.
      await expect(t.command(who === owner ? reviewer : owner, id, actions[action]())).rejects.toMatchObject({
        code: "FORBIDDEN",
      })
      if (!from.includes(status)) {
        await expect(t.command(who, id, actions[action]()), status).rejects.toMatchObject({ code: "CONFLICT" })
        expect(t.promotionRows.get(id)).toEqual(before)
        continue
      }
      expect(await t.command(who, id, actions[action]())).toMatchObject({ id, associationId, from: status })
      const after = t.promotionRows.get(id)!
      expect(after.status).toBe(to ?? status)
      expect(after.revision).toBe(before.revision + 1)
      expect(after.transitions.length).toBe(before.transitions.length + (to ? 1 : 0))
      if (to)
        expect(after.transitions.at(-1)).toMatchObject({ kind: "transition", from: status, to, actorSub: who.sub })
    }
  })

  it("lets a collaborator prepare, but only a responsible send and withdraw what was sent", async () => {
    const t = promotionHarness()
    const associationId = await t.association()
    const own = await t.draft(associationId)
    const theirs = await t.draft(associationId, {}, owner)
    await expect(t.command(collaborator, own, { action: "submit" })).rejects.toThrow("Only a responsible can send")
    await t.command(collaborator, theirs, { action: "save", content: promotion({ title: "Insieme" }) })
    await expect(t.command(collaborator, theirs, { action: "withdraw" })).rejects.toThrow("Only a responsible")
    await t.command(collaborator, own, { action: "withdraw" })
    const sent = await t.submitted(associationId)
    await expect(t.command(collaborator, sent, { action: "withdraw" })).rejects.toThrow("Only a responsible")
    const seen = await t.promotions.get(collaborator, sent)
    expect(seen).toMatchObject({ canEdit: false, canSubmit: false, canWithdraw: false, canComment: true })
    expect(await t.promotions.get(owner, sent)).toMatchObject({ canWithdraw: true, reviewer: false })
  })

  it("refuses a stale page", async () => {
    const t = promotionHarness()
    const id = await t.submitted(await t.association())
    const stale = { id, revision: 0, action: "withdraw" } as PromotionCommand
    await expect(t.promotions.command(owner, stale)).rejects.toMatchObject({ code: "CONFLICT" })
    expect(statusOf(t, id)).toBe("submitted")
  })

  it("lets the representatives of a suspended association only withdraw and comment", async () => {
    const t = promotionHarness()
    const associationId = await t.association()
    const id = await t.draft(associationId)
    t.h.rows.get(associationId)!.status = "suspended"
    await expect(t.draft(associationId)).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(t.command(owner, id, { action: "save", content: promotion() })).rejects.toThrow("not active")
    await expect(t.command(owner, id, { action: "submit" })).rejects.toThrow("not active")
    await t.command(owner, id, { action: "comment", body: "Torniamo presto" })
    await t.command(owner, id, { action: "withdraw" })
    expect(statusOf(t, id)).toBe("withdrawn")
  })

  it("is not approved nor scheduled while the association is suspended", async () => {
    const t = promotionHarness()
    const associationId = await t.association()
    const approve = { action: "approve" as const, groups: infoGroup }
    const waiting = await t.submitted(associationId)
    const approved = await t.approved(associationId, { desiredAt: inDays(30) })
    const suspend = (status: "suspended" | "active") => {
      t.h.rows.get(associationId)!.status = status
    }
    suspend("suspended")
    await expect(t.command(reviewer, waiting, approve)).rejects.toThrow("Reactivate the association")
    const schedule = { action: "schedule" as const, at: inDays(30) }
    await expect(t.command(reviewer, approved, schedule)).rejects.toThrow("Reactivate the association")
    // What was already posted is still recorded, and the others can be closed.
    const links = [{ resolutionIndex: 0, url: null }]
    await t.command(reviewer, approved, { action: "markPublished", at: inDays(0), links })
    await t.command(reviewer, waiting, { action: "requestChanges", reason: "Più corto" })
    suspend("active")
    await t.command(owner, waiting, { action: "submit" })
    suspend("suspended")
    await t.command(reviewer, waiting, { action: "reject", reason: "No" })
    expect([statusOf(t, approved), statusOf(t, waiting)]).toEqual(["published", "rejected"])
  })
})

describe("Who sees a promotion", () => {
  it("hides it from other accounts, and keeps `associations:review` operators read-only", async () => {
    const t = promotionHarness()
    const associationId = await t.association()
    const id = await t.submitted(associationId)
    for (const v of [outsider, partner]) {
      await expect(t.promotions.get(v, id)).rejects.toMatchObject({ code: "NOT_FOUND" })
      await expect(t.promotions.list(v, associationId)).rejects.toMatchObject({ code: "NOT_FOUND" })
      await expect(t.command(v, id, { action: "comment", body: "Ciao" })).rejects.toMatchObject({ code: "NOT_FOUND" })
    }
    expect(await t.promotions.list(staff, associationId)).toHaveLength(1)
    await expect(t.promotions.queue(staff, {})).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(t.promotions.searchGroups(staff, "info")).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(
      t.promotions.checkGroups(staff, { promotionId: id, groups: infoGroup, at: inDays(5) })
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    for (const action of [
      { action: "approve" as const, groups: infoGroup },
      { action: "reject" as const, reason: "No" },
      { action: "comment" as const, body: "Nota" },
    ])
      await expect(t.command(staff, id, action)).rejects.toMatchObject({ code: "FORBIDDEN" })
  })

  it("keeps internal notes from everyone but the reviewers, on the page and by email", async () => {
    const t = promotionHarness()
    const associationId = await t.association()
    const id = await t.submitted(associationId)
    await expect(t.command(owner, id, { action: "comment", body: "x", internal: true })).rejects.toMatchObject({
      code: "FORBIDDEN",
    })
    t.mails.length = 0
    const before = await t.promotions.get(owner, id)
    await t.command(reviewer, id, { action: "comment", body: "Nota riservata", internal: true })
    expect(t.mails).toEqual([])
    // Not even that there is one.
    expect(await t.promotions.get(owner, id)).toEqual(before)
    for (const v of [owner, collaborator, staff]) {
      expect(JSON.stringify(await t.promotions.get(v, id))).not.toContain("Nota riservata")
      expect(JSON.stringify(await t.promotions.list(v, associationId))).not.toContain("Nota riservata")
    }
    expect(JSON.stringify(await t.promotions.get(reviewer, id))).toContain("Nota riservata")
    // No account identifier leaves the backend.
    expect(JSON.stringify(await t.promotions.get(reviewer, id))).not.toContain("actorSub")
  })

  it("lists for the reviewers those to decide first, then by desired date", async () => {
    const t = promotionHarness()
    const associationId = await t.association()
    const late = await t.submitted(associationId, { desiredAt: inDays(30) })
    const early = await t.draft(associationId, { desiredAt: inDays(4) })
    const soon = await t.submitted(associationId, { desiredAt: inDays(20) })
    expect((await t.promotions.queue(reviewer, {})).map((p) => p.id)).toEqual([soon, late, early])
    expect((await t.promotions.queue(reviewer, { status: "draft" })).map((p) => p.id)).toEqual([early])
    expect((await t.promotions.queue(reviewer, { from: inDays(25) })).map((p) => p.id)).toEqual([late])
  })
})

describe("A promotion's content", () => {
  it.each<[string, Partial<PromotionContent>, string]>([
    ["a foreign poster", { poster: "https://evil.example.org/a.png" }, "Upload the poster through the portal"],
    [
      "a repeated target",
      { targets: [{ kind: "poliassociazioni" }, { kind: "poliassociazioni" }] },
      "List each target",
    ],
    ["an unknown course", { targets: [{ kind: "courseAll", courseCode: 1 }] }, "Unknown course 1"],
    ["a course no longer offered", { targets: [{ kind: "courseBroadcast", courseCode: 400 }] }, "no longer offered"],
    [
      "an unknown exam",
      { targets: [{ kind: "examGroup", examCode: "000000", courseCode: null }] },
      "Unknown exam 000000",
    ],
    ["a deadline before the desired date", { deadlineAt: inDays(1) }, "deadline cannot be before"],
    ["a caption too long", { poster: uploadedUrl(), text: "a".repeat(1025) }, "at most 1024"],
  ])("refuses %s, on create and on save", async (_, patch, message) => {
    const t = promotionHarness()
    const associationId = await t.association()
    await expect(t.draft(associationId, patch)).rejects.toThrow(message)
    const id = await t.draft(associationId)
    await expect(t.command(owner, id, { action: "save", content: promotion(patch) })).rejects.toThrow(message)
  })

  it("accepts a caption of 1024 characters with a poster, and a longer text without", async () => {
    const t = promotionHarness()
    const associationId = await t.association()
    await t.draft(associationId, { poster: uploadedUrl(), text: "a".repeat(1024) })
    await t.draft(associationId, { text: "a".repeat(4096) })
  })

  it("asks for three days' notice when it is sent", async () => {
    const t = promotionHarness()
    const associationId = await t.association()
    const id = await t.draft(associationId, { desiredAt: inDays(2.9) })
    await expect(t.command(owner, id, { action: "submit" })).rejects.toThrow("at least 3 days")
    await t.command(owner, id, { action: "save", content: promotion({ desiredAt: inDays(3.1) }) })
    await t.command(owner, id, { action: "submit" })
  })

  it("comes only from a published event of the association, or one it confirmed as co-organizer", async () => {
    const t = promotionHarness()
    const own = await t.association()
    const theirs = await t.association()
    t.h.rows.get(theirs)!.members = [{ sub: partner.sub, name: partner.name, role: "responsible", active: true }]
    const create = (v: Viewer, associationId: string, eventId: string, patch: Partial<PromotionContent> = {}) =>
      t.promotions.create(v, { id: randomUUID(), associationId, eventId, content: promotion(patch) })
    const eventId = randomUUID()
    const poster = "https://other.blob.core.windows.net/poster.png"
    const e = {
      associationId: own,
      status: "submitted",
      content: { coOrganizerIds: [theirs], poster: null },
      published: null,
    }
    const put = (patch: object) => t.rows.set(eventId, { ...e, ...patch } as never)
    put({})
    await expect(create(owner, own, randomUUID())).rejects.toMatchObject({ code: "NOT_FOUND" })
    await expect(create(owner, own, eventId)).rejects.toThrow("Only a published event")
    const published = (decision: object | undefined) => ({
      status: "approved",
      published: {
        content: { coOrganizerIds: [theirs], poster },
        collaborationDecisions: decision ? { [theirs]: decision } : {},
      },
    })
    put(published(undefined))
    await expect(create(partner, theirs, eventId)).rejects.toMatchObject({ code: "FORBIDDEN" })
    // The event's own poster is accepted wherever it was uploaded.
    await create(owner, own, eventId, { poster })
    put({ ...published(undefined), status: "cancelled" })
    await expect(create(owner, own, eventId)).rejects.toThrow("cancelled event")
    // The Direttivo's event for an association that declined it stays online, but is not the association's own.
    const direttivo = (decision: string) => ({
      ...published(undefined),
      managedBy: "polinetwork",
      published: { content: { coOrganizerIds: [], poster }, collaborationDecisions: { [own]: decision } },
    })
    put(direttivo("confirmed"))
    await create(owner, own, eventId)
    put(direttivo("declined"))
    await expect(create(owner, own, eventId)).rejects.toMatchObject({ code: "FORBIDDEN" })
    // Someone who does not represent the association learns nothing about the event.
    await expect(create(outsider, own, eventId)).rejects.toThrow("Only the representatives")
  })

  it("confirms a retry while the course catalogue does not answer", async () => {
    const t = promotionHarness()
    const associationId = await t.association()
    const content = promotion()
    const input = { id: randomUUID(), associationId, content }
    await t.promotions.create(owner, input)
    t.catalogue.down = true
    await expect(t.promotions.create(owner, input)).resolves.toMatchObject({ replayed: true })
    await expect(t.promotions.create(owner, { ...input, id: randomUUID() })).rejects.toThrow("does not answer")
  })
})

describe("The 15-day rule", () => {
  it("finds the first free time after every clash", () => {
    const at = Date.parse("2030-01-10T00:00:00Z")
    expect(nextFreeAt([], at)).toBe(at)
    expect(nextFreeAt([at + 15 * DAY], at)).toBe(at)
    // Free after the first, but then too close to the second.
    expect(nextFreeAt([at, at + 20 * DAY], at)).toBe(at + 35 * DAY)
    const rows = [0, 20].map((days) => ({
      promotionId: `p${days}`,
      platform: "tg" as const,
      id: 1,
      title: "Info",
      associationName: "A",
      at: new Date(at + days * DAY).toISOString(),
    }))
    expect(groupConflicts(rows, new Date(at).toISOString())).toEqual([
      { ...rows[0], nextFreeAt: new Date(at + 35 * DAY).toISOString() },
    ])
  })

  it("refuses 14 days and accepts 15, whichever association asks, as `checkGroups` says", async () => {
    const t = promotionHarness()
    const first = await t.association()
    const second = await t.association()
    const base = Date.now() + 5 * DAY
    const at = (days: number) => new Date(base + days * DAY).toISOString()
    const held = await t.approved(first, { desiredAt: at(0) })
    const close = await t.submitted(second, { desiredAt: at(14) })
    await expect(t.command(reviewer, close, { action: "approve", groups: infoGroup })).rejects.toThrow("within 15 days")
    expect(await t.promotions.checkGroups(reviewer, { promotionId: close, groups: infoGroup, at: at(14) })).toEqual({
      conflicts: [
        {
          promotionId: held,
          telegramId: GROUPS.info,
          title: "Informatica",
          associationName: t.h.rows.get(first)!.profile.name,
          at: at(0),
          nextFreeAt: at(15),
        },
      ],
      whatsappConflicts: [],
    })
    // Another group is free.
    await t.command(reviewer, close, {
      action: "approve",
      groups: [{ targetIndex: 0, telegramId: GROUPS.math, title: "Matematica" }],
    })
    const far = await t.submitted(second, { desiredAt: at(15) })
    expect(await t.promotions.checkGroups(reviewer, { promotionId: far, groups: infoGroup, at: at(15) })).toEqual({
      conflicts: [],
      whatsappConflicts: [],
    })
    await t.command(reviewer, far, { action: "approve", groups: infoGroup })
    // Moving it closer is refused; its own booking never counts against it.
    await expect(t.command(reviewer, far, { action: "schedule", at: at(14) })).rejects.toThrow("within 15 days")
    await t.command(reviewer, far, { action: "schedule", at: at(16) })
  })

  it.each(["reject", "withdraw"] as const)("frees the group on %s", async (action) => {
    const t = promotionHarness()
    const associationId = await t.association()
    const held = await t.approved(associationId)
    const next = await t.submitted(associationId)
    const approve = () => t.command(reviewer, next, { action: "approve", groups: infoGroup })
    await expect(approve()).rejects.toMatchObject({ code: "CONFLICT" })
    if (action === "reject") await t.command(reviewer, held, { action, reason: "No" })
    else await t.command(owner, held, { action })
    await approve()
  })

  it("exempts channels, and other destinations confirmed by name alone", async () => {
    const t = promotionHarness()
    const associationId = await t.association()
    const targets: PromotionContent["targets"] = [
      { kind: "poliassociazioni" },
      { kind: "courseBroadcast", courseCode: 531 },
      { kind: "other", description: "Un gruppo" },
    ]
    const choices = targets.map(({ kind }, targetIndex) => ({
      targetIndex,
      telegramId: kind === "other" ? null : GROUPS.info,
      title: "Canale",
    }))
    for (let i = 0; i < 2; i++) await t.approved(associationId, { targets }, choices)
    await t.approved(associationId)
  })

  it("covers an other destination confirmed as a Telegram group", async () => {
    const t = promotionHarness()
    const associationId = await t.association()
    const targets: PromotionContent["targets"] = [{ kind: "other", description: "Il gruppo del primo anno" }]
    const id = await t.submitted(associationId, { targets })
    const approve = (telegramId: number) =>
      t.command(reviewer, id, { action: "approve", groups: [{ targetIndex: 0, telegramId, title: "Informatica" }] })
    await expect(approve(-9)).rejects.toThrow("the bot knows")
    await approve(GROUPS.info)
    const next = await t.submitted(associationId)
    await expect(t.command(reviewer, next, { action: "approve", groups: infoGroup })).rejects.toMatchObject({
      code: "CONFLICT",
    })
    const at = (await t.promotions.get(owner, next)).content.desiredAt
    const { conflicts } = await t.promotions.checkGroups(reviewer, { promotionId: next, groups: infoGroup, at })
    expect(conflicts).toMatchObject([{ promotionId: id, telegramId: GROUPS.info }])
  })
})

describe("Approving, scheduling and publishing", () => {
  it("asks for a group the bot knows for each group target, and something for each target", async () => {
    const t = promotionHarness()
    const targets: PromotionContent["targets"] = [{ kind: "courseAll", courseCode: 531 }, { kind: "poliassociazioni" }]
    const id = await t.submitted(await t.association(), { targets })
    const channel = { targetIndex: 1, telegramId: null, title: "@PoliAssociazioni" }
    const approve = (groups: { targetIndex: number; telegramId: number | null; title: string }[]) =>
      t.command(reviewer, id, { action: "approve", groups })
    await expect(approve(infoGroup)).rejects.toThrow("for each target")
    await expect(approve([channel, { targetIndex: 0, telegramId: null, title: "?" }])).rejects.toThrow("the bot knows")
    await expect(approve([channel, { targetIndex: 0, telegramId: -9, title: "?" }])).rejects.toThrow("the bot knows")
    await expect(approve([...infoGroup, channel, { ...channel, targetIndex: 2 }])).rejects.toThrow("own targets")
    await approve([...infoGroup, channel])
  })

  it("schedules in the future and before the deadline, and records one link for each destination", async () => {
    const t = promotionHarness()
    const id = await t.approved(await t.association(), { deadlineAt: inDays(12) })
    await expect(t.command(reviewer, id, { action: "schedule", at: inDays(-1) })).rejects.toThrow("in the future")
    await expect(t.command(reviewer, id, { action: "schedule", at: inDays(13) })).rejects.toThrow("before its deadline")
    await t.command(reviewer, id, { action: "schedule", at: inDays(11) })
    const at = inDays(0)
    await expect(t.command(reviewer, id, { action: "markPublished", at: inDays(1), links: [] })).rejects.toThrow(
      "cannot be in the future"
    )
    await expect(t.command(reviewer, id, { action: "markPublished", at, links: [] })).rejects.toThrow("one link")
    await expect(t.command(reviewer, id, { action: "markPublished", at: inDays(-1), links: [] })).rejects.toThrow(
      "before the approval"
    )
    const url = "https://t.me/c/1/2"
    await t.command(reviewer, id, { action: "markPublished", at, links: [{ resolutionIndex: 0, url }] })
    expect((await t.promotions.get(owner, id)).published).toEqual({
      at,
      links: [{ telegramId: GROUPS.info, title: "Informatica", url }],
    })
  })
})

describe("Promotion emails", () => {
  it("tell the author and the submitter of each decision and comment, but not whoever made it", async () => {
    const t = promotionHarness()
    const associationId = await t.association()
    const id = await t.submitted(associationId)
    const sent = () => t.mails.splice(0).map((m) => [m.recipient?.sub, m.promotion?.status, m.promotion?.note] as const)
    expect(sent()).toEqual([[collaborator.sub, "submitted", ""]])
    await t.command(reviewer, id, { action: "requestChanges", reason: "Aggiungi il link" })
    expect(sent()).toEqual([
      [collaborator.sub, "changes_requested", "Aggiungi il link"],
      [owner.sub, "changes_requested", "Aggiungi il link"],
    ])
    await t.command(collaborator, id, { action: "comment", body: "Ecco" })
    expect(sent()).toEqual([[owner.sub, null, "Ecco"]])
    // Whoever no longer represents the association is not written to.
    t.h.rows.get(associationId)!.members.find((m) => m.sub === collaborator.sub)!.active = false
    await t.command(reviewer, id, { action: "comment", body: "Bene" })
    const [mail, ...others] = t.mails
    expect(others).toEqual([])
    // The address is read when it is sent, and the message itself never leaves the portal.
    expect(mail).toMatchObject({
      to: "",
      recipient: { associationId, sub: owner.sub },
      promotion: { url: `https://admin.example.org/dashboard/associations/promotions/${id}` },
    })
    expect(JSON.stringify(mail)).not.toContain(promotion().text)
  })
})

describe("Promotions in the home", () => {
  it("shows each representative what waits on them, and the reviewers their queues", async () => {
    const t = promotionHarness()
    const associationId = await t.association()
    const kinds = async (v: Viewer) =>
      (await t.home.home(v)).items.filter((i) => i.kind.startsWith("promotion.")).map((i) => [i.kind, i.targetId])
    const own = await t.draft(associationId, {}, owner)
    const changes = await inStatus(t, associationId, "changes_requested")
    const published = await inStatus(t, associationId, "published")
    const scheduled = await t.approved(
      associationId,
      { targets: [{ kind: "levelGeneral", level: "bachelor" }], desiredAt: inDays(6) },
      [{ targetIndex: 0, telegramId: GROUPS.math, title: "Matematica" }]
    )
    await t.command(reviewer, scheduled, { action: "schedule", at: inDays(6) })
    const forAll = [
      ["promotion.changes", changes],
      ["promotion.published", published],
      ["promotion.scheduled", scheduled],
    ]
    // Only its author and the responsibles are reminded of a draft.
    expect(await kinds(collaborator)).toEqual(forAll)
    expect(await kinds(owner)).toEqual([forAll[0], ["promotion.draft", own], ...forAll.slice(1)])
    expect(await kinds(outsider)).toEqual([])
    await t.submitted(associationId)
    const counters = { promotions: 1, promotionsToSchedule: 0, promotionsOverdue: 0, promotionsToCheck: 0 }
    expect(await t.home.home(reviewer)).toEqual({ items: [], counters })
    expect((await t.home.home(staff)).counters).not.toHaveProperty("promotions")
    expect((await t.home.home({ ...staff, promotionReviewer: true })).counters).toMatchObject({
      ...counters,
      registrations: 0,
    })
    t.promotionRows.get(scheduled)!.scheduledAt = inDays(-1)
    expect((await t.home.home(reviewer)).counters).toMatchObject({ promotionsOverdue: 1 })
    // Out of the week.
    expect(await kinds(collaborator)).toEqual(forAll.slice(0, 2))
    t.h.rows.get(associationId)!.status = "suspended"
    // Suspended: its representatives can do nothing about any of them.
    expect(await kinds(owner)).toEqual([])
  })
})

describe("The groups a request chooses", () => {
  const tg = (id: number, title = "Preso dal client"): PromotionTargetGroup => ({ platform: "tg", id, title })
  const wa = (id: number, title = "Preso dal client"): PromotionTargetGroup => ({ platform: "wa", id, title })
  const exam = (...groups: PromotionTargetGroup[]): PromotionTarget => ({
    kind: "examGroup",
    examCode: "088983",
    courseCode: null,
    groups,
  })
  const whatsapp = (id: number, title = "Fondamenti WA") => [
    { targetIndex: 0, telegramId: null, whatsappId: id, title },
  ]
  const chosen = (t: Harness, id: string) => {
    const [target] = t.promotionRows.get(id)!.content.targets
    return "groups" in target ? target.groups : undefined
  }

  it("keeps the directory's titles, never the client's, on create, save and submit", async () => {
    const t = promotionHarness()
    const associationId = await t.association()
    const named = [tg(GROUPS.exam, "Fondamenti"), wa(WHATSAPP.exam, "Fondamenti WA")]
    const content = promotion({ targets: [exam(tg(GROUPS.exam), wa(WHATSAPP.exam))] })
    const input = { id: randomUUID(), associationId, content }
    await t.promotions.create(collaborator, input)
    expect(chosen(t, input.id)).toEqual(named)
    await t.command(owner, input.id, { action: "save", content })
    expect(chosen(t, input.id)).toEqual(named)
    // Renamed since: what is sent carries the name it has now.
    t.promotionRows.get(input.id)!.content.targets = [exam(tg(GROUPS.exam, "Vecchio nome"))]
    await t.command(owner, input.id, { action: "submit" })
    expect(chosen(t, input.id)).toEqual([named[0]])
  })

  it.each<[string, PromotionTarget[], string]>([
    ["a hidden group", [exam(wa(WHATSAPP.hidden))], "is not available"],
    ["a group that does not exist", [exam(tg(-9999))], "is not available"],
    // The same number on the two platforms is two groups.
    ["a group of the other platform", [exam(tg(WHATSAPP.exam))], "is not available"],
    ["a group twice for a target", [exam(tg(GROUPS.exam), tg(GROUPS.exam))], "each group once"],
    [
      "a group for two targets",
      [exam(tg(GROUPS.info)), { kind: "courseAll", courseCode: 531, groups: [tg(GROUPS.info)] }],
      "each group once",
    ],
    ["the same target with other groups", [exam(tg(GROUPS.exam)), exam(wa(WHATSAPP.exam))], "List each target"],
    [
      "more than 100 groups in all",
      [
        exam(...Array.from({ length: 60 }, (_, i) => wa(1000 + i))),
        { kind: "courseAll", courseCode: 531, groups: Array.from({ length: 41 }, (_, i) => wa(2000 + i)) },
      ],
      "at most 100 groups",
    ],
  ])("refuses %s, on create and on save", async (_, targets, message) => {
    const t = promotionHarness()
    const associationId = await t.association()
    await expect(t.draft(associationId, { targets })).rejects.toThrow(message)
    const id = await t.draft(associationId)
    await expect(t.command(owner, id, { action: "save", content: promotion({ targets }) })).rejects.toThrow(message)
  })

  it("refuses to send a request whose group was hidden since", async () => {
    const t = promotionHarness()
    const id = await t.draft(await t.association())
    t.promotionRows.get(id)!.content.targets = [exam(wa(WHATSAPP.hidden, "Fondamenti WA"))]
    await expect(t.command(owner, id, { action: "submit" })).rejects.toThrow('"Fondamenti WA" is not available')
    expect(statusOf(t, id)).toBe("draft")
  })

  it("opens, saves, sends and approves a request made before groups could be chosen", async () => {
    const t = promotionHarness()
    const id = await t.draft(await t.association())
    const old: PromotionTarget[] = [{ kind: "courseAll", courseCode: 531 }]
    t.promotionRows.get(id)!.content.targets = structuredClone(old)
    const seen = await t.promotions.get(owner, id)
    // What the router's output adds: no groups chosen.
    expect(promotionContentSchema.parse(seen.content).targets).toEqual([{ ...old[0], groups: [] }])
    await t.command(owner, id, { action: "save", content: promotion({ targets: old }) })
    t.promotionRows.get(id)!.content.targets = structuredClone(old)
    await t.command(owner, id, { action: "submit" })
    expect((await t.promotions.get(reviewer, id)).unlinkedGroups).toEqual([])
    await t.command(reviewer, id, { action: "approve", groups: infoGroup })
    expect(statusOf(t, id)).toBe("approved")
  })

  it("warns only the reviewer of the groups nothing ties to their target, and lets them through", async () => {
    const t = promotionHarness()
    const targets: PromotionTarget[] = [
      // Linked to the exam; the last one is not.
      exam(tg(GROUPS.exam), tg(GROUPS.math)),
      // Its degree under another code.
      { kind: "courseAll", courseCode: 531, groups: [wa(WHATSAPP.info)] },
      // A course's group is not one of its level's general ones.
      { kind: "levelGeneral", level: "bachelor", groups: [tg(GROUPS.info)] },
      { kind: "levelGeneral", level: "single-cycle", groups: [wa(WHATSAPP.exam)] },
    ]
    const id = await t.submitted(await t.association(), { targets })
    expect((await t.promotions.get(reviewer, id)).unlinkedGroups).toEqual([
      { targetIndex: 0, platform: "tg", id: GROUPS.math },
      { targetIndex: 2, platform: "tg", id: GROUPS.info },
      { targetIndex: 3, platform: "wa", id: WHATSAPP.exam },
    ])
    expect((await t.promotions.get(owner, id)).unlinkedGroups).toEqual([])
    await t.command(reviewer, id, {
      action: "approve",
      groups: [
        { targetIndex: 0, telegramId: GROUPS.math, title: "Matematica" },
        { targetIndex: 1, telegramId: null, whatsappId: WHATSAPP.info, title: "Informatica WA" },
        { targetIndex: 2, telegramId: GROUPS.info, title: "Informatica" },
        { targetIndex: 3, telegramId: null, whatsappId: WHATSAPP.exam, title: "Fondamenti WA" },
      ],
    })
  })

  it("ties a group of the whole level to its general target, not to another level's", async () => {
    const t = promotionHarness()
    const associationId = await t.association()
    const unlinked = async (level: "bachelor" | "master" | "bachelor-master") => {
      const targets: PromotionTarget[] = [{ kind: "levelGeneral", level, groups: [tg(GROUPS.math)] }]
      const id = await t.submitted(associationId, { targets })
      return (await t.promotions.get(reviewer, id)).unlinkedGroups.map((g) => g.id)
    }
    expect(await unlinked("master")).toEqual([])
    expect(await unlinked("bachelor-master")).toEqual([])
    expect(await unlinked("bachelor")).toEqual([GROUPS.math])
  })

  it("counts an exam group of the course asked for only when its link is not another course's", async () => {
    const t = promotionHarness()
    const associationId = await t.association()
    const unlinked = async (courseCode: number) => {
      const target: PromotionTarget = {
        kind: "examGroup",
        examCode: "088983",
        courseCode,
        groups: [tg(GROUPS.exam), wa(WHATSAPP.exam)],
      }
      const id = await t.submitted(associationId, { targets: [target] })
      return (await t.promotions.get(reviewer, id)).unlinkedGroups.map((g) => g.id)
    }
    expect(await unlinked(362)).toEqual([])
    expect(await unlinked(531)).toEqual([WHATSAPP.exam])
  })

  it("confirms a WhatsApp group, keeps the 15-day rule there and records where it went", async () => {
    const t = promotionHarness()
    const associationId = await t.association()
    const other = await t.association()
    const base = Date.now() + 5 * DAY
    const at = (days: number) => new Date(base + days * DAY).toISOString()
    const targets = [exam(wa(WHATSAPP.exam))]
    const held = await t.approved(associationId, { targets, desiredAt: at(0) }, whatsapp(WHATSAPP.exam))
    const close = await t.submitted(other, { targets, desiredAt: at(14) })
    const approve = (id: number) => t.command(reviewer, close, { action: "approve", groups: whatsapp(id) })
    await expect(approve(WHATSAPP.exam)).rejects.toThrow("within 15 days")
    const input = { promotionId: close, groups: whatsapp(WHATSAPP.exam), at: at(14) }
    expect(await t.promotions.checkGroups(reviewer, input)).toEqual({
      conflicts: [],
      whatsappConflicts: [
        {
          promotionId: held,
          whatsappId: WHATSAPP.exam,
          title: "Fondamenti WA",
          associationName: t.h.rows.get(associationId)!.profile.name,
          at: at(0),
          nextFreeAt: at(15),
        },
      ],
    })
    await expect(approve(1234)).rejects.toThrow("Choose a WhatsApp group of the directory")
    await expect(
      t.command(reviewer, close, {
        action: "approve",
        groups: [{ targetIndex: 0, telegramId: GROUPS.exam, whatsappId: WHATSAPP.exam, title: "Fondamenti" }],
      })
    ).rejects.toThrow("separately")
    const twice = [...whatsapp(WHATSAPP.info), ...whatsapp(WHATSAPP.info)]
    await expect(t.command(reviewer, close, { action: "approve", groups: twice })).rejects.toThrow()
    await approve(WHATSAPP.info)
    await t.command(reviewer, held, {
      action: "markPublished",
      at: inDays(0),
      links: [{ resolutionIndex: 0, url: null }],
    })
    expect(t.promotionRows.get(held)!.published?.links).toEqual([
      { telegramId: null, whatsappId: WHATSAPP.exam, title: "Fondamenti WA", url: null },
    ])
  })

  it("gives a representative the first free date of the groups, not who holds them", async () => {
    const t = promotionHarness()
    const associationId = await t.association()
    const other = await t.association()
    const base = Date.now() + 5 * DAY
    const at = (days: number) => new Date(base + days * DAY).toISOString()
    await t.approved(other, { targets: [exam(wa(WHATSAPP.exam))], desiredAt: at(0) }, whatsapp(WHATSAPP.exam))
    await t.approved(other, { desiredAt: at(20) })
    const ask = { associationId, at: at(3) }
    const groups = [wa(WHATSAPP.exam), tg(GROUPS.info), tg(GROUPS.math)].map(({ platform, id }) => ({ platform, id }))
    // Each alone, then all of them together: free of the first on day 15, but then too close to the second.
    expect(await t.promotions.firstFreeDate(collaborator, { ...ask, groups })).toEqual({
      at: at(35),
      groups: [
        { ...groups[0], freeAt: at(15) },
        { ...groups[1], freeAt: at(3) },
        { ...groups[2], freeAt: at(3) },
      ],
    })
    await expect(
      t.promotions.firstFreeDate(owner, { ...ask, groups: [{ platform: "wa", id: WHATSAPP.hidden }] })
    ).rejects.toThrow("not available")
    for (const v of [outsider, partner])
      await expect(t.promotions.firstFreeDate(v, { ...ask, groups })).rejects.toMatchObject({ code: "FORBIDDEN" })
  })

  it("searches both platforms for representatives of an active association and reviewers only", async () => {
    const t = promotionHarness()
    const associationId = await t.association()
    const search = (v: Viewer) => t.promotions.searchTargetGroups(v, { associationId, query: "fond" })
    for (const v of [collaborator, owner, reviewer]) {
      const found = await search(v)
      expect(new Set(found.map((g) => g.platform))).toEqual(new Set(["tg", "wa"]))
      expect(found.map((g) => g.title)).not.toContain("Nascosto")
    }
    for (const v of [outsider, partner]) await expect(search(v)).rejects.toMatchObject({ code: "FORBIDDEN" })
    t.h.rows.get(associationId)!.status = "suspended"
    await expect(search(owner)).rejects.toMatchObject({ code: "FORBIDDEN" })
  })
})
