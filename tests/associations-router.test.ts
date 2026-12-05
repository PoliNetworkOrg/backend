import { randomUUID } from "node:crypto"
import type { Actor } from "@polinetwork/auth-kit"
import { beforeAll, describe, expect, it, vi } from "vitest"
import type { Context } from "@/trpc"
import { harness, owner, profile, staff } from "./associations-fixture"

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
    expect(await stranger.directory()).toEqual([{ id, name: "Association", revision: 1 }])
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
  it("keeps a registration's explanation out of the audit event", async () => {
    const h = harness()
    const router = makeRouter(h.service)
    audited.length = 0
    await router.createCaller(context()).create({
      profile,
      explanation: "Call me on +39 333 000 0000",
      submit: true,
      commandId: randomUUID(),
    })
    await vi.waitFor(() => expect(audited).toHaveLength(1))
    expect(audited[0]).toMatchObject({ action: "create", input: { submit: true } })
    expect(JSON.stringify(audited[0])).not.toContain("+39")
  })
  it("accepts only whole PNG and JPEG logos, not a bare signature", () => {
    const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
    const chunk = (type: string, data: Buffer) => {
      const length = Buffer.alloc(4)
      length.writeUInt32BE(data.length)
      return Buffer.concat([length, Buffer.from(type, "latin1"), data, Buffer.alloc(4)])
    }
    const png = Buffer.concat([signature, chunk("IHDR", Buffer.alloc(13)), chunk("IEND", Buffer.alloc(0))])
    expect(imageKind(png)).toBe("png")
    expect(imageKind(signature)).toBeNull()
    expect(imageKind(png.subarray(0, png.length - 12))).toBeNull()
    expect(imageKind(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0xff, 0xd9]))).toBe("jpeg")
    expect(imageKind(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBeNull()
  })
})
