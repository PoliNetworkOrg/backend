import { PgDialect } from "drizzle-orm/pg-core"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { CancellableClient } from "@/runtime/sql"

const state = vi.hoisted(() => ({
  env: { NODE_ENV: "production" },
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  isOnNow: vi.fn<(name: string) => Promise<boolean>>(),
}))
vi.mock("@/env", () => ({ env: state.env }))
vi.mock("@/logger", () => ({ logger: state.logger }))
vi.mock("@/switches", () => ({ switches: { isOnNow: state.isOnNow } }))

const { auditLog } = await import("@/db/schema/tg/audit-log")
const { messages } = await import("@/db/schema/tg/messages")
const { batchDelete, cleanAuditEvents, cleanMessages, cleanRegulationsCompiles, cleanTelegramUsers, deleteInBatches } =
  await import("@/retention")
const { lt, sql: drizzleSql } = await import("drizzle-orm")

/** A Bun SQL stand-in: each batch answers the next count; queries can hang until cancelled. */
function fakeClient(counts: number[], options: { hang?: boolean } = {}) {
  const statements: { sql: string; params: unknown[] }[] = []
  const cancelled: string[] = []
  const client: CancellableClient = {
    begin: async (work) =>
      work({
        unsafe: (sql, params = []) => {
          statements.push({ sql, params })
          let reject: (error: Error) => void = () => {}
          const promise = sql.startsWith("set local")
            ? Promise.resolve([])
            : options.hang
              ? new Promise<unknown>((_, r) => {
                  reject = r
                })
              : Promise.resolve([{ deleted: counts.shift() ?? 0 }])
          return Object.assign(promise, {
            cancel: () => {
              cancelled.push(sql)
              reject(new Error("canceling statement due to user request"))
            },
          })
        },
      }),
  }
  return { client, statements, cancelled }
}

const target = {
  table: messages,
  key: [messages.chatId, messages.messageId],
  where: lt(messages.timestamp, new Date(0)),
}
const deadlines = { statementTimeoutMs: 30_000, lockTimeoutMs: 5_000 }

beforeEach(() => {
  vi.clearAllMocks()
  state.isOnNow.mockReset()
  state.env.NODE_ENV = "production"
})

describe("batchDelete", () => {
  it("locks, deletes and counts one bounded batch on the server", () => {
    expect(new PgDialect().sqlToQuery(batchDelete(target, 5000))).toMatchObject({
      sql: 'with "batch" as (select "tg_messages"."chat_id", "tg_messages"."message_id" from "tg_messages" where "tg_messages"."timestamp" < $1 limit $2 for update skip locked), "deleted" as (delete from "tg_messages" using "batch" where "tg_messages"."chat_id" = "batch"."chat_id" and "tg_messages"."message_id" = "batch"."message_id" returning 1) select count(*)::int as "deleted" from "deleted"',
      params: ["1970-01-01T00:00:00.000Z", 5000],
    })
  })

  it("clears columns instead of deleting when the target says which", () => {
    const { sql } = new PgDialect().sqlToQuery(batchDelete({ ...target, set: drizzleSql`"message" = null` }, 10))
    expect(sql).toContain('"deleted" as (update "tg_messages" set "message" = null from "batch" where')
    expect(sql).not.toContain("delete from")
  })

  it("takes the oldest rows first when the target has an order", () => {
    const { sql } = new PgDialect().sqlToQuery(
      batchDelete({ table: auditLog, key: [auditLog.id], where: undefined, orderBy: auditLog.id }, 10)
    )
    expect(sql).toContain('where true order by "tg_audit_log"."id" limit $1 for update skip locked')
  })
})

