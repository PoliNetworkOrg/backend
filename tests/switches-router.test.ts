import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { Context } from "@/trpc"

Object.assign(process.env, {
  NODE_ENV: "test",
  LOG_LEVEL: "silent",
  ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  DB_HOST: "localhost",
  DB_USER: "postgres",
  DB_PASS: "postgres",
  DB_NAME: "switches_test",
})

const audited = vi.hoisted(() => [] as Array<Record<string, unknown>>)
const unnamed = vi.hoisted(() => ({ fail: false }))
vi.mock("@/audit/store", () => ({ writeAuditEvent: async (event: Record<string, unknown>) => audited.push(event) }))
vi.mock("@/db", () => ({ DB: {}, SCHEMA: {} }))
vi.mock("@/audit/names", () => ({
  userNames: async (subs: string[]) => {
    if (unnamed.fail) throw new Error("connection refused")
    return new Map(subs.filter((sub) => sub === "usr_ada").map((sub) => [sub, "Ada"]))
  },
}))

import { memoryStore, REGISTRY, recordingLog } from "./switches-fixtures"

const AT = new Date("2026-12-26T12:00:00Z")
const memory = memoryStore()
const off = { name: "safe", on: false, expected: true, reason: "  The bot is failing  " }

let caller: (...permissions: string[]) => Caller
let reader: Caller
let master: Caller
type Caller = ReturnType<ReturnType<typeof import("@/routers/switches").createSwitchesRouter>["createCaller"]>

// Imported once the environment is set.
beforeAll(async () => {
  const { createSwitchesRouter } = await import("@/routers/switches")
  const { createSwitches } = await import("@/switches/service")
  const router = createSwitchesRouter(
    createSwitches({
      registry: REGISTRY,
      deletions: { purge: async () => ({ count: 12, unit: "synthetic records" }) },
      store: memory.store,
      log: recordingLog().log,
      now: () => AT,
    })
  )
  caller = (...permissions) =>
    router.createCaller({
      auth: {
        kind: "token",
        actor: { kind: "user", sub: "usr_ada", client: "admin", telegramId: null },
        scopes: new Set(["backend:admin"]),
      },
      access: {
        has: (_, permission) => permissions.includes(permission),
        current: () => null,
        subjectBySub: () => undefined,
        subjectByTelegramId: () => undefined,
        status: () => ({ lastSyncAt: 1, fresh: true, generation: 1, subjects: 1 }),
      },
    } satisfies Context)
  reader = caller("audit:read")
  master = caller("audit:read", "switches:manage")
}, 60_000)

beforeEach(() => {
  memory.rows.clear()
  unnamed.fail = false
  audited.length = 0
})

describe("switches", () => {
  it("lets readers of the audit log see the switches, and only holders of switches:manage change them", async () => {
    expect((await reader.list()).map((item) => item.name)).toEqual(["safe", "purge"])
    await expect(reader.preview({ name: "purge" })).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(reader.set(off)).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect(memory.rows.size).toBe(0)
    await expect(caller("admin:access").list()).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect(await master.preview({ name: "safe" })).toBeNull()
    expect(await master.preview({ name: "purge" })).toEqual({ count: 12, unit: "synthetic records" })
  })

  it("answers a change as the list does, with who made it and why", async () => {
    const [before] = await reader.list()
    expect(before).toEqual({
      name: "safe",
      title: "Safe",
      description: "On by default.",
      on: true,
      default: true,
      deletes: false,
      permanent: true,
      reviewBy: null,
      reviewDue: false,
      waitsFor: null,
      issue: "https://github.com/PoliNetworkOrg/backend/issues/1",
      changed: null,
    })
    const after = await master.set(off)
    expect(after).toEqual({
      ...before,
      on: false,
      changed: { at: AT, bySub: "usr_ada", byName: "Ada", reason: "The bot is failing" },
    })
    expect((await reader.list())[0]).toEqual(after)
  })

  it("asks for a reason of 3 to 500 characters", async () => {
    for (const reason of ["", "  no  ", "x".repeat(501)])
      await expect(master.set({ ...off, reason })).rejects.toMatchObject({ code: "BAD_REQUEST" })
    expect(memory.rows.size).toBe(0)
  })

  it("records the switch, both states and the reason of a change", async () => {
    await master.set(off)
    await master.set({ name: "purge", on: true, expected: false, reason: "Published", confirm: "purge" })
    expect(audited).toEqual([
      expect.objectContaining({
        action: "set",
        actorSub: "usr_ada",
        outcome: "success",
        targetType: "switches.switch",
        targetId: "safe",
        targetLabel: "Safe",
        reason: "The bot is failing",
        input: { name: "safe", on: false },
        before: { on: true },
        after: { on: false, wouldDelete: null },
      }),
      expect.objectContaining({ targetId: "purge", before: { on: false }, after: { on: true, wouldDelete: 12 } }),
    ])
  })

  it("records nothing when a person had already decided the same", async () => {
    await master.set(off)
    audited.length = 0
    const again = await master.set({ ...off, expected: false, reason: "Once more" })
    expect(again.changed?.reason).toBe("The bot is failing")
    expect(audited).toEqual([])
  })

  it("keeps a saved change a success when its author's name can't be read", async () => {
    unnamed.fail = true
    expect(await master.set(off)).toMatchObject({ on: false, changed: { bySub: "usr_ada", byName: null } })
    expect(audited).toEqual([expect.objectContaining({ outcome: "success", after: { on: false, wouldDelete: null } })])
  })

  it("records a refused change as a failure, without states", async () => {
    await expect(master.set({ ...off, expected: false })).rejects.toMatchObject({
      code: "CONFLICT",
      cause: { reason: "switch_changed" },
    })
    expect(audited).toEqual([
      expect.objectContaining({ outcome: "failure", targetId: "safe", targetLabel: "Safe", before: null, after: null }),
    ])
  })
})
