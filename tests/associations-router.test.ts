import { randomUUID } from "node:crypto"
import type { Actor } from "@polinetwork/auth-kit"
import { beforeAll, describe, expect, it, vi } from "vitest"
import { RRI_CREDIT_RULES } from "@/associations/contract"
import { createCreditService } from "@/associations/credits"
import type { Context } from "@/trpc"
import { creditHarness, eventHarness, harness, owner, profile, promotionHarness, staff } from "./associations-fixture"

const audited: Record<string, unknown>[] = []
vi.mock("@/audit/store", () => ({ writeAuditEvent: async (event: Record<string, unknown>) => audited.push(event) }))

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
beforeAll(async () => {
  ;({ createAssociationRouter: makeRouter, imageKind } = await import("@/associations/router"))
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
  it("reports role drift only to the Direttivo", async () => {
    const h = harness()
    const { compareAssociationRoles } = await import("@/associations/delivery")
    const { createAssociationService } = await import("@/associations/service")
    await h.registered()
    const directory = {
      roles: [{ key: "representative", name: "Representative", binding: "association" }],
      users: [
        {
          sub: "former",
          name: "Former representative",
          roles: ["representative"],
          assigned: [],
          email: null,
          telegramId: null,
          telegramUsername: null,
        },
      ],
    }
    const inspect = vi.fn(async () => compareAssociationRoles([...h.rows.values()], directory, []))
    const service = createAssociationService(h.store, "https://admin.example.org", inspect)
    const router = makeRouter(service)
    expect((await router.createCaller(context(["admin:access"])).list()).roleDrift).toBeNull()
    expect(inspect).not.toHaveBeenCalled()
    const approver = router.createCaller(context(["admin:access", "associations:review"]))
    expect((await approver.list()).roleDrift).toMatchObject({
      status: "checked",
      items: expect.arrayContaining([
        { sub: owner.sub, name: owner.name, kind: "missing" },
        {
          sub: "former",
          name: "Former representative",
          kind: "extra",
        },
      ]),
    })
    expect(compareAssociationRoles([...h.rows.values()], directory, [owner.sub, "former"]).items).toEqual([])
  })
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
    // Approved, but the portal opens on the record only with the role Auth gives: associations:manage.
    expect((await router.createCaller(context()).get({ id })).role).toBeNull()
    expect((await router.createCaller(context(["associations:manage"])).get({ id })).role).toBe("responsible")
    const stranger = router.createCaller(
      context([], { kind: "user", sub: "stranger", client: "admin", telegramId: null })
    )
    await expect(stranger.get({ id })).rejects.toMatchObject({ code: "NOT_FOUND" })
    expect(await stranger.directory()).toEqual([
      {
        id,
        name: "Association",
        revision: 1,
        acronym: "A",
        programmes: [],
        campuses: [],
        crossProgramme: false,
        contacts: [],
        collaboration: { open: false, contactId: null },
      },
    ])
    // Approving needs associations:review with admin:access; editing website content is not enough any more.
    expect((await router.createCaller(context(["associations:review"])).list()).operator).toBe(false)
    expect((await router.createCaller(context(["admin:access", "web:content:write"])).list()).operator).toBe(false)
    expect((await router.createCaller(context(["admin:access", "associations:review"])).list()).operator).toBe(true)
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
    expect(JSON.stringify(audited[0])).not.toContain("Secret")
  })
  it("lists role issues by name to operators only, and lets them retry or dismiss one once, recorded", async () => {
    const h = harness()
    const id = randomUUID()
    h.issues.push({
      id,
      sub: owner.sub,
      intent: "give",
      state: "refused",
      message: "Missing associations:review",
      attempts: 0,
      at: new Date().toISOString(),
    })
    const delivered = vi.fn(async () => undefined)
    const router = makeRouter(h.service, async (sub) => ({ name: sub === owner.sub ? "Owner Name" : sub }), delivered)
    const approver = router.createCaller(
      context(["admin:access", "associations:review"], {
        kind: "user",
        sub: staff.sub,
        client: "admin",
        telegramId: null,
      })
    )
    expect((await router.createCaller(context()).list()).roleIssues).toEqual([])
    await expect(router.createCaller(context()).roleIssue({ id, action: "retry" })).rejects.toMatchObject({
      code: "FORBIDDEN",
    })
    expect((await approver.list()).roleIssues).toMatchObject([{ id, sub: owner.sub, name: "Owner Name" }])
    audited.length = 0
    expect(await approver.roleIssue({ id, action: "retry" })).toEqual({ id })
    expect(h.resolved).toEqual([{ id, operator: staff.sub, action: "retry" }])
    // The retry is delivered right away.
    expect(delivered).toHaveBeenCalled()
    await expect(approver.roleIssue({ id, action: "dismiss" })).rejects.toMatchObject({ code: "CONFLICT" })
    await vi.waitFor(() => expect(audited).toHaveLength(2))
    expect(audited[0]).toMatchObject({
      action: "roleIssue",
      targetType: "web.association.role",
      targetId: id,
      targetLabel: "Owner Name",
      input: { id, action: "retry" },
      before: { state: "refused", intent: "give", attempts: 0 },
    })
  })
  it("opens the promotion queue only to operators holding both permissions", async () => {
    const h = harness()
    await h.registered()
    const router = makeRouter(h.service, undefined, undefined, { promotions: promotionHarness(h).service })
    for (const permissions of [["associations:review"], ["admin:access", "web:content:write"]])
      await expect(router.createCaller(context(permissions)).promotions.queue({})).rejects.toMatchObject({
        code: "FORBIDDEN",
      })
    expect(await router.createCaller(context(["admin:access", "associations:review"])).promotions.queue({})).toEqual([])
  })
  it("refuses a web editor without associations:review every approver action of the extras", async () => {
    const h = harness()
    const id = await h.registered()
    const credits = creditHarness(h)
    const router = makeRouter(h.service, undefined, undefined, {
      promotions: promotionHarness(h, undefined, credits).service,
      events: eventHarness(h).service,
      credits: createCreditService(
        credits.store,
        {
          get: async (x) => structuredClone(h.rows.get(x) ?? null),
          list: async () => structuredClone([...h.rows.values()]),
        },
        { promotions: async () => [] }
      ),
    })
    const editor = router.createCaller(
      context(["admin:access", "web:content:write"], {
        kind: "user",
        sub: staff.sub,
        client: "admin",
        telegramId: null,
      })
    )
    const refused = { code: "FORBIDDEN" }
    await expect(editor.promotions.queue({})).rejects.toMatchObject(refused)
    await expect(editor.events.queue({})).rejects.toMatchObject(refused)
    await expect(editor.credits.config()).rejects.toMatchObject(refused)
    await expect(editor.credits.saveConfig(RRI_CREDIT_RULES)).rejects.toMatchObject(refused)
    const grant = { associationId: id, kind: "credit" as const, amount: 100, reason: "Prova", commandId: randomUUID() }
    await expect(editor.credits.operate(grant)).rejects.toMatchObject(refused)
    await expect(
      editor.credits.semester({ period: "S1", amount: 300, resetUnused: false, reason: "S" })
    ).rejects.toMatchObject(refused)
    const entry = { kind: "campus" as const, slug: "como", nameIt: "Como", nameEn: "Como", active: true }
    await expect(editor.saveCatalogue(entry)).rejects.toMatchObject(refused)
    const approver = router.createCaller(
      context(["admin:access", "associations:review"], {
        kind: "user",
        sub: staff.sub,
        client: "admin",
        telegramId: null,
      })
    )
    await expect(approver.credits.operate(grant)).rejects.toMatchObject(refused)
    expect(await approver.saveCatalogue(entry)).toEqual({ ok: true })
    const actor = { kind: "user" as const, sub: staff.sub, client: "admin", telegramId: null }
    const withoutAdmin = router.createCaller(context(["associations:credits:manage"], actor))
    await expect(withoutAdmin.credits.config()).rejects.toMatchObject(refused)
    const creditManager = router.createCaller(context(["admin:access", "associations:credits:manage"], actor))
    expect(await creditManager.credits.operate(grant)).toEqual({ id })
    await expect(creditManager.promotions.queue({})).rejects.toMatchObject(refused)
    await expect(creditManager.saveCatalogue(entry)).rejects.toMatchObject(refused)
  })
  it("refuses a representative whose associations:manage Auth took back, though still approved here", async () => {
    const h = harness()
    const id = await h.registered()
    const router = makeRouter(h.service, undefined, undefined, { promotions: promotionHarness(h).service })
    const promotion = {
      associationId: id,
      content: {
        title: "Evento",
        text: "Testo",
        link: "",
        poster: null,
        channels: [{ channel: "poliassociazioni" as const, programme: null, note: "" }],
        audience: { everyone: true, programmes: [], campuses: [] },
        desiredDate: null,
        deadline: null,
        eventId: null,
      },
      commandId: randomUUID(),
    }
    const withoutRole = router.createCaller(context([]))
    await expect(withoutRole.promotions.create(promotion)).rejects.toMatchObject({ code: "FORBIDDEN" })
    const revision = h.rows.get(id)?.revision ?? 0
    for (const action of [
      { action: "handoverStart" as const },
      { action: "collaboration" as const, open: true, contactId: null },
    ])
      await expect(withoutRole.command({ id, revision, commandId: randomUUID(), ...action })).rejects.toMatchObject({
        code: "FORBIDDEN",
      })
    expect((await withoutRole.get({ id })).canEdit).toBe(false)
    const withRole = router.createCaller(context(["associations:manage"]))
    expect(await withRole.promotions.create({ ...promotion, commandId: randomUUID() })).toHaveProperty("id")
  })
  it("validates stored text and treats UUID spellings as the same identifiers", async () => {
    const h = harness()
    const caller = makeRouter(h.service).createCaller(context())
    const id = await h.registered()
    expect((await caller.lookup({ id: id.toUpperCase() })).id).toBe(id)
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
