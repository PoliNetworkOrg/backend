import { randomUUID } from "node:crypto"
import type { Actor } from "@polinetwork/auth-kit"
import { beforeAll, describe, expect, it, vi } from "vitest"
import { DEFAULT_CREDIT_RULES } from "@/associations/credits"
import type { Context } from "@/trpc"
import { content, eventHarness, harness, owner, partner, profile, staff } from "./associations-fixture"
import { inDays, infoGroup, manager, promotion, promotionHarness, WHATSAPP } from "./associations-promotions-fixture"

const audited: Record<string, unknown>[] = []
vi.mock("@/audit/store", () => ({
  writeAuditEvent: async (event: Record<string, unknown> | Record<string, unknown>[]) =>
    audited.push(...[event].flat()),
}))

Object.assign(process.env, {
  NODE_ENV: "test",
  ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  DB_HOST: "localhost",
  DB_USER: "postgres",
  DB_PASS: "postgres",
  DB_NAME: "test",
})
let makeRouter: typeof import("@/associations/router").createAssociationRouter
let imageKind: typeof import("@/associations/router").imageKind
let memorySupportContacts: typeof import("@/associations/router").memorySupportContacts
beforeAll(async () => {
  ;({ createAssociationRouter: makeRouter, imageKind, memorySupportContacts } = await import("@/associations/router"))
})
function context(
  permissions: string[] = [],
  actor: Actor = { kind: "user", sub: owner.sub, client: "admin", telegramId: null },
  scopes = ["backend:admin"]
): Context {
  return {
    auth: { kind: "token", actor, scopes: new Set(scopes) },
    access: {
      has: (_, permission) => permissions.includes(permission),
      current: () => null,
      subjectBySub: () => undefined,
      subjectByTelegramId: () => undefined,
      status: () => ({ fresh: true, generation: 1, subjects: 1, lastSyncAt: 1 }),
    },
  }
}
describe("Association API policies", () => {
  it("rejects missing tokens, service actors and wrong audience scope", async () => {
    const router = makeRouter(harness().service)
    await expect(router.createCaller({}).list()).rejects.toMatchObject({ code: "UNAUTHORIZED" })
    await expect(
      router.createCaller(context([], { kind: "service", client: "web" }, ["backend:public:read"])).list()
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(router.createCaller(context([], undefined, ["backend:public:read"])).list()).rejects.toMatchObject({
      code: "FORBIDDEN",
    })
  })
  it("admits authenticated applicants without admin or People grants, scopes records and exposes no directory of personal accounts", async () => {
    const h = harness()
    const id = await h.registered()
    const router = makeRouter(h.service)
    // The approved representation alone opens the record: no permission in Auth is needed.
    expect((await router.createCaller(context()).get({ id })).role).toBe("responsible")
    const stranger = router.createCaller(
      context([], { kind: "user", sub: "stranger", client: "admin", telegramId: null })
    )
    await expect(stranger.get({ id })).rejects.toMatchObject({ code: "NOT_FOUND" })
    // The directory names registered associations, published or not, and no one's account.
    const name = h.rows.get(id)!.profile.name
    expect(await stranger.directory()).toEqual([
      {
        id,
        name,
        logo: null,
        courses: [],
        crossProgramme: false,
        campuses: [],
        contacts: [],
        collaboration: { open: false, contactId: null },
        revision: h.rows.get(id)!.revision,
        canAskResponsible: true,
      },
    ])
    expect(await stranger.lookup({ id })).toEqual({ id, name, revision: h.rows.get(id)!.revision })
    // Approving needs associations:review with admin:access; editing website content is not enough any more.
    expect((await router.createCaller(context(["associations:review"])).list()).operator).toBe(false)
    expect((await router.createCaller(context(["admin:access"])).list()).operator).toBe(false)
    expect((await router.createCaller(context(["admin:access", "web:content:write"])).list()).operator).toBe(false)
    expect((await router.createCaller(context(["admin:access", "associations:review"])).list()).operator).toBe(true)
  })
  it("lets approvers set PoliNetwork's support contacts, which every account reads and an access request must name", async () => {
    const h = harness()
    const id = await h.registered()
    const router = makeRouter(h.service, undefined, undefined, memorySupportContacts())
    const stranger = router.createCaller(
      context([], { kind: "user", sub: "stranger", client: "admin", telegramId: null })
    )
    expect(await stranger.supportContacts()).toEqual({ emails: [], whatsapp: [] })
    const contacts = { emails: ["direttivo@example.org"], whatsapp: ["+39 300 000 0000"] }
    await expect(stranger.setSupportContacts(contacts)).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(
      router.createCaller(context(["associations:review"])).setSupportContacts(contacts)
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    const approver = router.createCaller(
      context(["admin:access", "associations:review"], {
        kind: "user",
        sub: staff.sub,
        client: "admin",
        telegramId: null,
      })
    )
    audited.length = 0
    expect(await approver.setSupportContacts(contacts)).toEqual(contacts)
    await vi.waitFor(() => expect(audited).toHaveLength(1))
    // How many contacts, never the addresses and numbers themselves.
    expect(audited[0]).toMatchObject({
      action: "setSupportContacts",
      targetType: "web.association.settings",
      before: { emails: 0, whatsapp: 0 },
      after: { emails: 1, whatsapp: 1 },
    })
    expect(JSON.stringify(audited[0])).not.toContain("direttivo@example.org")
    expect(JSON.stringify(audited[0])).not.toContain("300 000")
    // Saving the same contacts again changes nothing, and records nothing.
    expect(await approver.setSupportContacts(contacts)).toEqual(contacts)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(audited).toHaveLength(1)
    expect(await stranger.supportContacts()).toEqual(contacts)
    // WhatsApp opens international numbers only, and each contact is listed once.
    for (const invalid of [
      { emails: [], whatsapp: ["300 000 0000"] },
      { emails: ["a@example.org", "A@example.org"], whatsapp: [] },
    ])
      await expect(approver.setSupportContacts(invalid)).rejects.toMatchObject({ code: "BAD_REQUEST" })
    const access = (channel: "email" | "whatsapp", to: string) =>
      stranger.command({
        id,
        revision: h.rows.get(id)!.revision,
        commandId: randomUUID(),
        action: "access",
        explanation: "Sono il tesoriere.",
        verification: { method: "message", channel, to },
      })
    await expect(access("email", "someone@example.org")).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await expect(access("email", "+393000000000")).rejects.toMatchObject({ code: "BAD_REQUEST" })
    expect(await access("whatsapp", "+393000000000")).toEqual({ id })
    expect((await stranger.get({ id })).requests[0]?.verification).toEqual({
      method: "message",
      channel: "whatsapp",
      to: "+393000000000",
    })
  })
  it("stores the name's parts Auth knows for whoever asks for access", async () => {
    const h = harness()
    const id = await h.registered()
    const identity = { givenName: "Sara", familyName: "Rossi", nameVerified: true }
    const router = makeRouter(h.service, async (sub) => ({ name: "Sara Rossi", email: `${sub}@example.org`, identity }))
    await router
      .createCaller(context([], { kind: "user", sub: "stranger", client: "admin", telegramId: null }))
      .command({
        id,
        revision: h.rows.get(id)!.revision,
        commandId: randomUUID(),
        action: "access",
        explanation: "Sono il tesoriere.",
      })
    expect(h.rows.get(id)!.requests.at(-1)).toMatchObject({
      kind: "access",
      byName: "Sara Rossi",
      email: "stranger@example.org",
      requesterIdentity: identity,
    })
  })
  it("records a command once, not its retries, with the association as target and no free text", async () => {
    const h = harness()
    const id = await h.registered()
    const router = makeRouter(h.service)
    const approver = router.createCaller(
      context(["admin:access", "associations:review"], {
        kind: "user",
        sub: staff.sub,
        client: "admin",
        telegramId: null,
      })
    )
    const note = { id, revision: h.rows.get(id)!.revision, commandId: randomUUID(), action: "note", note: "Secret" }
    audited.length = 0
    expect(await approver.command(note as never)).toEqual({ id })
    expect(await approver.command(note as never)).toEqual({ id })
    await vi.waitFor(() => expect(audited).toHaveLength(1))
    expect(audited[0]).toMatchObject({ action: "command", targetType: "web.association", targetId: id })
    await expect(
      approver.command({
        ...note,
        action: "revoke",
        sub: owner.sub,
        reason: "Different command",
      })
    ).rejects.toMatchObject({ code: "CONFLICT" })
    expect(audited).toHaveLength(2)
    expect(await approver.get({ id })).toMatchObject({ members: [{ sub: owner.sub, active: true }] })
    expect(JSON.stringify(audited[0])).not.toContain("Secret")
  })
  it("records what the Direttivo's direct changes change: a representative's role and each event a merge moves", async () => {
    const t = eventHarness()
    const source = await t.association()
    const destination = await t.association()
    const event = randomUUID()
    await t.events.create(owner, { id: event, associationId: source, content: content() })
    const router = makeRouter(t.h.service)
    const approver = router.createCaller(
      context(["admin:access", "associations:review"], {
        kind: "user",
        sub: staff.sub,
        client: "admin",
        telegramId: null,
      })
    )
    audited.length = 0
    await approver.command({
      id: destination,
      revision: t.h.rows.get(destination)!.revision,
      commandId: randomUUID(),
      action: "add",
      email: partner.email!,
      role: "collaborator",
      reason: "Verificato",
    })
    await vi.waitFor(() => expect(audited).toHaveLength(1))
    expect(audited[0]).toMatchObject({
      targetId: destination,
      before: { sub: partner.sub, role: null },
      after: { sub: partner.sub, role: "collaborator" },
    })
    expect(JSON.stringify(audited[0])).not.toContain(partner.email!)
    audited.length = 0
    await approver.command({
      id: source,
      revision: t.h.rows.get(source)!.revision,
      commandId: randomUUID(),
      action: "merge",
      destinationId: destination,
      reason: "Doppione",
    })
    // The merge and the events it moved are written together.
    await vi.waitFor(() => expect(audited.flat()).toHaveLength(2))
    expect(audited.flat()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          targetType: "web.association",
          targetId: source,
          after: expect.objectContaining({ deleted: true, mergedInto: destination, events: 1 }),
        }),
        expect.objectContaining({
          action: "associationEvents.move",
          targetType: "web.association.event",
          targetId: event,
        }),
      ])
    )
  })
  it("validates stored text and treats UUID spellings as the same identifiers", async () => {
    const h = harness()
    const caller = makeRouter(h.service).createCaller(context())
    const id = await h.registered()
    expect((await caller.get({ id: id.toUpperCase() })).id).toBe(id)
    const input = { profile, explanation: "Evidence", submit: false, commandId: randomUUID() }
    await expect(caller.create({ ...input, explanation: "before\u0000after" })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    })
    const created = await caller.create(input)
    expect(await caller.create({ ...input, commandId: input.commandId.toUpperCase() })).toEqual(created)
  })
  it("keeps a registration's explanation out of the audit event", async () => {
    const h = harness()
    const router = makeRouter(h.service)
    audited.length = 0
    const misleading = { id: randomUUID() }
    const created = await router.createCaller(context()).create({
      ...misleading,
      profile,
      explanation: "Call me on +39 333 000 0000",
      submit: true,
      commandId: randomUUID(),
    })
    await vi.waitFor(() => expect(audited).toHaveLength(1))
    expect(audited[0]).toMatchObject({ action: "create", input: { submit: true }, targetId: created.id })
    expect(JSON.stringify(audited[0])).not.toContain("+39")
  })
  it("recognizes PNG and JPEG fixtures and rejects incomplete envelopes", () => {
    const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
    const chunk = (type: string, data: Buffer) => {
      const length = Buffer.alloc(4)
      length.writeUInt32BE(data.length)
      return Buffer.concat([length, Buffer.from(type, "latin1"), data, Buffer.alloc(4)])
    }
    const broken = Buffer.concat([signature, chunk("IHDR", Buffer.alloc(13)), chunk("IEND", Buffer.alloc(0))])
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGP4DwQACfsD/fteaysAAAAASUVORK5CYII=",
      "base64"
    )
    expect(imageKind(png)).toBe("png")
    expect(imageKind(broken)).toBeNull()
    expect(imageKind(signature)).toBeNull()
    expect(imageKind(png.subarray(0, png.length - 12))).toBeNull()
    const jpeg = Buffer.from(
      "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AP7//2Q==",
      "base64"
    )
    expect(imageKind(jpeg)).toBe("jpeg")
    expect(imageKind(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBeNull()
  })
})