describe("deleteInBatches", () => {
  it("repeats full batches and stops at the first short one, with transaction-local deadlines", async () => {
    const { client, statements } = fakeClient([5, 5, 2])
    const run = await deleteInBatches(client, target, {
      ...deadlines,
      batchSize: 5,
      maxBatches: 10,
      signal: new AbortController().signal,
    })
    expect(run).toEqual({ deleted: 12, batches: 3, complete: true })
    expect(statements.slice(0, 2).map((s) => s.sql)).toEqual([
      "set local statement_timeout = 30000",
      "set local lock_timeout = 5000",
    ])
    expect(statements.filter((s) => s.sql.startsWith("with"))).toHaveLength(3)
  })

  it("stops after maxBatches and leaves the rest for the next run", async () => {
    const { client } = fakeClient([5, 5, 5, 5])
    const run = await deleteInBatches(client, target, {
      ...deadlines,
      batchSize: 5,
      maxBatches: 2,
      signal: new AbortController().signal,
    })
    expect(run).toEqual({ deleted: 10, batches: 2, complete: false })
  })

  it("cancels the batch in progress on the server when the signal aborts", async () => {
    const { client, cancelled } = fakeClient([], { hang: true })
    const shutdown = new AbortController()
    const run = deleteInBatches(client, target, { ...deadlines, batchSize: 5, maxBatches: 2, signal: shutdown.signal })
    await vi.waitFor(() => expect(shutdown.signal.aborted).toBe(false))
    await new Promise((resolve) => setTimeout(resolve, 5))
    shutdown.abort()
    await expect(run).rejects.toThrow("canceling statement")
    expect(cancelled).toHaveLength(1)
  })

  it("starts no batch once aborted", async () => {
    const { client, statements } = fakeClient([5])
    const shutdown = new AbortController()
    shutdown.abort()
    const run = await deleteInBatches(client, target, {
      ...deadlines,
      batchSize: 5,
      maxBatches: 2,
      signal: shutdown.signal,
    })
    expect(run).toEqual({ deleted: 0, batches: 0, complete: false })
    expect(statements).toEqual([])
  })
})

describe("a cleanup behind a switch", () => {
  const run = (client: CancellableClient) =>
    cleanTelegramUsers({ client, signal: new AbortController().signal, batchSize: 5 })

  it("deletes nothing while the switch is off", async () => {
    state.isOnNow.mockResolvedValue(false)
    const { client, statements } = fakeClient([5])
    expect(await run(client)).toBeNull()
    expect(statements).toEqual([])
    expect(state.isOnNow).toHaveBeenCalledWith("tg-users-cleanup")
  })

  it("stops before the next batch once the switch is off, and says so", async () => {
    // At the start, then before each batch.
    for (const on of [true, true, true, false]) state.isOnNow.mockResolvedValueOnce(on)
    const { client, statements } = fakeClient([5, 5, 5])
    expect(await run(client)).toEqual({ deleted: 10, batches: 2, complete: false, stopped: true })
    expect(statements.filter((s) => s.sql.startsWith("with"))).toHaveLength(2)
    expect(state.logger.info).toHaveBeenLastCalledWith(
      { batches: 2, complete: false },
      "[CRON] END(cleanTelegramUsers) deleted 10 Telegram user(s): stopped by its switch, which is off or can't be read."
    )
  })
})

describe("the regulations cleanup", () => {
  it("ends when its switch stops the references, even if the switch is on again by the compiles", async () => {
    for (const on of [true, false, true]) state.isOnNow.mockResolvedValueOnce(on)
    const { client, statements } = fakeClient([5])
    expect(await cleanRegulationsCompiles({ client, signal: new AbortController().signal })).toEqual({
      refs: { deleted: 0, batches: 0, complete: false, stopped: true },
      compiles: null,
    })
    expect(statements).toEqual([])
  })
})

describe("clean jobs", () => {
  it("cleans messages in production only, logging the count", async () => {
    state.env.NODE_ENV = "development"
    const idle = fakeClient([3])
    expect(await cleanMessages({ client: idle.client, signal: new AbortController().signal })).toBeNull()
    expect(idle.statements).toEqual([])

    state.env.NODE_ENV = "production"
    const { client, statements } = fakeClient([3])
    const now = new Date("2026-06-15T04:23:00Z")
    expect(await cleanMessages({ client, signal: new AbortController().signal, now })).toEqual({
      deleted: 3,
      batches: 1,
      complete: true,
    })
    // Mid-June: no daylight saving change inside the seven days.
    expect(statements.at(-1)?.params).toEqual(["2026-06-08T04:23:00.000Z", 5000])
    expect(state.logger.info).toHaveBeenCalledWith(
      { batches: 1, complete: true },
      "[CRON] END(cleanMessages) deleted 3 message(s)."
    )
  })

  it("deletes audit events older than 24 months, oldest first, and logs a failure without throwing", async () => {
    const { client, statements } = fakeClient([0])
    await cleanAuditEvents({ client, signal: new AbortController().signal, now: new Date("2026-11-08T04:23:00Z") })
    expect(statements.at(-1)?.sql).toContain(
      'where "common_audit_events"."created_at" < $1 order by "common_audit_events"."created_at" limit $2'
    )
    expect(statements.at(-1)?.params).toEqual(["2024-11-08T04:23:00.000Z", 5000])

    const broken: CancellableClient = { begin: async () => Promise.reject(new Error("connection lost")) }
    expect(await cleanAuditEvents({ client: broken, signal: new AbortController().signal })).toBeNull()
    expect(state.logger.error).toHaveBeenCalledWith(expect.any(Error), "[CRON] cleanAuditEvents")
  })
})
