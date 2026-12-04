import type { Actor } from "@polinetwork/auth-kit"
import { PDFDocument } from "pdf-lib"
import { beforeAll, describe, expect, it, vi } from "vitest"
import type { AuditTargetOf } from "@/audit/option"
import type { Context } from "@/trpc"
import { admitExistingInput, admitInput, harness, registerInput } from "./soci-fixtures"

Object.assign(process.env, {
  NODE_ENV: "test",
  ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  DB_HOST: "localhost",
  DB_USER: "postgres",
  DB_PASS: "postgres",
  DB_NAME: "soci_test",
})
let makeRouter: typeof import("@/soci/router").createSociRouter
beforeAll(async () => {
  makeRouter = (await import("@/soci/router")).createSociRouter
})

const DIRETTIVO = ["admin:access", "soci:read", "soci:write"]
const user: Actor = { kind: "user", sub: "usr_direttivo", client: "admin-dashboard", telegramId: null }

function context(granted = DIRETTIVO, actor: Actor = user, scopes = ["backend:admin"]): Context {
  return {
    auth: { kind: "token", actor, scopes: new Set(scopes) },
    access: {
      has: (_, p) => granted.includes(p),
      current: () => null,
      subjectBySub: () => undefined,
      subjectByTelegramId: () => undefined,
      status: () => ({ fresh: true, generation: 1, subjects: 1, lastSyncAt: 1 }),
    },
  }
}

