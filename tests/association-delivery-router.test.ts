import { randomUUID } from "node:crypto"
import type { Actor } from "@polinetwork/auth-kit"
import { beforeAll, describe, expect, it, vi } from "vitest"
import type { Context } from "@/trpc"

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
type Operator = import("@/associations/delivery/operator").DeliveryOperator
type ResolveInput = import("@/associations/delivery/operator").ResolveInput
let makeRouter: typeof import("@/associations/delivery/router").createAssociationDeliveryRouter
beforeAll(async () => {
  ;({ createAssociationDeliveryRouter: makeRouter } = await import("@/associations/delivery/router"))
})

const sub = "operator-sub"
function context(
  permissions: string[],
  fresh = true,
  actor: Actor = { kind: "user", sub, client: "admin", telegramId: null }
): Context {
  return {
    auth: { kind: "token", actor, scopes: new Set(["backend:admin"]) },
    access: {
      has: (_, permission) => permissions.includes(permission),
      current: () => null,
      subjectBySub: () => undefined,
      subjectByTelegramId: () => undefined,
      status: () => ({ fresh, generation: 1, subjects: 1, lastSyncAt: 1 }),
    },
  }
}
const operatorPermissions = ["admin:access", "associations:review"]
function fakeOperator(result: Awaited<ReturnType<Operator["resolve"]>>) {
  const calls: ResolveInput[] = []
  const operator: Operator = {
    overview: async () => ({
      open: { pending: 1, leased: 0, dispatching: 0, unknown: 0 },
      oldestUnknownSeconds: null,
      unknown: [],
      resolved: [],
    }),
    resolve: async (input) => {
      calls.push(input)
      return result
    },
  }
  return { operator, calls }
}
const settled = {
  ok: true as const,
  before: { state: "unknown", attempts: 3, resolution: null },
  after: { state: "pending", attempts: 3, resolution: "not_delivered" as const },
}

describe("Association delivery operator API", () => {
  it("is open to portal reviewers with admin access only", async () => {
    const { operator, calls } = fakeOperator(settled)
    const router = makeRouter(operator, "associations:review")
    const input = { id: randomUUID(), attemptId: randomUUID(), resolution: "delivered" as const }
    await expect(router.createCaller({}).overview()).rejects.toMatchObject({ code: "UNAUTHORIZED" })
    for (const permissions of [[], ["associations:review"], ["admin:access"], ["admin:access", "web:content:write"]]) {
      await expect(router.createCaller(context(permissions)).overview()).rejects.toMatchObject({ code: "FORBIDDEN" })
      await expect(router.createCaller(context(permissions)).resolve(input)).rejects.toMatchObject({
        code: "FORBIDDEN",
      })
    }
    await expect(
      router.createCaller(context(operatorPermissions, true, { kind: "service", client: "web" })).overview()
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect(calls).toEqual([])
    expect((await router.createCaller(context(operatorPermissions)).overview()).open.pending).toBe(1)
  })

  it("records who settled an unknown outcome, on which mail, and the states before and after", async () => {
    const { operator, calls } = fakeOperator(settled)
    const router = makeRouter(operator, "associations:review")
    const input = { id: randomUUID(), attemptId: randomUUID(), resolution: "not_delivered" as const, resend: true }
    audited.length = 0
    expect(await router.createCaller(context(operatorPermissions)).resolve(input)).toEqual(settled.after)
    expect(calls).toEqual([{ ...input, by: sub }])
    await vi.waitFor(() => expect(audited).toHaveLength(1))
    expect(audited[0]).toMatchObject({
      action: "resolve",
      actorSub: sub,
      outcome: "success",
      targetType: "web.association.mail",
      targetId: input.id,
      input,
      before: settled.before,
      after: settled.after,
    })
  })

  it("sends again only a confirmed non-delivery, with permissions read from a fresh snapshot", async () => {
    const { operator, calls } = fakeOperator(settled)
    const router = makeRouter(operator, "associations:review")
    const id = randomUUID()
    const attemptId = randomUUID()
    await expect(
      router
        .createCaller(context(operatorPermissions))
        .resolve({ id, attemptId, resolution: "delivered", resend: true })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
    audited.length = 0
    await expect(
      router
        .createCaller(context(operatorPermissions, false))
        .resolve({ id, attemptId, resolution: "not_delivered", resend: true })
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" })
    expect(calls).toEqual([])
    await vi.waitFor(() => expect(audited).toHaveLength(1))
    expect(audited[0]).toMatchObject({ outcome: "failure", targetId: id })
    // Settling without a resend does not need it.
    await router
      .createCaller(context(operatorPermissions, false))
      .resolve({ id, attemptId, resolution: "not_delivered", resend: false })
    expect(calls).toHaveLength(1)
  })

  it("reports an attempt that is gone, settled or no longer kept, and records it as a failure", async () => {
    const input = { id: randomUUID(), attemptId: randomUUID(), resolution: "not_delivered" as const, resend: true }
    for (const [reason, code] of [
      ["not_found", "NOT_FOUND"],
      ["stale", "CONFLICT"],
      ["not_resendable", "PRECONDITION_FAILED"],
    ] as const) {
      const router = makeRouter(fakeOperator({ ok: false, reason }).operator, "associations:review")
      audited.length = 0
      await expect(router.createCaller(context(operatorPermissions)).resolve(input)).rejects.toMatchObject({ code })
      await vi.waitFor(() => expect(audited).toHaveLength(1))
      expect(audited[0]).toMatchObject({ outcome: "failure", targetType: "web.association.mail", targetId: input.id })
      expect(audited[0]?.after ?? null).toBeNull()
    }
  })
})