it("decodes a real image and rejects a JPEG marker envelope without pixels", async () => {
  const { normalizeLogo } = await import("@/associations/router")
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGP4DwQACfsD/fteaysAAAAASUVORK5CYII=",
    "base64"
  )
  const normalized = await normalizeLogo(png, "image/png")
  expect(imageKind(normalized.bytes)).toBe("png")
  await expect(normalizeLogo(Buffer.from([0xff, 0xd8, 0xff, 0, 0xff, 0xd9]), "image/jpeg")).rejects.toMatchObject({
    code: "BAD_REQUEST",
  })
})

describe("Association event API", () => {
  it("records who did what to which event, never the event's text", async () => {
    const { createAssociationEventRouter } = await import("@/associations/events-router")
    const t = eventHarness()
    const associationId = await t.association()
    const router = createAssociationEventRouter(t.events, async (sub) => ({ name: sub, email: `${sub}@example.org` }))
    const caller = router.createCaller(context())
    const approver = router.createCaller(
      context(["admin:access", "associations:review"], {
        kind: "user",
        sub: staff.sub,
        client: "admin",
        telegramId: null,
      })
    )
    audited.length = 0
    const id = randomUUID()
    await caller.create({ id, associationId, content: content({ descriptionIt: "Chiamate +39 333 000 0000" }) })
    await caller.command({ id, revision: 0, action: "submit" })
    await approver.command({ id, revision: 1, action: "comment", note: "Nota riservata", internal: true })
    await vi.waitFor(() => expect(audited).toHaveLength(3))
    expect(audited.map((e) => [e.action, e.targetType, e.targetId, e.input])).toEqual([
      ["create", "web.association.event", id, { id, associationId }],
      ["command", "web.association.event", id, { id, action: "submit" }],
      ["command", "web.association.event", id, { id, action: "comment", internal: true }],
    ])
    expect(audited.map((e) => [e.before, e.after])).toEqual([
      [null, null],
      [
        { associationId, status: "draft" },
        { associationId, status: "submitted", deleted: false },
      ],
      [
        { associationId, status: "submitted" },
        { associationId, status: "submitted", deleted: false },
      ],
    ])
    expect(JSON.stringify(audited)).not.toMatch(/\+39|Nota riservata/)
    await expect(router.createCaller(context()).queue({})).rejects.toMatchObject({ code: "FORBIDDEN" })
  })

  it("records a co-organizer's answer and a publication without every co-organizer's consent", async () => {
    const { createAssociationEventRouter } = await import("@/associations/events-router")
    const t = eventHarness()
    const associationId = await t.association()
    const partnerId = await t.association()
    const silentId = await t.association()
    t.h.rows.get(partnerId)!.members = [{ sub: partner.sub, name: partner.name, role: "responsible", active: true }]
    const id = await t.submitted(associationId, { coOrganizerIds: [partnerId, silentId] })
    const router = createAssociationEventRouter(t.events, async (sub) => ({ name: sub, email: `${sub}@example.org` }))
    const responder = router.createCaller(
      context([], { kind: "user", sub: partner.sub, client: "admin", telegramId: null })
    )
    const approver = router.createCaller(
      context(["admin:access", "associations:review"], {
        kind: "user",
        sub: staff.sub,
        client: "admin",
        telegramId: null,
      })
    )
    audited.length = 0
    const revision = t.rows.get(id)!.revision
    await responder.command({ id, revision, action: "respondCollaboration", associationId: partnerId, accept: true })
    await approver.command({
      id,
      revision: revision + 1,
      action: "approve",
      note: "Gamma non risponde",
      overrideConsent: true,
    })
    await vi.waitFor(() => expect(audited).toHaveLength(2))
    expect(audited.map((e) => [e.input, e.before, e.after])).toEqual([
      [
        { id, action: "respondCollaboration", associationId: partnerId, accept: true },
        { associationId, status: "submitted", coOrganizer: partnerId, decision: null },
        { associationId, status: "submitted", deleted: false, coOrganizer: partnerId, decision: "confirmed" },
      ],
      [
        { id, action: "approve", overrideConsent: true },
        { associationId, status: "submitted" },
        { associationId, status: "approved", deleted: false, overrideConsent: true },
      ],
    ])
    expect(JSON.stringify(audited)).not.toMatch(/Gamma non risponde/)
  })
})

