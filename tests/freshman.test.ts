import type { Actor } from "@polinetwork/auth-kit"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { freshmanSlots } from "@/routers/web/freshman/constants"
import {
  moveFreshmanCardInput,
  selectFreshmanFaqInput,
  updateFreshmanCardInput,
  updateFreshmanTelegramCardInput,
} from "@/routers/web/freshman/validation"
import type { Context } from "@/trpc"

vi.hoisted(() => {
  Object.assign(process.env, {
    NODE_ENV: "test",
    ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    DB_HOST: "localhost",
    DB_USER: "postgres",
    DB_PASS: "postgres",
  })
})

const events = vi.hoisted(() => ({ write: vi.fn() }))
vi.mock("@/audit/store", () => ({ writeAuditEvent: events.write }))

const db = vi.hoisted(() => ({ transaction: vi.fn(), set: vi.fn(), update: vi.fn() }))
vi.mock("@/db", async () => ({
  DB: { transaction: db.transaction, update: db.update },
  SCHEMA: {
    COMMON: (await import("@/db/schema/common")).schema,
    TG: (await import("@/db/schema/tg")).schema,
    WA: (await import("@/db/schema/wa")).schema,
    WEB: (await import("@/db/schema/web")).schema,
  },
  VIEWS: { GROUPS: (await import("@/db/schema/views")).views },
}))

import freshman from "@/routers/web/freshman"

const fields = { title: "Title", description: "Description", icon: "book" as const, href: "/materials" }
const editor: Actor = { kind: "user", sub: "editor", client: "admin", telegramId: null }
const service: Actor = { kind: "service", client: "website" }

function context(actor: Actor, permissions: string[], scopes = ["backend:admin"], fresh = true): Context {
  return {
    auth: { kind: "token", actor, scopes: new Set(scopes) },
    access: {
      has: (_, permission) => fresh && permissions.includes(permission),
      current: () => null,
      subjectBySub: () => undefined,
      subjectByTelegramId: () => undefined,
      status: () => ({ lastSyncAt: 1, fresh, generation: 1, subjects: 1 }),
    },
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  const chain = { where: () => ({ returning: async () => [{ id: "featured-1" }] }) }
  db.set.mockReturnValue(chain)
  db.update.mockReturnValue({ set: db.set })
  db.transaction.mockImplementation(async (run) =>
    run({
      select: () => ({ from: () => ({ where: () => ({ for: async () => [{ id: "featured-1", title: "Before" }] }) }) }),
      update: db.update,
    })
  )
})

describe("Freshman validation", () => {
  it("accepts only fixed slots, safe destinations, bounded content and known icons", () => {
    expect(freshmanSlots).toHaveLength(18)
    expect(updateFreshmanCardInput.parse({ id: "featured-1", ...fields }).href).toBe("/materials")
    for (const href of [
      "javascript:alert(1)",
      "data:text/html,test",
      "//evil.example",
      "/\\evil.example",
      "https://user:secret@example.org",
    ]) {
      expect(updateFreshmanCardInput.safeParse({ id: "featured-1", ...fields, href }).success).toBe(false)
    }
    for (const invalid of [
      { id: "new-slot" },
      { title: " " },
      { title: "x".repeat(121) },
      { description: "x".repeat(1001) },
      { titleEn: "x".repeat(121) },
      { descriptionEn: "x".repeat(1001) },
      { icon: "arbitrary" },
      { group: "tools" },
    ]) {
      expect(updateFreshmanCardInput.safeParse({ id: "featured-1", ...fields, ...invalid }).success).toBe(false)
    }
    expect(updateFreshmanCardInput.safeParse({ id: "telegram-1", ...fields, href: "https://t.me/x" }).success).toBe(
      false
    )
    expect(updateFreshmanCardInput.safeParse({ id: "guides-2", ...fields, href: "" }).success).toBe(true)
    expect(
      updateFreshmanCardInput.parse({ id: "guides-2", ...fields, titleEn: " Map ", descriptionEn: "" })
    ).toMatchObject({ titleEn: "Map", descriptionEn: "" })
  })

  it("links a Telegram slot to a group by id, with an optional display name", () => {
    const telegram = { id: "telegram-1", title: "", icon: "bell" as const, telegramGroupId: -1001 }
    expect(updateFreshmanTelegramCardInput.parse({ ...telegram, title: "  Generale " }).title).toBe("Generale")
    expect(updateFreshmanTelegramCardInput.safeParse(telegram).success).toBe(true)
    for (const invalid of [
      { id: "featured-1" },
      { id: "telegram-9" },
      { title: "x".repeat(121) },
      { telegramGroupId: 1.5 },
      { href: "https://t.me/x" },
    ])
      expect(updateFreshmanTelegramCardInput.safeParse({ ...telegram, ...invalid }).success).toBe(false)
  })

  it("requires an adjacent move and one of the five FAQ positions", () => {
    for (const direction of [0, 2, -2, 0.5])
      expect(moveFreshmanCardInput.safeParse({ id: "featured-1", direction }).success).toBe(false)
    for (const position of [-1, 5, 0.5])
      expect(selectFreshmanFaqInput.safeParse({ position, faqId: 1 }).success).toBe(false)
    expect(selectFreshmanFaqInput.safeParse({ position: 0, faqId: 0 }).success).toBe(false)
  })
})

