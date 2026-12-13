import { describe, expect, it, vi } from "vitest"

const state = vi.hoisted(() => {
  const messages = { messageId: Symbol("tg_messages.message_id"), timestamp: Symbol("tg_messages.timestamp") }
  const returning = vi.fn(async (_projection?: unknown) => [{ messageId: 1 }])
  const where = vi.fn(() => ({ returning }))
  const deleteFrom = vi.fn(() => ({ where }))

  return { deleteFrom, messages, returning, where }
})

vi.mock("croner", () => ({ Cron: vi.fn() }))
vi.mock("@/db", () => ({ DB: { delete: state.deleteFrom }, SCHEMA: { TG: { messages: state.messages } } }))
// cleanMessages runs only in production.
vi.mock("@/env", () => ({ env: { NODE_ENV: "production" } }))
vi.mock("@/logger", () => ({ logger: { error: vi.fn(), info: vi.fn() } }))
vi.mock("@/utils/audit-log", () => ({ endedMeasures: vi.fn() }))

vi.mock("drizzle-orm", () => ({ lt: (column: unknown, value: unknown) => ({ lt: [column, value] }) }))

const { cleanMessages } = await import("@/cron")
const { MESSAGES_RETENTION_DAYS } = await import("@/constants")

describe("cleanMessages", () => {
  it("deletes the messages past their retention, returning only their key", async () => {
    // Mid-June: no daylight saving change inside the retention window.
    const now = new Date("2026-06-15T04:23:00Z")
    await cleanMessages(now)

    const cutoff = new Date(now.getTime() - MESSAGES_RETENTION_DAYS * 24 * 60 * 60 * 1000)
    expect(state.deleteFrom).toHaveBeenCalledWith(state.messages)
    expect(state.where).toHaveBeenCalledWith({ lt: [state.messages.timestamp, cutoff] })
    expect(state.returning).toHaveBeenCalledWith({ messageId: state.messages.messageId })
  })
})