describe("Promotion API", () => {
  const as = (sub: string, permissions: string[] = []) =>
    context(permissions, { kind: "user", sub, client: "admin", telegramId: null })
  async function setup() {
    const { createAssociationPromotionRouter } = await import("@/associations/promotions-router")
    const t = promotionHarness()
    const router = createAssociationPromotionRouter(t.promotions, async (sub) => ({ name: sub }))
    return { t, router, associationId: await t.association() }
  }

  it("records who did what to which promotion, never its text, comments or reasons", async () => {
    const { t, router, associationId } = await setup()
    const caller = router.createCaller(as(owner.sub))
    const reviewer = router.createCaller(as("reviewer", ["admin:access", "associations:promotions:review"]))
    audited.length = 0
    const id = randomUUID()
    const body = { id, associationId, content: promotion({ text: "Chiamate +39 333 000 0000" }) }
    await caller.create(body)
    // A retry changes nothing, and is not recorded.
    await caller.create(body)
    await caller.command({ id, revision: 0, action: "submit" })
    await reviewer.command({ id, revision: 1, action: "comment", body: "Nota riservata", internal: true })
    await reviewer.command({ id, revision: 1, action: "approve", groups: infoGroup })
    await reviewer.command({ id, revision: 2, action: "reject", reason: "Motivo riservato" })
    await vi.waitFor(() => expect(audited).toHaveLength(5))
    const target = ["web.association.promotion", id]
    expect(audited.map((e) => [e.action, e.targetType, e.targetId, e.input])).toEqual([
      ["create", ...target, { id, associationId }],
      ["command", ...target, { id, action: "submit" }],
      ["command", ...target, { id, action: "comment", internal: true }],
      ["command", ...target, { id, action: "approve" }],
      ["command", ...target, { id, action: "reject" }],
    ])
    const targets = ["courseAll"]
    expect(audited.slice(1).map((e) => [e.before, e.after])).toEqual([
      [
        { associationId, status: "draft" },
        { associationId, status: "submitted", targets, groups: [] },
      ],
      [
        { associationId, status: "submitted" },
        { associationId, status: "submitted", targets, groups: [] },
      ],
      [
        { associationId, status: "submitted" },
        { associationId, status: "approved", targets, groups: [infoGroup[0].telegramId] },
      ],
      [
        { associationId, status: "approved" },
        { associationId, status: "rejected", targets, groups: [] },
      ],
    ])
    expect(JSON.stringify(audited)).not.toMatch(/\+39|riservat/)
    expect(t.promotionRows.get(id)?.status).toBe("rejected")
  })

  it("lets representatives search groups of both platforms and ask when they are free, never with a link", async () => {
    const { t, router, associationId } = await setup()
    await t.approved(associationId)
    const at = promotion().desiredAt
    const groups = [{ platform: "wa" as const, id: WHATSAPP.exam }]
    const caller = router.createCaller(as(owner.sub))
    const found = await caller.searchTargetGroups({ associationId, query: "info" })
    expect(found.map((g) => Object.keys(g).toSorted().join())).toEqual(found.map(() => "id,labels,platform,title"))
    expect(new Set(found.map((g) => g.platform))).toEqual(new Set(["tg", "wa"]))
    expect(await caller.firstFreeDate({ associationId, groups, at })).toEqual({
      at,
      groups: [{ ...groups[0], freeAt: at }],
    })
    const someone = router.createCaller(as("someone"))
    await expect(someone.searchTargetGroups({ associationId, query: "info" })).rejects.toMatchObject({
      code: "FORBIDDEN",
    })
    await expect(someone.firstFreeDate({ associationId, groups, at })).rejects.toMatchObject({ code: "FORBIDDEN" })
  })

  it("records whom the bot was told to post for, and what a reviewer said of a group", async () => {
    const { t, router, associationId } = await setup()
    t.botSwitch.on = true
    const id = await t.approved(associationId)
    const reviewer = router.createCaller(as("reviewer", ["admin:access", "associations:promotions:review"]))
    audited.length = 0
    const revision = () => t.promotionRows.get(id)!.revision
    const { telegramId } = infoGroup[0]
    await reviewer.command({ id, revision: revision(), action: "schedule", at: inDays(0), delivery: "bot" })
    const claim = async () => (await t.promotions.claimDelivery(new Date(), randomUUID()))!
    await t.promotions.recordDelivery(await claim(), { status: "unknown" })
    await reviewer.command({ id, revision: revision(), action: "settleDelivery", telegramId, posted: false })
    await reviewer.command({ id, revision: revision(), action: "retryDelivery", telegramIds: [telegramId] })
    await t.promotions.recordDelivery(await claim(), { status: "unknown" })
    const url = "https://t.me/c/1/2"
    await reviewer.command({ id, revision: revision(), action: "settleDelivery", telegramId, posted: true, url })
    await vi.waitFor(() => expect(audited).toHaveLength(4))
    expect(audited.map((e) => [e.input, (e.after as { deliveries: unknown }).deliveries])).toEqual([
      [{ id, action: "schedule", delivery: "bot" }, [{ telegramId, state: "pending" }]],
      [{ id, action: "settleDelivery", telegramId, posted: false }, [{ telegramId, state: "failed" }]],
      [{ id, action: "retryDelivery" }, [{ telegramId, state: "pending" }]],
      [{ id, action: "settleDelivery", telegramId, posted: true }, [{ telegramId, state: "sent" }]],
    ])
    expect(audited.at(-1)?.after).toMatchObject({ status: "published" })
    expect(await reviewer.get({ id })).toMatchObject({ posts: [{ telegramId, posted: true, link: url }] })
  })

  it("records the confirmed WhatsApp groups apart from Telegram's", async () => {
    const { t, router, associationId } = await setup()
    const id = await t.submitted(associationId)
    const reviewer = router.createCaller(as("reviewer", ["admin:access", "associations:promotions:review"]))
    audited.length = 0
    const groups = [{ targetIndex: 0, telegramId: null, whatsappId: WHATSAPP.info, title: "Informatica WA" }]
    await reviewer.command({ id, revision: 1, action: "approve", groups })
    await vi.waitFor(() => expect(audited).toHaveLength(1))
    expect(audited[0].after).toMatchObject({ status: "approved", groups: [], whatsappGroups: [WHATSAPP.info] })
    expect((await reviewer.get({ id })).resolution?.groups).toEqual(groups)
  })

  it("records the credits an approval charged and a rejection gave back", async () => {
    const { t, router, associationId } = await setup()
    t.credit.rules = { ...DEFAULT_CREDIT_RULES, enabled: true }
    const { current } = await t.credits.overview(manager)
    await t.credits.openPeriod(manager, { period: current, dryRun: false })
    const id = await t.submitted(associationId, { targets: [{ kind: "levelGeneral", level: "bachelor" }] })
    const reviewer = router.createCaller(as("reviewer", ["admin:access", "associations:promotions:review"]))
    audited.length = 0
    await reviewer.command({ id, revision: 1, action: "approve", groups: infoGroup })
    await reviewer.command({ id, revision: 2, action: "reject", reason: "No" })
    await vi.waitFor(() => expect(audited).toHaveLength(2))
    expect(audited.map((e) => e.after)).toMatchObject([
      { status: "approved", credits: { amount: 200, period: current, outcome: "charged" } },
      { status: "rejected", credits: { amount: 200, period: current, outcome: "returned" } },
    ])
  })

  it("reviews only with its own permission and `admin:access`", async () => {
    const { t, router, associationId } = await setup()
    const id = await t.submitted(associationId)
    for (const permissions of [
      ["admin:access", "associations:review"],
      ["associations:promotions:review"],
      ["admin:access", "associations:review", "associations:override"],
    ]) {
      const caller = router.createCaller(as("someone", permissions))
      await expect(caller.queue({})).rejects.toMatchObject({ code: "FORBIDDEN" })
      await expect(caller.searchGroups({ query: "info" })).rejects.toMatchObject({ code: "FORBIDDEN" })
      await expect(
        caller.checkGroups({ promotionId: id, groups: infoGroup, at: promotion().desiredAt })
      ).rejects.toMatchObject({ code: "FORBIDDEN" })
      await expect(caller.command({ id, revision: 1, action: "approve", groups: infoGroup })).rejects.toMatchObject({
        code: expect.stringMatching(/FORBIDDEN|NOT_FOUND/),
      })
    }
    const reviewer = router.createCaller(as("reviewer", ["admin:access", "associations:promotions:review"]))
    expect(await reviewer.queue({})).toHaveLength(1)
    expect(await reviewer.searchGroups({ query: "info" })).toHaveLength(1)
    // The exams are public data, for any signed-in account.
    expect(await router.createCaller(as("someone")).searchExams({ query: "fond" })).toHaveLength(1)
  })

  it("takes posters only from a representative of an active association, within the shared quota", async () => {
    const { t, router, associationId } = await setup()
    const upload = (sub: string, permissions: string[] = []) => {
      const data = new FormData()
      data.set("associationId", associationId)
      data.set("file", new File(["x"], "poster.png", { type: "image/png" }))
      return router.createCaller(as(sub, permissions)).uploadPoster(data)
    }
    await expect(upload("someone")).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(upload("reviewer", ["admin:access", "associations:promotions:review"])).rejects.toMatchObject({
      code: "FORBIDDEN",
    })
    await expect(upload(owner.sub)).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" })
    t.h.rows.get(associationId)!.status = "suspended"
    await expect(upload(owner.sub)).rejects.toMatchObject({ code: "FORBIDDEN" })
  })
})

