import assert from "node:assert/strict"
import { SQL } from "bun"
import type { Context } from "@/trpc"

// The Telegram routers import the WebSocket server, which would start the whole backend: these reads do not use it.
Bun.plugin({
  name: "no-server",
  setup: (build) => {
    build.module("@/server", () => ({ loader: "object", exports: { WSS: {} } }))
  },
})

// A disposable database on the integration server, with the fixed test credentials used in CI. Synthetic data only.
const config = { hostname: "127.0.0.1", port: Number(process.env.SEED_TEST_DB_PORT), username: "seed_test" }
const password = "seed_test"
const database = `dashboard_totals_test_${process.pid}`
const admin = new SQL({ ...config, password, database: "postgres" })
await admin.unsafe(`CREATE DATABASE ${database}`)
const connection = new SQL({ ...config, password, database })
const checked: string[] = []
let closeBackend: (() => Promise<void>) | undefined
try {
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
  const { DB, SCHEMA } = await import("@/db") // Applies every migration.
  closeBackend = () => DB.$client.close()
  const { encryptUser } = await import("@/utils/users")
  const { countRows } = await import("@/utils/count")
  const { grantWindowCondition, listGrants } = await import("@/utils/grants")
  const { createTRPCRouter } = await import("@/trpc")
  const router = createTRPCRouter({
    groups: (await import("@/routers/tg/groups")).default,
    users: (await import("@/routers/tg/users")).default,
    grants: (await import("@/routers/tg/grants")).default,
    messages: (await import("@/routers/tg/messages")).default,
    reports: (await import("@/routers/web/reports")).reports,
  })

  const permissions = ["admin:access", "tg:users:read", "web:reports:manage", "tg:grants:read", "tg:messages:read"]
  const dashboard = router.createCaller({
    auth: {
      kind: "token",
      actor: { kind: "user", sub: "dashboard-reader", client: "admin", telegramId: null },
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
  const bot = router.createCaller({
    auth: { kind: "token", actor: { kind: "service", client: "telegram" }, scopes: new Set(["backend:tg:ingest"]) },
  } satisfies Context)

  const totals = async () => ({
    groups: (await dashboard.groups.count()).count,
    storedUsers: (await dashboard.users.storedCount()).count,
    pendingReports: (await dashboard.reports.pendingCount()).count,
    activeGrants: (await dashboard.grants.activeCount()).count,
  })
  const lists = async () => {
    const users = await dashboard.users.getAll()
    return {
      groups: (await dashboard.groups.getAll()).length,
      readableUsers: users.error === null ? users.users.length : -1,
      pendingReports: (await dashboard.reports.list({})).length,
      activeGrants: (await dashboard.grants.getOngoing()).grants.length,
    }
  }

  assert.deepEqual(await totals(), { groups: 0, storedUsers: 0, pendingReports: 0, activeGrants: 0 })
  assert.deepEqual(await lists(), { groups: 0, readableUsers: 0, pendingReports: 0, activeGrants: 0 })
  checked.push("every total is zero on an empty database")

  await connection`INSERT INTO tg_groups (telegram_id, title, link, hide) VALUES
    (-1001, 'Analisi 1', 'https://t.me/+a1', false),
    (-1002, 'Fisica', 'https://t.me/+f1', true),
    (-1003, 'Chimica', NULL, false)`
  await bot.users.add({
    users: [
      { id: 7, firstName: "Ada", username: "ada_x", isBot: false },
      { id: 8, firstName: "Bea", isBot: false },
      { id: 9, firstName: "Ciro", lastName: "Esposito", isBot: false },
    ],
  })
  // A corrupt row: Ada's ciphertext stored under another id does not decrypt there.
  const ada = await encryptUser({ id: 7, firstName: "Ada", username: "ada_x", isBot: false })
  await DB.insert(SCHEMA.TG.users).values({ ...ada, userId: 10 })
  await connection`INSERT INTO web_group_link_reports (group_id, type, report_type, reported_link, status) VALUES
    (-1001, 'tg', 'broken_link', 'https://t.me/+a1', 'pending'),
    (-1001, 'tg', 'broken_link', 'https://t.me/+a1', 'resolved')`
  await connection`INSERT INTO web_group_link_reports (report_type, label, details, status) VALUES
    ('missing', 'Geometria', 'not listed', 'pending'),
    ('missing', 'Algebra', 'not listed', 'dismissed')`
  // One active, one active but interrupted, one scheduled, one expired.
  await connection`INSERT INTO tg_grants (telegram_user_id, valid_since, valid_until, granted_by_sub, granted_via_client,
      interrupted_at) VALUES
    (7, now() - interval '1 day', now() + interval '1 day', 'sub', 'admin', NULL),
    (8, now() - interval '1 day', now() + interval '1 day', 'sub', 'admin', now()),
    (8, now() + interval '1 hour', now() + interval '1 day', 'sub', 'admin', NULL),
    (9, now() - interval '2 days', now() - interval '1 day', 'sub', 'admin', NULL)`

  assert.deepEqual(await totals(), { groups: 3, storedUsers: 4, pendingReports: 2, activeGrants: 1 })
  assert.deepEqual(await lists(), { groups: 3, readableUsers: 3, pendingReports: 2, activeGrants: 1 })
  checked.push("each total matches its list, hidden groups included; stored users include the unreadable row")

  // Exact boundaries at a fixed instant: a grant starting at `now` is active, one ending at `now` is not.
  const now = new Date("2026-12-15T10:00:00Z")
  const second = 1000
  await connection`DELETE FROM tg_grants`
  const grant = (userId: number, since: number, until: number, interrupted?: number) => ({
    telegramUserId: userId,
    validSince: new Date(now.getTime() + since),
    validUntil: new Date(now.getTime() + until),
    interruptedAt: interrupted === undefined ? null : new Date(now.getTime() + interrupted),
    grantedBySub: "sub",
    grantedViaClient: "admin",
  })
  await DB.insert(SCHEMA.TG.grants).values([
    grant(7, 0, 60 * second), // starts now: active
    grant(8, -60 * second, 0), // ends now: over
    grant(9, -60 * second, second), // ends a second later: active
    grant(10, second, 60 * second), // starts a second later: scheduled
    grant(7, -60 * second, 60 * second, 60 * second), // interruption in the future still excludes it
  ])
  const active = await countRows(SCHEMA.TG.grants, grantWindowCondition("active", now))
  assert.deepEqual(active, { count: 2 })
  assert.equal((await listGrants("active", { now })).length, 2)
  assert.deepEqual(
    (await listGrants("active", { now })).map((g) => g.userId).sort(),
    [7, 9],
    "the same grants the list returns"
  )
  checked.push("active grants follow valid_since <= now < valid_until and exclude interrupted ones, as the list")

  // Message history: five messages share one second, the bot's timestamps having no finer resolution.
  const at = (offset: number) => new Date(now.getTime() + offset * second)
  const message = (chatId: number, messageId: number, offset: number) => ({
    chatId,
    messageId,
    authorId: 7,
    message: `message ${chatId}/${messageId}`,
    timestamp: at(offset),
  })
  await bot.messages.add({
    messages: [
      message(-1001, 10, 1),
      message(-1001, 11, 0),
      message(-1001, 12, 0),
      message(-1002, 20, 0),
      message(-1004, 40, 0),
      message(-1003, 30, 0),
      message(-1001, 9, -1),
    ],
  })
  const tied = new Set(["-1001/11", "-1001/12", "-1002/20", "-1004/40", "-1003/30"])
  const history = await dashboard.messages.getLastByUser({ userId: 7, limit: 3 })
  assert.equal(history.error, null)
  const returned = (history.messages ?? []).map((m) => `${m.chatId}/${m.messageId}`)
  assert.equal(returned.length, 3)
  assert.equal(returned[0], "-1001/10", "the newest message comes first")
  // Which two of the five tied messages fill the limit is not specified: the ORDER BY has only the timestamp.
  for (const key of returned.slice(1)) assert.ok(tied.has(key), `${key} is one of the tied messages`)
  assert.ok(!returned.includes("-1001/9"), "an older message never displaces a tied one")
  const scoped = await dashboard.messages.getLastByUser({ userId: 7, chatId: -1001, limit: 2 })
  const scopedKeys = (scoped.messages ?? []).map((m) => `${m.chatId}/${m.messageId}`)
  assert.equal(scopedKeys[0], "-1001/10")
  assert.ok(["-1001/11", "-1001/12"].includes(scopedKeys[1] ?? ""), "chat-scoped history keeps the tie inside the chat")
  // A group that is gone leaves the message without one.
  const all = await dashboard.messages.getLastByUser({ userId: 7, limit: 100 })
  assert.equal(all.messages?.length, 7)
  assert.equal(all.messages?.find((m) => m.chatId === -1004)?.group, undefined)
  assert.equal(all.messages?.find((m) => m.chatId === -1002)?.group?.title, "Fisica")
  checked.push(`a tie at the limit returns tied messages only, in unspecified membership (got ${returned.join(", ")})`)

  // A ciphertext moved to another row does not decrypt there: the whole history reports the error, without a key
  // its output does not declare.
  await connection`UPDATE tg_messages SET message = (SELECT message FROM tg_messages WHERE message_id = 9)
    WHERE message_id = 10`
  assert.deepEqual(await dashboard.messages.getLastByUser({ userId: 7, limit: 3 }), { error: "DECRYPT_ERROR" })
  checked.push("an undecryptable message returns { error: DECRYPT_ERROR } alone")

  console.log(JSON.stringify({ checked }))
} finally {
  await closeBackend?.()
  await connection.close()
  await admin.unsafe(`DROP DATABASE ${database} WITH (FORCE)`)
  await admin.close()
}
