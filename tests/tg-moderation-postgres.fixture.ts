import assert from "node:assert/strict"
import { SQL } from "bun"
import type { ItemSnapshot } from "@/moderation/contract"
import type { Context } from "@/trpc"
import type { PressAnswer } from "@/websocket/registry"
import type { PressModerationButton } from "@/websocket/telegram"
import { migratedDb } from "./fixtures/migrated-db"

// A disposable database on the integration server, with the fixed test credentials used in CI.
const config = { hostname: "127.0.0.1", port: Number(process.env.SEED_TEST_DB_PORT), username: "seed_test" }
const password = "seed_test"
const database = `tg_moderation_test_${process.pid}`
const admin = new SQL({ ...config, password, database: "postgres" })
const checked: string[] = []
let closeBackend: (() => Promise<void>) | undefined
let createdDatabase = false

const MINUTE = 60_000
const DAY = 86_400_000
const NOW = Date.now()
const ago = (ms: number) => new Date(NOW - ms)

const GROUP = { id: -1001, title: "Informatica" }
function report(id: string, over: Partial<ItemSnapshot> = {}): ItemSnapshot {
  return {
    id: id.padEnd(16, "0"),
    kind: "report",
    version: 1,
    openedAt: ago(10 * MINUTE),
    expiresAt: new Date(NOW + 30 * DAY),
    target: { id: 501, name: "Spam Mer", username: "spammer" },
    chat: GROUP,
    reporter: { id: 502, name: "Ada Lovelace", username: null },
    cardUrl: "https://t.me/c/2685849173/10/77",
    message: {
      text: "Guadagna 500€ al giorno",
      translation: null,
      media: null,
      sentAt: ago(11 * MINUTE),
      url: "https://t.me/c/1001/5",
    },
    review: null,
    done: [],
    resolution: null,
    ...over,
  }
}
function review(id: string, over: Partial<ItemSnapshot> = {}): ItemSnapshot {
  return report(id, {
    kind: "campaign_review",
    reporter: null,
    review: {
      source: "message",
      suspicion: "high",
      reasons: ["Uses phrases typical of known spam campaigns"],
      topics: ["Promises easy daily earnings"],
      hiddenLinks: [],
      edit: null,
      messageDeleted: true,
      attempts: 1,
      firstAttemptAt: null,
      mutedUntil: new Date(NOW + DAY),
      joinedAt: null,
    },
    ...over,
  })
}

