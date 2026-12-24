import assert from "node:assert/strict"
import { SQL } from "bun"
import { sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/bun-sql"
import { migrate } from "drizzle-orm/bun-sql/migrator"

// A disposable database on the integration server, with the fixed test credentials used in CI.
const config = { hostname: "127.0.0.1", port: Number(process.env.SEED_TEST_DB_PORT), username: "seed_test" }
const password = "seed_test"
const database = `retention_test_${process.pid}`
Object.assign(process.env, {
  NODE_ENV: "production",
  LOG_LEVEL: "silent",
  ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  DB_HOST: config.hostname,
  DB_USER: config.username,
  DB_PASS: password,
})
const admin = new SQL({ ...config, password, database: "postgres" })
await admin.unsafe(`CREATE DATABASE ${database}`)
const client = new SQL({ ...config, password, database, max: 4 })
const checked: string[] = []

const NOW = new Date("2026-10-14T12:00:00Z")
const DAY = 86_400_000
const at = (iso: string) => new Date(iso)

/**
 * Moderation records around every retention rule (src/utils/audit-log.ts). `reason` names each row; the cleanup
 * must leave exactly what a single unbatched DELETE leaves.
 */
const MODERATION: {
  reason: string
  targetId: number
  groupId: number | null
  type: string
  until: Date | null
  createdAt: Date
}[] = [
  {
    reason: "temp ban ended three years ago",
    targetId: 1,
    groupId: -100,
    type: "ban",
    until: at("2023-06-01"),
    createdAt: at("2023-05-01"),
  },
  {
    reason: "temp ban ended a year ago",
    targetId: 2,
    groupId: -100,
    type: "ban",
    until: at("2025-10-01"),
    createdAt: at("2025-09-01"),
  },
  { reason: "permanent ban", targetId: 3, groupId: -100, type: "ban", until: null, createdAt: at("2023-01-01") },
  { reason: "old kick", targetId: 4, groupId: -100, type: "kick", until: null, createdAt: at("2023-01-01") },
  { reason: "recent kick", targetId: 5, groupId: -100, type: "kick", until: null, createdAt: at("2026-01-01") },
  {
    reason: "temp ban in force",
    targetId: 6,
    groupId: -100,
    type: "ban",
    until: at("2026-12-01"),
    createdAt: at("2026-09-01"),
  },
  {
    reason: "unban lifting a temp ban in force",
    targetId: 6,
    groupId: -100,
    type: "unban",
    until: null,
    createdAt: at("2026-09-10"),
  },
  {
    reason: "unban of a permanent ban, past retries",
    targetId: 7,
    groupId: -100,
    type: "unban",
    until: null,
    createdAt: at("2026-10-01"),
  },
  {
    reason: "unban within the retry day",
    targetId: 8,
    groupId: -100,
    type: "unban",
    until: null,
    createdAt: at("2026-10-14T06:00:00Z"),
  },
  {
    reason: "temp mute ended long ago",
    targetId: 9,
    groupId: -100,
    type: "mute",
    until: at("2024-03-01"),
    createdAt: at("2024-01-01"),
  },
  {
    reason: "unmute that lifted it",
    targetId: 9,
    groupId: -100,
    type: "unmute",
    until: null,
    createdAt: at("2024-02-01"),
  },
  {
    reason: "temp mute ended recently",
    targetId: 10,
    groupId: -100,
    type: "mute",
    until: at("2026-08-20"),
    createdAt: at("2026-08-01"),
  },
  {
    reason: "unmute that lifted the recent mute",
    targetId: 10,
    groupId: -100,
    type: "unmute",
    until: null,
    createdAt: at("2026-08-10"),
  },
  {
    reason: "temp ban in another group",
    targetId: 11,
    groupId: -200,
    type: "ban",
    until: at("2026-12-01"),
    createdAt: at("2026-08-25"),
  },
  {
    reason: "unban_all lifting it",
    targetId: 11,
    groupId: null,
    type: "unban_all",
    until: null,
    createdAt: at("2026-09-01"),
  },
  {
    reason: "temp ban_all ended long ago",
    targetId: 12,
    groupId: null,
    type: "ban_all",
    until: at("2023-02-01"),
    createdAt: at("2023-01-01"),
  },
  ...Array.from({ length: 7 }, (_, n) => ({
    reason: `filler kick ${n}`,
    targetId: 100 + n,
    groupId: -100,
    type: "kick",
    until: null,
    createdAt: new Date(Date.UTC(2022, 0, 1 + n)),
  })),
]

async function seedModeration() {
  await client.unsafe("truncate tg_audit_log restart identity")
  for (const row of MODERATION)
    await client.unsafe(
      "insert into tg_audit_log (reason, target_id, group_id, type, until, created_at) values ($1, $2, $3, $4, $5, $6)",
      [row.reason, row.targetId, row.groupId, row.type, row.until, row.createdAt]
    )
}
const reasons = async () =>
  ((await client.unsafe("select reason from tg_audit_log order by reason")) as { reason: string }[]).map(
    (r) => r.reason
  )

try {
  await migrate(drizzle({ client }), { migrationsFolder: "./drizzle" })
  const { cleanAuditEvents, cleanAuditLog, cleanMessages, cleanProjectVerifications } = await import("@/retention")
  const { runCancellable } = await import("@/runtime/sql")
  const { auditLog } = await import("@/db/schema/tg/audit-log")
  const { endedMeasures } = await import("@/utils/audit-log")
  const { PgDialect } = await import("drizzle-orm/pg-core")
  const live = () => new AbortController().signal

  // The reference: one DELETE with the whole predicate, as before.
  await seedModeration()
  const single = new PgDialect().sqlToQuery(sql`delete from ${auditLog} where ${endedMeasures(NOW)}`)
  await client.unsafe(single.sql, single.params as unknown[])
  const expected = await reasons()
  assert.ok(expected.includes("unban lifting a temp ban in force"))
  assert.ok(!expected.includes("unmute that lifted it"))
  assert.equal(expected.length, 10)
  for (const batchSize of [1, 3, 1000]) {
    await seedModeration()
    const run = await cleanAuditLog({ client, signal: live(), now: NOW, batchSize })
    assert.deepEqual(await reasons(), expected, `batch size ${batchSize}`)
    assert.equal(run?.deleted, MODERATION.length - expected.length)
    assert.equal(run?.complete, true)
  }
  checked.push(
    "batched moderation cleanup keeps exactly what one DELETE keeps, revocations of measures in force included"
  )

  // Messages: 23 past the seven days, 5 within.
  for (let n = 0; n < 28; n++)
    await client.unsafe(
      "insert into tg_messages (chat_id, message_id, author_id, timestamp, message) values ($1, $2, $3, $4, $5)",
      [-100, n, 1, new Date(NOW.getTime() - (n < 23 ? 8 + n : 1) * DAY), "ciphertext"]
    )
  // A row a writer holds is skipped, without waiting for it.
  const locked = client.begin(async (tx) => {
    await tx.unsafe("select 1 from tg_messages where message_id = 0 for update")
    await Bun.sleep(1_500)
  })
  await Bun.sleep(100)
  const started = Date.now()
  const messageRun = await cleanMessages({ client, signal: live(), now: NOW, batchSize: 4 })
  assert.ok(Date.now() - started < 1_000, "the cleanup did not wait for the locked row")
  assert.deepEqual(messageRun, { deleted: 22, batches: 6, complete: true })
  await locked
  const [{ left }] = (await client.unsafe("select count(*)::int as left from tg_messages")) as { left: number }[]
  assert.equal(left, 6)
  const rerun = await cleanMessages({ client, signal: live(), now: NOW, batchSize: 4 })
  assert.deepEqual(rerun, { deleted: 1, batches: 1, complete: true })
  checked.push("messages go in bounded batches counted on the server; a locked row waits for the next run")

  for (let n = 0; n < 10; n++)
    await client.unsafe(
      "insert into common_audit_events (action, actor_kind, outcome, created_at) values ($1, $2, $3, $4)",
      ["web.faqs.editFaqs", "user", "success", new Date(Date.UTC(n < 7 ? 2024 : 2026, 0, 1 + n))]
    )
  const eventRun = await cleanAuditEvents({ client, signal: live(), now: NOW, batchSize: 2, maxBatches: 2 })
  assert.deepEqual(eventRun, { deleted: 4, batches: 2, complete: false })
  assert.deepEqual(await cleanAuditEvents({ client, signal: live(), now: NOW, batchSize: 2 }), {
    deleted: 3,
    batches: 2,
    complete: true,
  })
  checked.push("audit events stop at maxBatches and the next run finishes them")

  // Project requests: only the verification goes, 30 days after a decision; a waiting request keeps it however old.
  const requests: [status: string, decidedDaysAgo: number | null, kept: boolean][] = [
    ["approved", 31, false],
    ["rejected", 31, false],
    ["approved", 29, true],
    ["rejected", 1, true],
    ["submitted", null, true],
    ["draft", null, true],
    ["withdrawn", null, false],
    ["closed", 1, false],
  ]
  for (const [n, [status, days]] of requests.entries())
    await client.unsafe(
      `insert into web_project_requests (id, kind, status, requester_sub, message, verification, decided_at, created_at, updated_at, revision)
       values (gen_random_uuid(), 'claim', $1, $2, 'Sono io.', '{"method":"phone","phone":"+39 333 123 4567"}'::jsonb, $3, $4, $4, 3)`,
      [
        status,
        `usr_${n}`,
        days === null ? null : new Date(NOW.getTime() - days * DAY),
        new Date(NOW.getTime() - 90 * DAY),
      ]
    )
  const cleared = await cleanProjectVerifications({ client, signal: live(), now: NOW, batchSize: 3 })
  assert.deepEqual(cleared, { deleted: 4, batches: 2, complete: true })
  const remaining = (await client.unsafe(
    "select status, message, verification is not null as kept, revision, updated_at from web_project_requests order by requester_sub"
  )) as { status: string; message: string; kept: boolean; revision: number; updated_at: Date }[]
  assert.deepEqual(
    remaining.map((r) => [r.status, r.kept, r.revision, r.message]),
    requests.map(([status, , kept]) => [status, kept, kept ? 3 : 4, "Sono io."])
  )
  assert.ok(remaining.every((r) => new Date(r.updated_at).getTime() === NOW.getTime() - 90 * DAY))
  checked.push("project requests lose their verification 30 days after the decision, and nothing else")

  // Cancellation reaches PostgreSQL: the statement stops and its transaction rolls back.
  const before = ((await client.unsafe("select count(*)::int as n from common_audit_events")) as { n: number }[])[0].n
  const shutdown = new AbortController()
  const slow = runCancellable(
    client,
    sql`with d as (delete from common_audit_events returning 1) select count(*), pg_sleep(30) from d`,
    { statementTimeoutMs: 60_000, lockTimeoutMs: 5_000, signal: shutdown.signal }
  )
  await Bun.sleep(300)
  const cancelledAt = Date.now()
  shutdown.abort()
  await assert.rejects(slow, /canceling statement due to user request/)
  assert.ok(Date.now() - cancelledAt < 2_000)
  const after = ((await client.unsafe("select count(*)::int as n from common_audit_events")) as { n: number }[])[0].n
  assert.equal(after, before)
  const [{ active }] = (await client.unsafe(
    "select count(*)::int as active from pg_stat_activity where state = 'active' and query like '%pg_sleep(30)%' and pid <> pg_backend_pid()"
  )) as { active: number }[]
  assert.equal(active, 0)
  await assert.rejects(
    runCancellable(client, sql`select pg_sleep(5)`, { statementTimeoutMs: 100, lockTimeoutMs: 100, signal: live() }),
    /statement timeout/
  )
  checked.push("an aborted statement is cancelled on the server and rolls back; the transaction deadline applies")

  console.log(JSON.stringify({ checked }))
} finally {
  await client.close()
  await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`)
  await admin.close()
}
