import assert from "node:assert/strict"
import { SQL } from "bun"
import type { CancellableClient } from "@/runtime/sql"
import type { Context } from "@/trpc"
import { migratedDb } from "./fixtures/migrated-db"

// A disposable database on the integration server, with the fixed test credentials used in CI. Synthetic data only.
const config = { hostname: "127.0.0.1", port: Number(process.env.SEED_TEST_DB_PORT), username: "seed_test" }
const password = "seed_test"
const database = `tg_users_retention_test_${process.pid}`
const admin = new SQL({ ...config, password, database: "postgres" })
await admin.unsafe(`CREATE DATABASE ${database}`)
const connection = new SQL({ ...config, password, database, max: 4 })
const checked: string[] = []
let closeBackend: (() => Promise<void>) | undefined

const DAY = 86_400_000
const now = new Date()
const ago = (days: number) => new Date(now.getTime() - days * DAY)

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
  const { DB, SCHEMA } = await migratedDb()
  closeBackend = () => DB.$client.close()
  const { cleanAuditLog, cleanTelegramUsers } = await import("@/retention")
  const { switches } = await import("@/switches")
  const { createDeletions } = await import("@/switches/deletions")
  const users = (await import("@/routers/tg/users")).default
  const s = SCHEMA.TG

  const dashboard = users.createCaller({
    auth: {
      kind: "token",
      actor: { kind: "user", sub: "tg-users-reader", client: "admin", telegramId: null },
      scopes: new Set(["backend:admin"]),
    },
    access: {
      has: (_, permission) => ["admin:access", "tg:users:read"].includes(permission),
      current: () => null,
      subjectBySub: () => undefined,
      subjectByTelegramId: () => undefined,
      status: () => ({ lastSyncAt: 1, fresh: true, generation: 1, subjects: 1 }),
    },
  } satisfies Context)
  const bot = users.createCaller({
    auth: { kind: "token", actor: { kind: "service", client: "telegram" }, scopes: new Set(["backend:tg:ingest"]) },
  } satisfies Context)
  const clean = (batchSize?: number, client: CancellableClient = DB.$client) =>
    cleanTelegramUsers({ client, signal: new AbortController().signal, now, batchSize })
  const count = createDeletions(DB.$client, () => now)["tg-users-cleanup"]
  /** One start of the backend with these variables. */
  const start = async (env: Record<string, string>) => (await switches.start({ env })).stop()
  const stored = async () =>
    ((await connection`select user_id::int as id from tg_users order by user_id`) as { id: number }[]).map((r) => r.id)
  const history = async () => {
    const result = await dashboard.getCreationHistory()
    assert.equal(result.error, null)
    return result.days ?? []
  }
  const total = async () => (await history()).reduce((sum, day) => sum + day.count, 0)
  const store = (id: number, createdAt: Date, updatedAt: Date | null) =>
    DB.insert(s.users).values({ userId: id, firstName: "x", isBot: false, createdAt, updatedAt })

  // Every one first stored 500 days ago, unless the row says otherwise. `kept`: what the cleanup must leave.
  const rows: [id: number, createdDaysAgo: number, seenDaysAgo: number | null, kept: boolean][] = [
    [1, 500, 1, true],
    [2, 500, 364, true],
    [3, 500, 366, false],
    [4, 400, null, false],
    [5, 10, null, true],
    [6, 500, 500, true], // permanently banned
    [7, 500, 500, true], // the moderator who did it
    [8, 500, 500, true], // an active grant
    [9, 500, 500, true], // a scheduled one
    [10, 500, 500, false], // an expired one
    [11, 500, 500, false], // an interrupted one
    [12, 500, 500, true], // writes again before the cleanup
    [13, 500, 500, false],
    [14, 500, 500, true], // being saved while the cleanup runs
  ]
  for (const [id, created, seen] of rows) await store(id, ago(created), seen === null ? null : ago(seen))
  await connection`insert into tg_audit_log (type, target_id, actor_tg_id, group_id, created_at)
    values ('ban', 6, 7, -100, ${ago(500)})`
  const grant = (userId: number, since: number, until: number, interruptedAt: Date | null = null) =>
    DB.insert(s.grants).values({
      telegramUserId: userId,
      validSince: ago(since),
      validUntil: ago(until),
      interruptedAt,
      grantedBySub: "usr_1",
      grantedViaClient: "admin",
    })
  await grant(8, 1, -1)
  await grant(9, -1, -2)
  await grant(10, 2, 1)
  await grant(11, 1, -1, ago(0))

  const before = await history()
  await start({})
  assert.equal(await clean(), null)
  assert.equal((await stored()).length, rows.length)
  checked.push("deletes nothing without a stored value or a variable")

  await start({ TG_USERS_CLEANUP: "on" })
  assert.deepEqual(await bot.add({ users: [{ id: 12, firstName: "Anna", isBot: false }] }), { error: null })
  // The five that go below, and 14, which is saved again only while the cleanup runs.
  assert.deepEqual(await count(), { count: 6, unit: "Telegram profiles" })
  const locked = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const saving = connection.begin(async (tx) => {
    await tx`update tg_users set updated_at = now() where user_id = 14`
    locked.resolve()
    await release.promise
  })
  await Promise.race([locked.promise, saving])
  try {
    assert.deepEqual(await clean(2), { deleted: 5, batches: 3, complete: true })
  } finally {
    // Also when the check fails: closing the connection waits for this transaction.
    release.resolve()
    await saving
  }
  const kept = rows.filter(([, , , keep]) => keep).map(([id]) => id)
  assert.deepEqual(await stored(), kept)
  assert.equal((await count()).count, 0)
  await start({})
  assert.deepEqual(await clean(), { deleted: 0, batches: 1, complete: true })
  assert.deepEqual(await stored(), kept)
  checked.push("TG_USERS_CLEANUP=on at the first start turns the cleanup on, and it stays on without the variable")
  checked.push(
    "deletes the profiles not seen for 365 days; the bot saving one renews it, and moderation records and current grants keep it"
  )

  assert.deepEqual(await history(), before)
  assert.equal((await dashboard.storedCount()).count, kept.length)
  const removed = (await connection`select users from tg_removed_user_days order by day`) as { users: number }[]
  assert.deepEqual(
    removed.map((day) => day.users),
    [4, 1]
  )
  checked.push("new users by day stay as they were, across batches of one day")

  await bot.add({ users: [{ id: 13, firstName: "Bea", isBot: false }] })
  assert.ok((await stored()).includes(13))
  assert.equal(await total(), rows.length + 1)
  checked.push("someone who comes back is stored again, and counts as new")

  // Turned off while the first batch is deleted. Moderation records and grants still keep some old profiles.
  for (let id = 50; id < 55; id++) await store(id, ago(500), ago(500))
  assert.equal((await count()).count, 5)
  const change = { name: "tg-users-cleanup", reason: "Checking the stop" }
  const turnedOff: CancellableClient = {
    begin: async (work) => {
      const result = await DB.$client.begin(work)
      await switches.set({ ...change, on: false, expected: true }, "usr_ada")
      return result
    },
  }
  assert.deepEqual(await clean(2, turnedOff), { deleted: 2, batches: 1, complete: false, stopped: true })
  assert.equal(await clean(2), null)
  assert.equal((await count()).count, 3)
  checked.push("turning it off between two batches stops the run before the next one")

  const turnedOn = await switches.set({ ...change, on: true, expected: false, confirm: change.name }, "usr_ada")
  assert.equal(turnedOn.wouldDelete, 3)
  await connection`alter table common_switches rename to switches_away`
  assert.equal(await clean(), null)
  assert.equal((await count()).count, 3)
  await connection`alter table switches_away rename to common_switches`
  assert.equal((await clean(2))?.deleted, turnedOn.wouldDelete)
  assert.equal(await total(), rows.length + 1 + 5)
  checked.push("it doesn't run while its switch can't be read, and deletes as many as were counted")

  // A kick past its retention, which the nightly job deletes first, keeps no profile: neither its target nor its moderator.
  for (const id of [60, 61]) await store(id, ago(900), ago(900))
  await connection`insert into tg_audit_log (type, target_id, actor_tg_id, group_id, created_at)
    values ('kick', 60, 61, -100, ${ago(900)})`
  assert.equal((await count()).count, 2)
  assert.equal((await clean())?.deleted, 0)
  assert.equal((await cleanAuditLog({ client: DB.$client, signal: new AbortController().signal, now }))?.deleted, 1)
  assert.equal((await clean())?.deleted, 2)
  checked.push("the count includes the profiles kept only by records that the same night deletes first")

  await connection`delete from tg_audit_log`
  assert.equal((await count()).count, 2)
  assert.equal((await clean())?.deleted, 2)
  assert.equal(await total(), rows.length + 1 + 5 + 2)
  checked.push("a profile goes once no moderation record names it")

  // Two processes clean at once (a rolling deploy): each profile is deleted and counted once.
  for (let id = 100; id < 160; id++) await store(id, ago(600 + (id % 3)), ago(500))
  // Holding the counts of those days makes them overlap: each waits there, with its own batch already deleted.
  const runs = await connection.begin(async (tx) => {
    for (let day = 600; day < 603; day++)
      await tx`insert into tg_removed_user_days values ((${ago(day)}::timestamptz at time zone 'Europe/Rome')::date, 0)`
    const both = Promise.all([clean(7), clean(7)])
    let waiting = 0
    for (let tries = 0; waiting < 2 && tries < 100; tries++) {
      await Bun.sleep(20)
      const [row] = await connection`select count(*)::int as waiting from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`
      waiting = row.waiting
    }
    assert.equal(waiting, 2)
    return { both }
  })
  assert.ok((await runs.both).every(Boolean))
  await clean()
  assert.ok((await stored()).every((id) => id < 100))
  assert.equal(await total(), rows.length + 1 + 5 + 2 + 60)
  checked.push("two cleanups at once count every deleted profile once")

  console.log(JSON.stringify({ checked }))
} finally {
  await closeBackend?.()
  await connection.close()
  await admin.unsafe(`DROP DATABASE ${database} WITH (FORCE)`)
  await admin.close()
}