describe("Freshman authorization", () => {
  it("allows website public-read and dashboard reads, excluding database authors from output", async () => {
    const card = (id: string, group: string) => ({ id, group, ...fields, titleEn: "EN", descriptionEn: "" })
    const output = {
      resources: freshmanSlots.filter((slot) => slot.section === "resources").map((slot) => card(slot.id, slot.group)),
      telegram: freshmanSlots
        .filter((slot) => slot.section === "telegram")
        .map((slot) => ({
          ...card(slot.id, slot.group),
          customTitle: "",
          telegramGroup: { telegramId: -1001, title: "Title", link: "https://t.me/+abc", joinUrl: null, hide: false },
        })),
      faqs: Array.from({ length: 5 }, (_, index) => ({
        faqId: index + 1,
        titleIt: "IT",
        titleEn: "EN",
        descriptionIt: "IT",
        descriptionEn: "EN",
      })),
    }
    db.transaction.mockResolvedValue({ ...output, createdBySub: "private" })
    expect(await freshman.createCaller(context(service, [], ["backend:public:read"])).getContent()).toEqual(output)
    expect(await freshman.createCaller(context(editor, ["admin:access"])).getContent()).toEqual(output)
    await expect(freshman.createCaller(context(service, [], ["backend:tg:read"])).getContent()).rejects.toMatchObject({
      code: "FORBIDDEN",
    })
    await expect(freshman.createCaller(context(editor, [])).getContent()).rejects.toMatchObject({ code: "FORBIDDEN" })
  })

  it.each([
    context(editor, ["admin:access"]),
    context(service, [], ["backend:public:read"]),
    context(editor, ["web:content:write"], []),
    context(editor, ["web:content:write"], undefined, false),
  ])("denies all mutations without the exact editor boundary", async (ctx) => {
    const caller = freshman.createCaller(ctx)
    await expect(caller.updateCard({ id: "featured-1", ...fields })).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(
      caller.updateTelegramCard({ id: "telegram-1", title: "", icon: "bell", telegramGroupId: -1001 })
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(caller.moveCard({ id: "featured-1", direction: 1 })).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(caller.selectFaq({ position: 0, faqId: 1 })).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect(db.update).not.toHaveBeenCalled()
    expect(db.transaction).not.toHaveBeenCalled()
  })

  it("takes authorship from the token and clears a legacy modifier", async () => {
    await freshman.createCaller(context(editor, ["web:content:write"])).updateCard({ id: "featured-1", ...fields })
    expect(db.set).toHaveBeenCalledWith({ ...fields, legacyModifiedByTgId: null, modifiedBySub: "editor" })
    expect(events.write).toHaveBeenCalledWith(
      expect.objectContaining({
        targetType: "web.freshmanCard",
        targetId: "featured-1",
        before: { id: "featured-1", title: "Before" },
        after: { id: "featured-1" },
      })
    )
  })

  it("links a Telegram slot to a group with an invite link and drops its legacy link", async () => {
    const reads = [[{ id: "telegram-1", href: "https://t.me/old" }], [{ link: "https://t.me/+abc" }]]
    db.transaction.mockImplementation(async (run) =>
      run({
        select: () => ({ from: () => ({ where: () => ({ for: async () => reads.shift() }) }) }),
        update: db.update,
      })
    )
    const input = { id: "telegram-1", title: "", icon: "bell" as const, telegramGroupId: -1001 }
    await freshman.createCaller(context(editor, ["web:content:write"])).updateTelegramCard(input)
    expect(db.set).toHaveBeenCalledWith({
      title: "",
      icon: "bell",
      telegramGroupId: -1001,
      href: "",
      legacyModifiedByTgId: null,
      modifiedBySub: "editor",
    })
    reads.push([{ id: "telegram-1", href: "" }], [{ link: "https://t.me/+abc" }])
    await freshman
      .createCaller(context(editor, ["web:content:write"]))
      .updateTelegramCard({ ...input, titleEn: " General " })
    expect(db.set).toHaveBeenLastCalledWith(expect.objectContaining({ title: "", titleEn: "General" }))
    expect(events.write).toHaveBeenCalledWith(
      expect.objectContaining({ targetType: "web.freshmanCard", targetId: "telegram-1" })
    )
  })

  it.each([
    [[], "NOT_FOUND"],
    [[{ link: null }], "BAD_REQUEST"],
  ])("refuses a group that is missing or has no invite link", async (group, code) => {
    const reads = [[{ id: "telegram-1" }], group]
    db.transaction.mockImplementation(async (run) =>
      run({
        select: () => ({ from: () => ({ where: () => ({ for: async () => reads.shift() }) }) }),
        update: db.update,
      })
    )
    await expect(
      freshman
        .createCaller(context(editor, ["web:content:write"]))
        .updateTelegramCard({ id: "telegram-1", title: "", icon: "bell", telegramGroupId: -1001 })
    ).rejects.toMatchObject({ code })
    expect(db.update).not.toHaveBeenCalled()
  })

  it("records both rows of a card swap from the transaction results", async () => {
    const before = [
      { id: "featured-1", ...fields },
      { id: "featured-2", ...fields, title: "Second" },
    ]
    const after = [
      { ...before[0], title: "Second" },
      { ...before[1], title: "Title" },
    ]
    const returning = vi.fn().mockResolvedValueOnce([after[0]]).mockResolvedValueOnce([after[1]])
    db.transaction.mockImplementation(async (run) =>
      run({
        select: () => ({ from: () => ({ where: () => ({ orderBy: () => ({ for: async () => before }) }) }) }),
        update: () => ({ set: () => ({ where: () => ({ returning }) }) }),
      })
    )
    await freshman.createCaller(context(editor, ["web:content:write"])).moveCard({ id: "featured-1", direction: 1 })
    expect(returning).toHaveBeenCalledTimes(2)
    expect(events.write).toHaveBeenCalledWith(
      expect.objectContaining({
        targetId: "featured-1",
        before,
        after,
      })
    )
  })

  it("records both FAQ slots when selecting an already featured FAQ", async () => {
    const rows = Array.from({ length: 5 }, (_, position) => ({ position, faqId: position + 1 }))
    const after = [
      { position: 0, faqId: 2 },
      { position: 1, faqId: 1 },
    ]
    let reads = 0
    db.transaction.mockImplementation(async (run) =>
      run({
        execute: async () => {},
        select: () => ({
          from: () =>
            ++reads === 1 ? { orderBy: async () => rows } : { where: () => ({ for: async () => [{ id: 2 }] }) },
        }),
        delete: () => ({ where: async () => {} }),
        insert: () => ({ values: () => ({ returning: async () => after }) }),
      })
    )
    await freshman.createCaller(context(editor, ["web:content:write"])).selectFaq({ position: 0, faqId: 2 })
    expect(events.write).toHaveBeenCalledWith(
      expect.objectContaining({
        targetType: "web.freshmanFaq",
        targetId: "0",
        before: rows.slice(0, 2),
        after,
      })
    )
  })

  it("rejects a client-supplied author", async () => {
    const caller = freshman.createCaller(context(editor, ["web:content:write"]))
    await expect(caller.updateCard({ id: "featured-1", ...fields, modifiedBy: 999 } as never)).rejects.toMatchObject({
      code: "BAD_REQUEST",
    })
    expect(db.update).not.toHaveBeenCalled()
  })

  it("rejects crossing a website section before issuing any database write", async () => {
    const caller = freshman.createCaller(context(editor, ["web:content:write"]))
    await expect(caller.moveCard({ id: "featured-2", direction: 1 })).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await expect(caller.moveCard({ id: "featured-1", direction: -1 })).rejects.toMatchObject({ code: "BAD_REQUEST" })
    expect(db.transaction).not.toHaveBeenCalled()
  })
})