try {
  await admin.unsafe(`CREATE DATABASE ${database}`)
  createdDatabase = true
  Object.assign(process.env, {
    NODE_ENV: "test",
    DB_HOST: config.hostname,
    DB_PORT: String(config.port),
    DB_USER: config.username,
    DB_PASS: password,
    DB_NAME: database,
    ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    LOG_LEVEL: "silent",
  })
  const { DB, SCHEMA } = await migratedDb()
  closeBackend = () => DB.$client.close()
  const { eq, inArray } = await import("drizzle-orm")
  const { SCOPE } = await import("@/idp/policies")
  const { registerTelegram } = await import("@/websocket/registry")
  const { encryptUser } = await import("@/utils/users")
  const { cleanModerationItems } = await import("@/retention")
  const { tgRouter } = await import("@/routers/tg")
  const ITEMS = SCHEMA.TG.moderationItems

  const caller = (permissions: string[], telegramId: string | null = "900") =>
    tgRouter.createCaller({
      auth: {
        kind: "token",
        actor: { kind: "user", sub: "usr_mod", client: "admin", telegramId },
        scopes: new Set([SCOPE.admin]),
      },
      access: {
        has: (_, permission) => ["admin:access", ...permissions].includes(permission),
        current: () => null,
        subjectBySub: () => undefined,
        subjectByTelegramId: () => undefined,
        status: () => ({ lastSyncAt: 1, fresh: true, generation: 1, subjects: 1 }),
      },
    } satisfies Context)
  const bot = tgRouter.createCaller({
    auth: { kind: "token", actor: { kind: "service", client: "telegram" }, scopes: new Set([SCOPE.tgAudit]) },
  } satisfies Context)
  const moderator = caller(["tg:moderate", "tg:messages:delete"])
  const owner = caller(["tg:moderate", "tg:messages:delete", "tg:moderate:global", "tg:grants:manage", "tg:audit:read"])
  const open = async () =>
    (await owner.moderation.list({ state: "open" })).items.map((item) => item.id.replace(/0+$/, ""))
  const ended = async () =>
    (await owner.moderation.list({ state: "ended" })).items.map((item) => [
      item.id.replace(/0+$/, ""),
      item.resolution?.outcome ?? null,
    ])

  await DB.insert(SCHEMA.TG.groups).values({ telegramId: GROUP.id, title: GROUP.title, link: "https://t.me/+a" })
  for (const user of [
    { id: 501, firstName: "Spam", lastName: "Mer", username: "spammer", isBot: false },
    { id: 502, firstName: "Ada", lastName: "Lovelace", isBot: false },
    { id: 900, firstName: "Grace", lastName: "Hopper", username: "grace", isBot: false },
  ])
    await DB.insert(SCHEMA.TG.users).values(await encryptUser(user))

  // Stored encrypted, read back whole, with the actions each viewer may take.
  assert.deepEqual(await bot.moderation.sync(report("report-a")), { stored: true })
  const [row] = await DB.select().from(ITEMS)
  assert.match(row?.content ?? "", /^v2\.k1\./)
  assert.ok(!JSON.stringify(row).includes("Guadagna") && !JSON.stringify(row).includes("Spam Mer"))
  const [seen] = (await moderator.moderation.list({ state: "open" })).items
  assert.deepEqual(seen?.message, report("report-a").message)
  assert.deepEqual(seen?.target, { id: 501, name: "Spam Mer", username: "spammer" })
  assert.deepEqual(seen?.actions, ["ignore", "delete", "kick", "ban"])
  assert.deepEqual((await owner.moderation.list({ state: "open" })).items[0]?.actions, [
    "ignore",
    "delete",
    "kick",
    "ban",
    "ban_all",
  ])
  checked.push("an item is encrypted at rest and lists the actions its viewer's permissions allow")

  // The translation is part of the message: encrypted with it, and missing from the bots and rows that never had one.
  const translation = { text: "Earn 500 euros a day", from: "es" }
  const spanish = report("report-es", { target: { id: 604, name: "Lucía", username: null } })
  const message = { text: "Gana 500€ al día", media: null, sentAt: ago(11 * MINUTE), url: null }
  await bot.moderation.sync({ ...spanish, message: { ...message, translation } })
  const stored = () => DB.select().from(ITEMS).where(eq(ITEMS.id, spanish.id))
  assert.ok(!JSON.stringify(await stored()).includes("Earn"))
  const shown = async () =>
    (await moderator.moderation.list({ state: "open" })).items.find((item) => item.id === spanish.id)?.message
  assert.deepEqual(await shown(), { ...message, translation })
  await bot.moderation.sync({ ...spanish, version: 2, message })
  assert.deepEqual(await shown(), { ...message, translation: null })
  await DB.delete(ITEMS).where(eq(ITEMS.id, spanish.id))
  assert.deepEqual(await bot.moderation.translate({ text: message.text }), { translation: null })
  await assert.rejects(owner.moderation.translate({ text: message.text }), { code: "FORBIDDEN" })
  checked.push("a translation is stored encrypted with its message, and only the bot asks for one")

  const outsider = caller(["tg:users:read"])
  await assert.rejects(outsider.moderation.list({ state: "open" }), { code: "FORBIDDEN" })
  await assert.rejects(outsider.moderation.openCounts(), { code: "FORBIDDEN" })
  await assert.rejects(outsider.moderation.act({ id: seen?.id ?? "", action: "ignore" }), { code: "FORBIDDEN" })
  await assert.rejects(moderator.moderation.sync(report("report-x")), { code: "FORBIDDEN" })
  checked.push("only holders of a moderation permission read the items, and only the bot writes them")

  // The outbox repeats and reorders.
  const banned = report("report-a", {
    version: 3,
    resolution: { outcome: "banned", at: ago(MINUTE), via: "telegram", by: { id: 900, name: "Grace Hopper" } },
  })
  assert.deepEqual(await bot.moderation.sync(banned), { stored: true })
  assert.deepEqual(await bot.moderation.sync(report("report-a", { version: 2 })), { stored: false })
  assert.deepEqual(await bot.moderation.sync(banned), { stored: false })
  assert.deepEqual(await open(), [])
  assert.deepEqual(await ended(), [["report-a", "banned"]])
  assert.deepEqual((await moderator.moderation.list({ state: "ended" })).items[0]?.resolution, {
    outcome: "banned",
    at: ago(MINUTE),
    via: "telegram",
    by: { id: 900, name: "Grace Hopper" },
  })
  checked.push("an older or repeated state never replaces a newer one")

  // One review per person and group, the newest, also when they arrive out of order.
  await bot.moderation.sync(review("review-2", { openedAt: ago(5 * MINUTE) }))
  await bot.moderation.sync(review("review-1", { openedAt: ago(20 * MINUTE) }))
  await bot.moderation.sync(
    review("review-other", { openedAt: ago(4 * MINUTE), chat: { id: -1002, title: "Analisi" } })
  )
  assert.deepEqual(await open(), ["review-other", "review-2"])
  await bot.moderation.sync(review("review-3", { openedAt: ago(2 * MINUTE) }))
  assert.deepEqual(await open(), ["review-3", "review-other"])
  assert.deepEqual(await owner.moderation.openCounts(), { report: 0, campaign_review: 2, granted_message: 0 })
  assert.deepEqual((await moderator.moderation.list({ state: "open" })).items[0]?.actions, [])
  checked.push("a newer campaign review supersedes the earlier ones of the same person in the same group")

  // Arriving together, and one that had already expired when the next opened.
  const pair = { id: 601, name: "Pair", username: null }
  for (let round = 0; round < 10; round++)
    await Promise.all([
      bot.moderation.sync(review(`pair-old-${round}`, { target: pair, openedAt: ago((40 - round) * MINUTE) })),
      bot.moderation.sync(review(`pair-new-${round}`, { target: pair, openedAt: ago((20 - round) * MINUTE) })),
    ])
  assert.deepEqual(
    (await open()).filter((name) => name.startsWith("pair")),
    ["pair-new-9"]
  )
  const late = { target: { id: 602, name: "Late", username: null } }
  await bot.moderation.sync(review("late-1", { ...late, openedAt: ago(9 * DAY), expiresAt: ago(6 * DAY) }))
  await bot.moderation.sync(review("late-2", { ...late, openedAt: ago(MINUTE) }))
  assert.deepEqual(
    (await ended()).find(([name]) => name === "late-1"),
    ["late-1", null]
  )
  checked.push("reviews that arrive together leave one open, and an expired one stays expired")

  // A ban from all groups leaves nothing to decide about that person, in any group and any order of arrival.
  const spammer = { target: { id: 603, name: "Everywhere", username: null } }
  const elsewhere = { chat: { id: -1002, title: "Analisi" } }
  await bot.moderation.sync(review("all-review", { ...spammer, ...elsewhere, openedAt: ago(9 * MINUTE) }))
  await bot.moderation.sync(report("all-ban", { ...spammer, openedAt: ago(8 * MINUTE) }))
  await bot.moderation.sync(
    report("all-ban", {
      ...spammer,
      version: 2,
      openedAt: ago(8 * MINUTE),
      resolution: { outcome: "ban_all", at: ago(5 * MINUTE), via: "telegram", by: { id: 900, name: "Grace Hopper" } },
    })
  )
  await bot.moderation.sync(report("all-late", { ...spammer, ...elsewhere, openedAt: ago(7 * MINUTE) }))
  await bot.moderation.sync(report("all-after", { ...spammer, openedAt: ago(MINUTE) }))
  assert.deepEqual(
    (await open()).filter((name) => name.startsWith("all-")),
    ["all-after"]
  )
  const settled = (await owner.moderation.list({ state: "ended" })).items.filter(
    (item) => item.target.id === 603 && item.resolution?.outcome === "handled"
  )
  assert.deepEqual(
    settled.map((item) => item.resolution?.by?.id),
    [900, 900]
  )
  checked.push("a ban from all groups settles the person's other open reports and reviews")

  const granter = caller(["tg:grants:manage"])
  assert.deepEqual(
    (await granter.moderation.list({ state: "open", kind: "report" })).items.map((item) => item.actions),
    [[]]
  )
  checked.push("ignoring a report takes a permission to act on reports")
  await DB.delete(ITEMS).where(inArray(ITEMS.targetId, [601, 602, 603]))

  // Pressing a button reaches the bot as the signed-in moderator, and its answer is stored at once.
  const pressed: PressModerationButton[] = []
  let answer: (data: PressModerationButton) => PressAnswer = () => ({ status: "gone", message: null, item: null })
  const unregister = registerTelegram({
    pressModerationButton: async (data: PressModerationButton) => {
      pressed.push(data)
      return answer(data)
    },
  } as Parameters<typeof registerTelegram>[0])
  await bot.moderation.sync(report("report-b"))
  const id = report("report-b").id
  answer = () => ({
    status: "done",
    message: null,
    item: report("report-b", {
      version: 2,
      resolution: { outcome: "kicked", at: new Date(), via: "dashboard", by: { id: 900, name: "Grace Hopper" } },
    }),
  })
  const kicked = await moderator.moderation.act({ id, action: "kick" })
  assert.equal(kicked.error, null)
  assert.equal(kicked.item.resolution?.outcome, "kicked")
  assert.deepEqual(kicked.item.actions, [])
  assert.deepEqual(pressed, [
    { itemId: id, action: "kick", actor: { sub: "usr_mod", telegramId: "900", displayName: "Grace Hopper" } },
  ])
  const again = await moderator.moderation.act({ id, action: "ban" })
  assert.equal(again.error, "ended")
  assert.equal(pressed.length, 1)
  const events = await DB.select().from(SCHEMA.COMMON.auditEvents)
  assert.equal(events.at(-1)?.action, "moderation.act")
  assert.deepEqual(events.at(-1)?.input, { id, action: "kick" })
  assert.deepEqual([events.at(-1)?.targetType, events.at(-1)?.targetId], ["tg.user", "501"])
  assert.deepEqual(events.at(-1)?.after, { outcome: "kicked", done: [] })
  checked.push("an action runs in the bot as the moderator's Telegram account, is stored at once and audited")

  await bot.moderation.sync(report("report-c"))
  const c = report("report-c").id
  await assert.rejects(moderator.moderation.act({ id: c, action: "ban_all" }), { code: "FORBIDDEN" })
  await assert.rejects(moderator.moderation.act({ id: c, action: "confirm" }), { code: "BAD_REQUEST" })
  await assert.rejects(moderator.moderation.act({ id: "missing-item", action: "ban" }), { code: "NOT_FOUND" })
  await assert.rejects(caller(["tg:moderate"], null).moderation.act({ id: c, action: "ban" }), {
    code: "PRECONDITION_FAILED",
  })
  assert.equal(pressed.length, 1)
  checked.push("an action without its permission, or from an account without Telegram, never reaches the bot")

  answer = () => ({ status: "refused", message: "This user is an administrator", item: null })
  assert.deepEqual(
    await moderator.moderation.act({ id: c, action: "ban" }).then(({ error, message }) => [error, message]),
    ["refused", "This user is an administrator"]
  )
  assert.equal((await DB.select().from(SCHEMA.COMMON.auditEvents)).at(-1)?.outcome, "failure")
  answer = () => ({ status: "timeout", message: null, item: null })
  assert.equal((await moderator.moderation.act({ id: c, action: "ban" })).error, "timeout")
  assert.deepEqual((await open()).includes("report-c"), true)
  answer = () => ({ status: "gone", message: null, item: null })
  assert.equal((await moderator.moderation.act({ id: c, action: "ban" })).error, "gone")
  assert.deepEqual((await open()).includes("report-c"), false)
  unregister()
  await bot.moderation.sync(report("report-d"))
  assert.equal((await moderator.moderation.act({ id: report("report-d").id, action: "ban" })).error, "offline")
  checked.push("a refusal, a timeout and a missing bot leave the item open; one the bot lost expires")

  const { switches } = await import("@/switches")
  const turn = (on: boolean) =>
    switches.set({ name: "tg-dashboard-actions", on, expected: !on, reason: "Synthetic incident" }, "usr_master")
  await turn(false)
  const off = await moderator.moderation.act({ id: report("report-d").id, action: "ban" })
  assert.deepEqual(
    [off.error, off.message, off.item.resolution],
    ["refused", "Actions from the dashboard are off for now: act in Telegram", null]
  )
  await turn(true)
  assert.equal((await moderator.moderation.act({ id: report("report-d").id, action: "ban" })).error, "offline")
  checked.push("the switch that turns dashboard actions off refuses them and leaves the item open")

  // Paging, over items that ended in different ways.
  const all = (await owner.moderation.list({ state: "ended" })).items.map((item) => item.id)
  const paged: string[] = []
  let cursor: { at: Date; id: string } | null | undefined
  do {
    const page = await owner.moderation.list({ state: "ended", limit: 2, cursor: cursor ?? undefined })
    paged.push(...page.items.map((item) => item.id))
    cursor = page.nextCursor
  } while (cursor)
  assert.deepEqual(paged, all)
  assert.equal(new Set(paged).size, 5)
  assert.deepEqual(
    (await owner.moderation.list({ state: "ended", kind: "report" })).items.every((item) => item.kind === "report"),
    true
  )

  await bot.auditLog
    .record({
      idempotencyKey: "k1",
      type: "ban",
      targetId: 501,
      groupId: GROUP.id,
      until: null,
      basis: "idp_permission",
      actorTelegramId: 900,
    })
    .then(() =>
      bot.auditLog.record({
        idempotencyKey: "k2",
        type: "ban_all",
        targetId: 501,
        groupId: null,
        until: null,
        reason: "Campaign spam",
        basis: "automatic",
        actorTelegramId: null,
      })
    )
  const log = await owner.auditLog.list({})
  assert.deepEqual(
    log.records.map((record) => [record.type, record.target.name, record.group?.title ?? null, record.actor?.name]),
    [
      ["ban_all", "Spam Mer (@spammer)", null, undefined],
      ["ban", "Spam Mer (@spammer)", "Informatica", "Grace Hopper (@grace)"],
    ]
  )
  assert.deepEqual(
    (await owner.auditLog.list({ by: "people" })).records.map((record) => record.type),
    ["ban"]
  )
  const first = await owner.auditLog.list({ limit: 1 })
  assert.equal((await owner.auditLog.list({ limit: 1, cursor: first.nextCursor ?? undefined })).nextCursor, null)
  await assert.rejects(moderator.auditLog.list({}), { code: "FORBIDDEN" })
  checked.push("ended items and the moderation log page without gaps or repeats")

  // Retention: what an ended card says goes after a week, the row after 24 months; an open one keeps everything.
  const at = (id: string, days: number) => ({
    ...report(id),
    openedAt: ago((days + 1) * DAY),
    resolution: { outcome: "ignored" as const, at: ago(days * DAY), via: "telegram" as const, by: null },
  })
  await DB.delete(ITEMS)
  await bot.moderation.sync(at("ended-6d", 6))
  await bot.moderation.sync(at("ended-8d", 8))
  await bot.moderation.sync(at("ended-3y", 3 * 365))
  await bot.moderation.sync(report("expired-8d", { openedAt: ago(38 * DAY), expiresAt: ago(8 * DAY) }))
  await bot.moderation.sync(report("open-20d", { openedAt: ago(20 * DAY) }))
  const run = await cleanModerationItems({ client: DB.$client, signal: new AbortController().signal, batchSize: 1 })
  assert.deepEqual([run.deleted?.deleted, run.cleared?.deleted], [1, 2])
  const kept = await owner.moderation.list({ state: "ended" })
  assert.deepEqual(
    kept.items.map((item) => [item.id.replace(/0+$/, ""), item.contentCleared, item.target.name, item.chat.title]),
    [
      ["ended-6d", false, "Spam Mer", "Informatica"],
      // Newest first by when they ended; the names come from the users and groups the backend knows.
      ...(kept.items[1]?.id.startsWith("ended")
        ? [
            ["ended-8d", true, "Spam Mer", "Informatica"],
            ["expired-8d", true, "Spam Mer", "Informatica"],
          ]
        : [
            ["expired-8d", true, "Spam Mer", "Informatica"],
            ["ended-8d", true, "Spam Mer", "Informatica"],
          ]),
    ]
  )
  const [stillOpen] = (await owner.moderation.list({ state: "open" })).items
  assert.equal(stillOpen?.message?.text, "Guadagna 500€ al giorno")
  const [cleared] = await DB.select()
    .from(ITEMS)
    .where(eq(ITEMS.id, report("ended-8d").id))
  assert.equal(cleared?.content, null)
  checked.push("an ended item loses its content after a week and goes after 24 months; an open one keeps it")

  console.log(JSON.stringify({ checked }))
} finally {
  await closeBackend?.()
  if (createdDatabase) await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`)
  await admin.close()
}
