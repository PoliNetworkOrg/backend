import { beforeEach, expect, it, vi } from "vitest"
import { auditRecorder } from "@/audit"

const state = vi.hoisted(() => ({
  projects: { id: Symbol("id"), title: Symbol("title"), order: Symbol("order") },
  rows: [] as { id: number; title: string; order: number }[],
  calls: [] as string[],
}))
vi.mock("drizzle-orm", async (importOriginal) => ({
  ...(await importOriginal<typeof import("drizzle-orm")>()),
  asc: (column: unknown) => column,
  eq: (_column: unknown, id: number) => id,
}))
// The order travels as the list itself, so the mocked update below can apply it as PostgreSQL would.
vi.mock("@/utils/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/db")>()),
  listOrder: (ids: number[]) => ({ source: ids, id: "list_order.id", position: "list_order.ordinal - 1" }),
}))
vi.mock("@/azure/blob", () => ({ uploadBlob: vi.fn(), deleteBlob: vi.fn() }))
vi.mock("@/logger", () => ({ logger: { error: vi.fn(), info: vi.fn(), debug: vi.fn() } }))
vi.mock("@/utils/web", () => ({ getImageExtension: vi.fn() }))
vi.mock("@/db", () => {
  const tx = {
    execute: async () => {
      state.calls.push("lock")
    },
    select: (fields: Record<string, unknown>) => ({
      from: () => ({
        orderBy: async () =>
          state.calls.push("select") &&
          [...state.rows]
            .sort((a, b) => a.order - b.order)
            .map((row) => Object.fromEntries(Object.keys(fields).map((key) => [key, row[key as keyof typeof row]]))),
      }),
    }),
    // One UPDATE ... FROM the list: each listed project that exists takes its index, the others are left out.
    update: () => ({
      set: () => ({
        from: (ids: number[]) => ({
          where: () => ({
            returning: async () => {
              state.calls.push("update")
              return ids.flatMap((id, index) => {
                const row = state.rows.find((row) => row.id === id)
                if (!row) return []
                row.order = index
                return [{ id }]
              })
            },
          }),
        }),
      }),
    }),
  }
  return {
    DB: { transaction: (run: (tx: unknown) => unknown) => run(tx) },
    SCHEMA: { WEB: { projects: state.projects, projectResources: {} } },
  }
})
vi.mock("@/trpc", () => {
  const procedure = {
    meta: () => procedure,
    input: () => procedure,
    output: () => procedure,
    mutation: (handler: unknown) => ({ handler }),
    query: (handler: unknown) => ({ handler }),
  }
  return { createTRPCRouter: <T>(router: T) => router, policy: () => procedure }
})
const { default: router } = await import("@/routers/web/projects")
const reorder = router.reorderProjects as unknown as {
  handler: (args: {
    input: { projectIds: number[] }
    ctx: { audit: ReturnType<typeof auditRecorder>["recorder"] }
  }) => Promise<unknown>
}
beforeEach(() => {
  state.calls = []
  state.rows = [
    { id: 1, title: "One", order: 5 },
    { id: 2, title: "Two", order: 5 },
  ]
})
it("records order values even when tied projects retain their snapshot positions", async () => {
  const audit = auditRecorder()
  await expect(reorder.handler({ input: { projectIds: [1, 99] }, ctx: { audit: audit.recorder } })).resolves.toEqual({
    error: null,
  })
  expect(audit.skipped()).toBe(false)
  expect(audit.note).toMatchObject({
    target: { type: "web.projects", id: "order" },
    before: [
      { id: 1, title: "One", order: 5 },
      { id: 2, title: "Two", order: 5 },
    ],
    after: [
      { id: 1, title: "One", order: 0 },
      { id: 2, title: "Two", order: 5 },
    ],
  })
})
it("skips the audit when all requested projects are missing", async () => {
  const audit = auditRecorder()
  await reorder.handler({ input: { projectIds: [98, 99] }, ctx: { audit: audit.recorder } })
  expect(audit.skipped()).toBe(true)
})
it("retains the audit when a matching row already has the requested order", async () => {
  state.rows[0].order = 0
  const audit = auditRecorder()
  await reorder.handler({ input: { projectIds: [1] }, ctx: { audit: audit.recorder } })
  expect(audit.skipped()).toBe(false)
  expect(audit.note.before).toEqual(audit.note.after)
})
it("locks the projects before reading the order it replaces, then saves it in one update", async () => {
  const audit = auditRecorder()
  await reorder.handler({ input: { projectIds: [2, 1] }, ctx: { audit: audit.recorder } })
  expect(state.calls).toEqual(["lock", "select", "update", "select"])
})
