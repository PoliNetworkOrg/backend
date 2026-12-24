import assert from "node:assert/strict"
import { SQL } from "bun"
import type { ItemSnapshot } from "@/moderation/contract"
import type { Context } from "@/trpc"
import type { LiveTopic } from "@/websocket/dashboard"
import { migratedDb } from "./fixtures/migrated-db"

// A disposable database on the integration server, with the fixed test credentials used in CI.
const config = { hostname: "127.0.0.1", port: Number(process.env.SEED_TEST_DB_PORT), username: "seed_test" }
const password = "seed_test"
const database = `live_updates_test_${process.pid}`
const admin = new SQL({ ...config, password, database: "postgres" })
const checked: string[] = []
let closeBackend: (() => Promise<void>) | undefined
let createdDatabase = false

const DAY = 86_400_000
const ID = "report-000000001"
const report = (version: number, over: Partial<ItemSnapshot> = {}): ItemSnapshot => ({
  id: ID,
  kind: "report",
  version,
  openedAt: new Date(),
  expiresAt: new Date(Date.now() + DAY),
  target: { id: 501, name: "Spam Mer", username: null },
  chat: { id: -1001, title: "Informatica" },
  reporter: null,
  cardUrl: null,
  message: null,
  review: null,
  done: [],
  resolution: null,
  ...over,
})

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
  const { SCOPE } = await import("@/idp/policies")
  const { registerDashboards } = await import("@/websocket/live")
  const { registerTelegram } = await import("@/websocket/registry")
  const { createTRPCRouter } = await import("@/trpc")
  const { tgRouter } = await import("@/routers/tg")
  const { reports } = await import("@/routers/web/reports")
  const { waRouter } = await import("@/routers/wa")
  const router = createTRPCRouter({ tg: tgRouter, wa: waRouter, web: createTRPCRouter({ reports }) })

  const service = (scope: string) =>
    router.createCaller({
      auth: { kind: "token", actor: { kind: "service", client: "service" }, scopes: new Set([scope]) },
    } satisfies Context)
  const ingest = service(SCOPE.tgIngest).tg
  const audit = service(SCOPE.tgAudit).tg
  const sync = service(SCOPE.tgGroupsSync).tg
  const website = service(SCOPE.publicRead).web.reports
  const user = router.createCaller({
    auth: {
      kind: "token",
      actor: { kind: "user", sub: "usr_1", client: "admin", telegramId: "900" },
      scopes: new Set([SCOPE.admin]),
    },
    access: {
      has: () => true,
      current: () => null,
      subjectBySub: () => undefined,
      subjectByTelegramId: () => undefined,
      status: () => ({ lastSyncAt: 1, fresh: true, generation: 1, subjects: 1 }),
    },
  } satisfies Context)

  /** What `write` announced; each announcement also reads the database on a connection of its own, as a dashboard does. */
  let announced: LiveTopic[] = []
  let seen: Promise<number>[] = []
  let count: () => Promise<number> = async () => 0
  registerDashboards((topic) => {
    announced.push(topic)
    seen.push(count())
  })
  const after = async (write: Promise<unknown>) => {
    await write
    const topics = announced
    announced = []
    return topics
  }

  count = async () => (await user.tg.moderation.openCounts()).report
  assert.deepEqual(await after(audit.moderation.sync(report(1))), ["tg.moderation"])
  assert.deepEqual(await Promise.all(seen), [1])
  assert.deepEqual(await after(audit.moderation.sync(report(1))), [])
  registerTelegram({
    pressModerationButton: async () => ({ status: "gone", message: null, item: null }),
    leaveChat: async () => true,
  } as Partial<Parameters<typeof registerTelegram>[0]> as Parameters<typeof registerTelegram>[0])
  seen = []
  assert.deepEqual(await after(user.tg.moderation.act({ id: ID, action: "ban" })), ["tg.moderation"])
  assert.deepEqual(await Promise.all(seen), [0])
  checked.push("a card is announced once stored, already readable, and not when nothing changed")

  const record = {
    idempotencyKey: "k1",
    type: "ban" as const,
    targetId: 501,
    groupId: null,
    until: null,
    basis: "automatic" as const,
    actorTelegramId: null,
  }
  assert.deepEqual(await after(audit.auditLog.record(record)), ["tg.auditLog"])
  assert.deepEqual(await after(audit.auditLog.record(record)), [])
  checked.push("a moderation action is announced, its retry is not")

  const group = { telegramId: -1001, title: "Informatica", link: "https://t.me/+a" }
  seen = []
  count = async () => (await user.tg.groups.count()).count
  assert.deepEqual(await after(sync.groups.create([group])), ["tg.groups"])
  assert.deepEqual(await Promise.all(seen), [1])
  assert.deepEqual(await after(sync.groups.create([group])), [])
  assert.deepEqual(await after(sync.groups.create([{ ...group, title: "Info" }])), ["tg.groups"])
  assert.deepEqual(await after(user.tg.groups.setHide({ telegramId: -1001, hide: true })), ["tg.groups"])
  assert.deepEqual(await after(sync.groups.delete({ telegramId: -1001 })), ["tg.groups"])
  assert.deepEqual(await after(sync.groups.delete({ telegramId: -1001 })), [])
  await sync.groups.create([group])
  announced = []
  assert.deepEqual(await after(user.tg.groups.leaveChat({ chatId: -1001 })), ["tg.groups"])
  checked.push("a group the bot joins, renames or leaves is announced, a sync that changes nothing is not")

  const window = { since: new Date(Date.now() - DAY), until: new Date(Date.now() + DAY) }
  seen = []
  count = async () => (await user.tg.grants.activeCount()).count
  assert.deepEqual(await after(user.tg.grants.create({ userId: 7, ...window })), ["tg.grants"])
  assert.deepEqual(await Promise.all(seen), [1])
  assert.deepEqual(await after(user.tg.grants.create({ userId: 7, ...window })), [])
  assert.deepEqual(await after(user.tg.grants.interrupt({ userId: 7 })), ["tg.grants"])
  assert.deepEqual(await after(user.tg.grants.interrupt({ userId: 7 })), [])
  checked.push("a grant is announced when given and when interrupted")

  const missing = { reportType: "missing" as const, label: "Geometria", details: "not listed" }
  seen = []
  count = async () => (await user.web.reports.pendingCount()).count
  assert.deepEqual(await after(website.create(missing)), ["web.reports"])
  // Each count reads on its own: let the first one finish, or it may already see the second report.
  assert.deepEqual(await Promise.all(seen), [1])
  assert.deepEqual(await after(website.create(missing)), ["web.reports"])
  assert.deepEqual(await Promise.all(seen), [1, 2])
  const [first, second] = await user.web.reports.list({})
  assert.deepEqual(await after(user.web.reports.resolve({ ids: [first?.id ?? 0] })), ["web.reports"])
  assert.deepEqual(await after(user.web.reports.dismiss({ ids: [second?.id ?? 0] })), ["web.reports"])
  assert.deepEqual(await after(user.web.reports.dismiss({ ids: [999] })), [])
  checked.push("a report from the website is announced when sent and when settled")

  const wa = (code: string) => `https://chat.whatsapp.com/${code}`
  const design = await user.wa.groups.add({ title: "Design", link: wa("Old") })
  const other = await user.wa.groups.add({ title: "Fisica", link: wa("Other") })
  // A Telegram group with the same id: groups are named by platform and id.
  await sync.groups.create([{ telegramId: design.id, title: "Omonimo", link: "https://t.me/+same" }])
  const broken = (groupId: number, code: string, type: "wa" | "tg" = "wa") =>
    after(website.create({ reportType: "broken_link", groupId, type, reportedLink: wa(code) }))
  await broken(design.id, "Old")
  await broken(design.id, "Old/?mode=copy")
  await broken(design.id, "New")
  await broken(other.id, "Other")
  await broken(design.id, "Old", "tg")
  const statuses = async () => {
    const rows = await user.web.reports.list({ statuses: ["pending", "resolved", "dismissed"] })
    return rows
      .filter((row) => row.reportType === "broken_link")
      .toSorted((a, b) => a.id - b.id)
      .map((row) => row.status)
  }
  const modify = (code: string, title = "Design") => user.wa.groups.modify({ id: design.id, title, link: wa(code) })
  assert.deepEqual(await after(modify("Old/?mode=copy", "Design 2")), [])
  assert.deepEqual(await statuses(), ["pending", "pending", "pending", "pending", "pending"])
  const events = () =>
    DB.select()
      .from(SCHEMA.COMMON.auditEvents)
      .then((rows) => rows.filter((row) => row.action === "web.reports.resolve").length)
  const recorded = await events()
  assert.deepEqual(await after(modify("New")), ["web.reports"])
  assert.deepEqual(await statuses(), ["resolved", "resolved", "pending", "pending", "pending"])
  const closed = await user.web.reports.list({ statuses: ["resolved"] })
  const ids = closed.filter((row) => row.type === "wa").map((row) => row.id)
  assert.deepEqual(await after(user.web.reports.resolve({ ids })), [])
  assert.equal((await user.web.reports.resolve({ ids })).length, 2)
  assert.equal((await events()) - recorded, 2)
  assert.equal(await user.wa.groups.modify({ id: 999, title: "None", link: wa("None") }), undefined)
  checked.push("a new WhatsApp link resolves the group's reports of the old one, once")

  assert.deepEqual(await after(ingest.users.add({ users: [{ id: 7, firstName: "Ada", isBot: false }] })), [])
  assert.deepEqual(
    await after(
      ingest.messages.add({
        messages: [{ chatId: -1001, messageId: 1, authorId: 7, message: "ciao", timestamp: new Date() }],
      })
    ),
    []
  )
  assert.equal((await DB.select().from(SCHEMA.TG.messages)).length, 1)
  checked.push("the users and messages the bot stores are never announced")

  console.log(JSON.stringify({ checked }))
} finally {
  await closeBackend?.()
  if (createdDatabase) await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`)
  await admin.close()
}