describe("Soci tRPC contract", () => {
  it("gives every procedure a dashboard policy with its soci permission", () => {
    const r = makeRouter(harness().service)
    const procedures = (
      r as unknown as { _def: { procedures: Record<string, { _def: { meta: { policy: unknown } } }> } }
    )._def.procedures
    expect(
      Object.fromEntries(Object.entries(procedures).map(([path, p]) => [path, { policy: p._def.meta.policy }]))
    ).toEqual({
      "members.list": { policy: { user: { scope: "backend:admin", permission: "soci:read" } } },
      "members.get": { policy: { user: { scope: "backend:admin", permission: "soci:read" } } },
      "members.unregistered": { policy: { user: { scope: "backend:admin", permission: "soci:read" } } },
      "members.admit": { policy: { user: { scope: "backend:admin", permission: "soci:write" } } },
      "members.register": { policy: { user: { scope: "backend:admin", permission: "soci:write" } } },
      "members.findAccount": { policy: { user: { scope: "backend:admin", permission: "soci:write" } } },
      "members.admitExisting": { policy: { user: { scope: "backend:admin", permission: "soci:write" } } },
      "members.update": { policy: { user: { scope: "backend:admin", permission: "soci:write" } } },
      "members.end": { policy: { user: { scope: "backend:admin", permission: "soci:write" } } },
      "members.restore": { policy: { user: { scope: "backend:admin", permission: "soci:write" } } },
      "members.setNumber": { policy: { user: { scope: "backend:admin", permission: "soci:write" } } },
      "lapse.preview": { policy: { user: { scope: "backend:admin", permission: "soci:read" } } },
      "accounts.pendingDeletion": { policy: { user: { scope: "backend:admin", permission: "soci:read" } } },
      "accounts.delete": { policy: { user: { scope: "backend:admin", permission: "soci:delete" } } },
      "fees.list": { policy: { user: { scope: "backend:admin", permission: "soci:read" } } },
      "fees.file": { policy: { user: { scope: "backend:admin", permission: "soci:read" } } },
      "fees.confirm": { policy: { user: { scope: "backend:admin", permission: "soci:write" } } },
      "fees.reject": { policy: { user: { scope: "backend:admin", permission: "soci:write" } } },
      "fees.markPaid": { policy: { user: { scope: "backend:admin", permission: "soci:write" } } },
      "me.get": { policy: { user: { scope: "backend:admin", permission: "people:self" } } },
      "me.uploadReceipt": { policy: { user: { scope: "backend:admin", permission: "people:self" } } },
      "me.completeDetails": { policy: { user: { scope: "backend:admin", permission: "people:self" } } },
    })
  })

  it("records soci changes without their details, naming a socio only by a valid member number", () => {
    const r = makeRouter(harness().service)
    type Def = { _def: { type: string; meta: { audit: { capture: string; target: AuditTargetOf } } } }
    const procedures = (r as unknown as { _def: { procedures: Record<string, Def> } })._def.procedures
    const mutations = Object.values(procedures).filter((p) => p._def.type === "mutation")
    expect(mutations).toHaveLength(13)
    for (const p of mutations) expect(p._def.meta.audit.capture).toBe("minimal")
    const target = procedures["members.update"]._def.meta.audit.target
    expect(target({ input: { number: 12, details: {} }, data: undefined })).toEqual({ type: "soci.member", id: 12 })
    expect(target({ input: { account: {} }, data: { number: 13 } })).toEqual({ type: "soci.member", id: 13 })
    expect(target({ input: { number: "RSSMRA80A01F205X" }, data: undefined })).toEqual({
      type: "soci.member",
      id: null,
    })
  })

  it("needs admin:access as well as the soci permission", async () => {
    const r = makeRouter(harness().service)
    await expect(r.createCaller({}).members.list()).rejects.toMatchObject({ code: "UNAUTHORIZED" })
    await expect(r.createCaller(context(["soci:read", "soci:write"])).members.list()).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "Missing admin:access",
    })
    await expect(
      r.createCaller(context(["admin:access", "soci:read"])).members.admit(admitInput())
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    const readOnly = r.createCaller(context(["admin:access", "soci:read"]))
    await expect(readOnly.members.findAccount({ mail: "grace.hopper" })).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(readOnly.members.admitExisting(admitExistingInput("mock-member-grace"))).rejects.toMatchObject({
      code: "FORBIDDEN",
    })
    await expect(
      r.createCaller(context(DIRETTIVO, { kind: "service", client: "bot" })).members.list()
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect(await r.createCaller(context(["admin:access", "soci:read"])).members.list()).toEqual({
      members: [],
      directoryAvailable: true,
      // Ada holds 1001 and Alan 1002 in the mock directory.
      nextNumber: 1003,
    })
  })

  it("validates the codice fiscale before reaching Microsoft 365, and takes the author from the token", async () => {
    const h = harness()
    const caller = makeRouter(h.service).createCaller(context())
    const input = admitInput()
    await expect(
      caller.members.admit({ ...input, details: { ...input.details, codiceFiscale: "RSSMRA80A01H501X" } })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
    expect(await h.directory.findByMail("mario.rossi@polinetwork.org")).toBeNull()

    await caller.members.admit(input)
    expect((await caller.members.get({ number: 344 })).createdBy).toBe("usr_direttivo")
  })

  it("requires a signed-in dashboard writer with admin:access for ending and restoring", async () => {
    const h = harness()
    const router = makeRouter(h.service)
    const end = { number: 1002, endedOn: "2026-11-09", endReason: "other" as const }
    const restore = { number: 1002, reason: "Errore" }
    const endCall = vi.spyOn(h.service, "end")
    const restoreCall = vi.spyOn(h.service, "restore")
    for (const [ctx, code] of [
      [{}, "UNAUTHORIZED"],
      [context(["soci:write"]), "FORBIDDEN"],
      [context(["admin:access", "soci:read"]), "FORBIDDEN"],
      [context(DIRETTIVO, { kind: "service", client: "bot" }), "FORBIDDEN"],
      [context(DIRETTIVO, user, []), "FORBIDDEN"],
    ] as const) {
      const caller = router.createCaller(ctx)
      await expect(caller.members.end(end)).rejects.toMatchObject({ code })
      await expect(caller.members.restore(restore)).rejects.toMatchObject({ code })
    }
    expect(endCall).not.toHaveBeenCalled()
    expect(restoreCall).not.toHaveBeenCalled()
  })

  it("validates lifecycle inputs and records the token's author on both transitions", async () => {
    const h = harness()
    await h.service.register("usr_registrar", registerInput("mock-member-alan"))
    const caller = makeRouter(h.service).createCaller(context())
    const end = { number: 1002, endedOn: "2026-11-09", endReason: "resigned" as const }
    const remove = vi.spyOn(h.directory, "removeFromSoci")
    const add = vi.spyOn(h.directory, "addToSoci")
    await expect(caller.members.end({ ...end, endReason: "lapsed" as never })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    })
    await expect(caller.members.end({ ...end, endedOn: "2026-02-30" })).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await expect(caller.members.restore({ number: 1002, reason: "  " })).rejects.toMatchObject({ code: "BAD_REQUEST" })
    expect(remove).not.toHaveBeenCalled()
    expect(add).not.toHaveBeenCalled()

    await caller.members.end(end)
    await caller.members.restore({ number: 1002, reason: "  Cessazione registrata per errore  " })
    const history = await h.store.activity(h.rows[0].id)
    expect(history.slice(0, 2)).toMatchObject([
      { actor: user.sub, text: "Membership restored: Cessazione registrata per errore" },
      { actor: user.sub, text: "Membership ended on 2026-11-09 (resigned)" },
    ])
  })

  it("keeps account deletion behind soci:delete and reads behind soci:read", async () => {
    const h = harness()
    await h.service.register("usr_registrar", registerInput("mock-member-alan"))
    await h.service.end(user.sub, { number: 1002, endedOn: "2026-11-09", endReason: "other", endNote: null })
    const router = makeRouter(h.service)
    const input = { entraObjectId: "mock-member-alan" }
    await expect(router.createCaller(context()).accounts.delete(input)).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(router.createCaller(context(["soci:delete"])).accounts.delete(input)).rejects.toMatchObject({
      code: "FORBIDDEN",
    })
    await expect(
      router.createCaller(context(["admin:access", "soci:delete"])).accounts.pendingDeletion()
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    const reader = router.createCaller(context(["admin:access", "soci:read"]))
    expect(await reader.accounts.pendingDeletion()).toHaveLength(1)
    expect((await reader.lapse.preview()).enabled).toBe(false)
    const deleter = router.createCaller(context(["admin:access", "soci:delete"]))
    await expect(deleter.accounts.delete({ entraObjectId: "" })).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await deleter.accounts.delete(input)
    expect((await h.store.activity(h.rows[0].id))[0].actor).toBe(user.sub)
  })

  it("finds the socio of me.* by the account's Microsoft 365 object ID, and refuses anyone else", async () => {
    const h = harness()
    await h.service.register("usr_direttivo", registerInput("mock-member-alan"))
    await h.service.runDaily()
    const soci = makeRouter(h.service)
    const signedIn = (entraObjectId: string | null, granted = ["people:self"]) => {
      const ctx = context(granted, { ...user, sub: "usr_socio" })
      return soci.createCaller({
        ...ctx,
        access: { ...ctx.access, current: () => ({ bySub: () => ({ entraObjectId }) }) as never },
      } as Context)
    }

    expect((await signedIn("mock-member-alan").me.get()).number).toBe(1002)
    await expect(signedIn("mock-member-alan", ["admin:access"]).me.get()).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(signedIn(null).me.get()).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(signedIn("mock-member-grace").me.get()).rejects.toMatchObject({ code: "NOT_FOUND" })

    const doc = await PDFDocument.create()
    doc.addPage([100, 100])
    const form = (file: Blob, declaredCents = "500") => {
      const fd = new FormData()
      fd.set("file", file, "bonifico.pdf")
      fd.set("transferDate", "2026-11-09")
      fd.set("declaredCents", declaredCents)
      return fd
    }
    const pdf = new Blob([new Uint8Array(await doc.save())], { type: "application/pdf" })
    await expect(signedIn("mock-member-alan").me.uploadReceipt(form(pdf, "zero"))).rejects.toMatchObject({
      code: "BAD_REQUEST",
    })
    await expect(
      signedIn("mock-member-alan").me.uploadReceipt(form(new Blob([new Uint8Array(10 * 1024 * 1024 + 1)])))
    ).rejects.toThrow(/larger than 10 MB/)
    await signedIn("mock-member-alan").me.uploadReceipt(form(pdf))
    expect((await signedIn("mock-member-alan").me.get()).fees[0]).toMatchObject({
      status: "uploaded",
      upload: { fileName: "bonifico.pdf", declaredCents: 500 },
    })
    expect((await h.service.get({ number: 1002 })).activity[0].actor).toBe("usr_socio")
  })
})