describe("Credit API", () => {
  const ON = { ...DEFAULT_CREDIT_RULES, enabled: true }
  const MANAGE = ["admin:access", "associations:credits:manage"]
  const as = (sub: string, permissions: string[] = []) =>
    context(permissions, { kind: "user", sub, client: "admin", telegramId: null })
  async function setup() {
    const { createAssociationCreditRouter } = await import("@/associations/credits-router")
    const t = promotionHarness()
    const router = createAssociationCreditRouter(t.credits, async (sub) => ({ name: sub }))
    return { t, router, associationId: await t.association() }
  }

  it("records what changed in which account, never the reasons, and not what changed nothing", async () => {
    const { t, router, associationId } = await setup()
    t.credit.rules = ON
    const dearer = { ...ON, costs: { ...ON.costs, examGroup: 100 } }
    const direttivo = router.createCaller(as("manager", MANAGE))
    const { current } = await direttivo.overview()
    audited.length = 0
    expect(await direttivo.saveRules({ rules: dearer, from: ON })).toEqual(dearer)
    await direttivo.saveRules({ rules: dearer, from: dearer })
    await direttivo.openPeriod({ period: current, dryRun: true })
    // Opened again it gives nothing, and records nothing.
    for (const alreadyOpen of [false, true])
      expect(await direttivo.openPeriod({ period: current, dryRun: false })).toEqual({
        period: current,
        dryRun: false,
        alreadyOpen,
        granted: alreadyOpen ? 0 : 1,
        bonus: 0,
        sanctioned: 0,
      })
    const adjustment = { associationId, bucket: "general", amount: -50, reason: "Motivo riservato" } as const
    const sanction = { id: crypto.randomUUID(), associationId, reason: "Motivo riservato" }
    const id = crypto.randomUUID()
    // Each sent twice, as after an answer that never came: recorded once.
    for (let i = 0; i < 2; i++) await direttivo.adjust({ id, ...adjustment })
    for (let i = 0; i < 2; i++) expect(await direttivo.sanction(sanction)).toEqual({ associationId })
    await vi.waitFor(() => expect(audited).toHaveLength(5))
    expect(audited.map((e) => [e.action, e.targetType, e.targetId, e.input, e.before, e.after])).toEqual([
      ["saveRules", "web.association.creditRules", null, {}, ON, dearer],
      [
        "openPeriod",
        "web.association.creditPeriod",
        current,
        { period: current },
        null,
        { alreadyOpen: false, granted: 1, bonus: 0, sanctioned: 0 },
      ],
      ["associationCredits.renew", "web.association.credits", associationId, null, null, null],
      [
        "adjust",
        "web.association.credits",
        associationId,
        { associationId, bucket: "general", amount: -50 },
        null,
        { bucket: "general", amount: -50, period: current },
      ],
      [
        "sanction",
        "web.association.credits",
        associationId,
        { associationId },
        null,
        { period: current, general: 250, bonus: 0, fromPeriod: expect.any(String), periods: 2 },
      ],
    ])
    expect(JSON.stringify(audited)).not.toContain("riservato")
    await expect(direttivo.adjust({ id, ...adjustment, amount: -100 })).rejects.toMatchObject({ code: "CONFLICT" })
  })

  it("is managed only with its own permission and `admin:access`; every account reads the rules", async () => {
    const { t, router, associationId } = await setup()
    for (const permissions of [
      ["associations:credits:manage"],
      ["admin:access", "associations:review", "associations:promotions:review"],
    ]) {
      const caller = router.createCaller(as("someone", permissions))
      await expect(caller.overview()).rejects.toMatchObject({ code: "FORBIDDEN" })
      await expect(caller.saveRules({ rules: ON, from: ON })).rejects.toMatchObject({ code: "FORBIDDEN" })
    }
    const someone = router.createCaller(as("someone"))
    expect(await someone.rules()).toEqual(DEFAULT_CREDIT_RULES)
    await expect(someone.account({ associationId })).rejects.toMatchObject({ code: "NOT_FOUND" })
    expect(await router.createCaller(as(owner.sub)).account({ associationId })).toMatchObject({ associationId })
    expect(t.credit.entries).toEqual([])
  })
})
