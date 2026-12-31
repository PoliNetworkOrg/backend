import assert from "node:assert/strict"
import { SQL } from "bun"
import { sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/bun-sql"
import { migrate } from "drizzle-orm/bun-sql/migrator"
import type { CancellableClient } from "@/runtime/sql"

// A disposable database on the integration server, with the fixed test credentials used in CI.
const config = { hostname: "127.0.0.1", port: Number(process.env.SEED_TEST_DB_PORT), username: "seed_test" }
const password = "seed_test"
const database = `retention_test_${process.pid}`
Object.assign(process.env, {
  NODE_ENV: "production",
  LOG_LEVEL: "silent",
  ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  DB_HOST: config.hostname,
  DB_PORT: String(config.port),
  DB_USER: config.username,
  DB_PASS: password,
  DB_NAME: database,
})
const admin = new SQL({ ...config, password, database: "postgres" })
await admin.unsafe(`CREATE DATABASE ${database}`)
const client = new SQL({ ...config, password, database, max: 4 })
const checked: string[] = []
let closeBackend: (() => Promise<void>) | undefined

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
/** Runs `statement` in a transaction that stays open, with its locks, until the returned function commits it. */
async function hold(statement: string) {
  const locked = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const transaction = client.begin(async (tx) => {
    await tx.unsafe(statement)
    locked.resolve()
    await release.promise
  })
  await Promise.race([locked.promise, transaction])
  return async () => {
    release.resolve()
    await transaction
  }
}
/** Resolves once `count` of this database's statements wait for a lock. */
async function waitingForLock(count: number) {
  for (;;) {
    const [{ waiting }] = (await client.unsafe(
      "select count(*)::int as waiting from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'"
    )) as { waiting: number }[]
    if (waiting >= count) return
    await Bun.sleep(20)
  }
}
const reasons = async () =>
  ((await client.unsafe("select reason from tg_audit_log order by reason")) as { reason: string }[]).map(
    (r) => r.reason
  )

try {
  await migrate(drizzle({ client }), { migrationsFolder: "./drizzle" })
  // The cleanups read their switches on the backend's own connections.
  const { DB } = await import("@/db")
  closeBackend = () => DB.$client.close()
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

  {
    // Regulations preview compiles: what goes after 30 days unused, and what must stay.
    const { cleanRegulationsCompiles } = await import("@/retention")
    const { schema } = await import("@/db/schema")
    const r = await import("@/db/schema/regulations")
    const { createCompileStore } = await import("@/regulations/compile/store-pg")
    const { storedAgain } = await import("@/regulations/db")
    const db = drizzle({ client, schema })
    const OLD = new Date(NOW.getTime() - 60 * DAY)
    const RECENT = new Date(NOW.getTime() - DAY)
    const pdf = (name: string) => new TextEncoder().encode(`%PDF-${name}`)
    await db.insert(r.documents).values({
      key: "doc",
      title: "Documento",
      dir: "doc",
      entry: "main.tex",
      sources: ["main.tex"],
      outputs: { pdf: "doc.pdf" },
      tagPrefix: "doc-",
      procedure: "rri",
    })
    const blob = (hash: string, createdAt: Date, contentType = "application/pdf") =>
      db.insert(r.blobs).values({ hash, contentType, content: pdf(hash), createdAt })
    await blob("assets", OLD, "application/json")
    await blob("pdf-version", OLD)
    await blob("pdf-diff", OLD)
    await blob("orphan", OLD)
    await db.insert(r.versions).values({
      id: "v1",
      documentKey: "doc",
      tag: null,
      label: "import",
      files: { "main.tex": "x" },
      sourceHash: "x",
      publishedAt: OLD,
      assetsBlob: "assets",
      pdfBlob: "pdf-version",
    })
    const draft = (id: string) => ({
      id,
      documentKey: "doc",
      title: id,
      kind: "modifica" as const,
      state: "bozza" as const,
      baseVersionId: "v1",
      baseFiles: { "main.tex": "x" },
      createdBy: { id: "anna", name: "Anna", email: null },
      createdAt: OLD,
      updatedAt: OLD,
      stateChangedAt: OLD,
    })
    await db.insert(r.drafts).values([draft("d1"), draft("d2")])
    await db.insert(r.diffs).values({
      id: "diff1",
      draftId: "d1",
      generation: 1,
      status: "ready",
      baseLabel: "v1",
      articles: [],
      otherChanges: [],
      pdfBlob: "pdf-diff",
      createdAt: OLD,
    })
    // name, when compiled, its PDF (stored then), when the draft referred to it.
    const seeded: [hash: string, compiledAt: Date, pdf: string | null, refAt: Date | null][] = [
      ["unused", OLD, "pdf-unused", OLD],
      ["unused-failed", OLD, null, OLD],
      ["no-ref", OLD, "pdf-no-ref", null],
      ["current", OLD, "pdf-current", OLD],
      ["last-good", OLD, "pdf-last-good", OLD],
      ["recent", RECENT, "pdf-recent", RECENT],
      ["recent-ref", OLD, "pdf-recent-ref", RECENT],
      ["same-pdf-as-version", OLD, "pdf-version", OLD],
      ["same-pdf-as-diff", OLD, "pdf-diff", OLD],
      ["shares-pdf", OLD, "pdf-shared", OLD],
      ["shares-pdf-recent", RECENT, "pdf-shared", RECENT],
      ["reused", OLD, "pdf-reused", OLD],
      ["referred-again", OLD, "pdf-referred-again", OLD],
      ["pdf-stored-again", OLD, "pdf-again", OLD],
      ["in-use", OLD, "pdf-in-use", OLD],
      ["pdf-being-stored", OLD, "pdf-being-stored", OLD],
    ]
    for (const [hash, compiledAt, pdfBlob, refAt] of seeded) {
      if (pdfBlob && !["pdf-version", "pdf-diff"].includes(pdfBlob))
        await db
          .insert(r.blobs)
          .values({ hash: pdfBlob, contentType: "application/pdf", content: pdf(pdfBlob), createdAt: compiledAt })
          .onConflictDoNothing()
      await db
        .insert(r.compiles)
        .values({ hash, ok: !!pdfBlob, pdfBlob, errors: [], log: "", durationMs: 1, createdAt: compiledAt })
      if (refAt) await db.insert(r.compileRefs).values({ draftId: "d1", hash, createdAt: refAt })
    }
    // d1 shows `current`; d2 shows a text that failed and keeps `last-good` as its last good PDF.
    await db.insert(r.draftCompiles).values([
      { draftId: "d1", state: "ok", hash: "current", lastGoodHash: "current", updatedAt: OLD },
      { draftId: "d2", state: "error", hash: "unknown", lastGoodHash: "last-good", updatedAt: OLD },
    ])
    // Used today, after weeks: a cache hit, a draft compiling a text again, the same PDF stored for something else.
    const store = createCompileStore(db)
    assert.ok(await store.findCompile("reused"))
    await store.addRef("d2", "referred-again")
    await db
      .insert(r.blobs)
      .values({ hash: "pdf-again", contentType: "application/pdf", content: pdf("pdf-again") })
      .onConflictDoUpdate(storedAgain)
    const rows = async (query: string) => ((await client.unsafe(query)) as { hash: string }[]).map((row) => row.hash)
    // Off until someone turns it on: nothing goes.
    assert.equal(await cleanRegulationsCompiles({ client, signal: live(), now: NOW }), null)
    assert.equal((await rows("select hash from regulations_compiles")).length, seeded.length)
    await client.unsafe(
      `insert into common_switches (name, "on", changed_by, changed_at) values ('regulations-compile-cleanup', true, 'usr_ada', now())`
    )
    // Writers busy while the cleanup runs: one holds a compile it is reusing, one is storing a PDF the cleanup wants and
    // commits once the cleanup waits for it.
    const reused = await hold("update regulations_compiles set created_at = now() where hash = 'in-use'")
    const stored = await hold(
      "insert into regulations_blobs (hash, content_type, content) values ('pdf-being-stored', 'application/pdf', '\\x00') on conflict (hash) do update set created_at = now()"
    )
    const running = cleanRegulationsCompiles({ client, signal: live(), now: NOW, batchSize: 2 })
    await waitingForLock(1)
    await stored()
    const run = await running
    await reused()
    assert.deepEqual(await rows("select hash from regulations_compiles order by hash"), [
      "current",
      "in-use",
      "last-good",
      "recent",
      "recent-ref",
      "referred-again",
      "reused",
      "shares-pdf-recent",
    ])
    // A compile kept for its own use loses the references nobody renewed; `referred-again` keeps only d2's.
    assert.deepEqual(await rows("select hash from regulations_compile_refs order by hash, draft_id"), [
      "current",
      "last-good",
      "recent",
      "recent-ref",
      "referred-again",
      "shares-pdf-recent",
    ])
    assert.deepEqual(await rows("select hash from regulations_blobs order by hash"), [
      "assets",
      "orphan",
      "pdf-again",
      "pdf-being-stored",
      "pdf-current",
      "pdf-diff",
      "pdf-in-use",
      "pdf-last-good",
      "pdf-recent",
      "pdf-recent-ref",
      "pdf-referred-again",
      "pdf-reused",
      "pdf-shared",
      "pdf-version",
    ])
    assert.deepEqual(run?.refs, { deleted: 10, batches: 6, complete: true })
    assert.deepEqual(run?.compiles?.complete, true)
    assert.equal(run?.compiles?.deleted, 8)
    const again = await cleanRegulationsCompiles({ client, signal: live(), now: NOW, batchSize: 2 })
    assert.deepEqual([again?.refs?.deleted, again?.compiles?.deleted], [0, 0])
    checked.push(
      "preview compiles unused for 30 days go with their PDFs; a draft's current and last good, and anything used, stay"
    )
  }

  {
    // The compile step runs oldest first in small batches: a batch that fails (here it waits on a writer's lock past the
    // 5 s lock timeout) loses only itself, and the batches before it stay done.
    const { cleanRegulationsCompiles } = await import("@/retention")
    const OLD = new Date(NOW.getTime() - 60 * DAY)
    const left = async (prefix: string) =>
      (
        (await client.unsafe(
          `select hash from regulations_compiles where hash like '${prefix}%' union all
           select hash from regulations_blobs where hash like 'pdf-${prefix}%' order by hash`
        )) as { hash: string }[]
      ).map((row) => row.hash)
    await client.unsafe(
      `insert into regulations_blobs (hash, content_type, content, created_at)
       select 'pdf-batch-' || n, 'application/pdf', '\\x00', $1::timestamptz from generate_series(1, 5) n`,
      [OLD]
    )
    await client.unsafe(
      `insert into regulations_compiles (hash, ok, pdf_blob, errors, log, duration_ms, created_at)
       select 'batch-' || n, true, 'pdf-batch-' || n, '[]', '', 1, $1::timestamptz + n * interval '1 minute'
       from generate_series(1, 5) n`,
      [OLD]
    )
    const written = await hold("select 1 from regulations_blobs where hash = 'pdf-batch-4' for update")
    const failed = await cleanRegulationsCompiles({ client, signal: live(), now: NOW, batchSize: 1 })
    await written()
    assert.equal(failed?.compiles, null, "the fourth batch timed out waiting for the lock")
    assert.deepEqual(await left("batch-"), ["batch-4", "batch-5", "pdf-batch-4", "pdf-batch-5"])
    const next = await cleanRegulationsCompiles({ client, signal: live(), now: NOW, batchSize: 1 })
    assert.equal(next?.compiles?.deleted, 2)
    assert.deepEqual(await left("batch-"), [])

    // Without a batch size of its own, the compile step takes 200 compiles per statement, not the default 5,000.
    await client.unsafe(
      `insert into regulations_compiles (hash, ok, pdf_blob, errors, log, duration_ms, created_at)
       select 'many-' || n, false, null, '[]', '', 1, $1::timestamptz from generate_series(1, 250) n`,
      [OLD]
    )
    const first = await cleanRegulationsCompiles({ client, signal: live(), now: NOW, maxBatches: 1 })
    assert.deepEqual(first?.compiles, { deleted: 200, batches: 1, complete: false })
    const rest = await cleanRegulationsCompiles({ client, signal: live(), now: NOW })
    assert.deepEqual(rest?.compiles, { deleted: 50, batches: 1, complete: true })
    checked.push("old compiles go oldest first in batches of 200; a failed batch keeps the ones before it done")

    // Two processes clean at once (a rolling deploy): the first is held up in the batch with `twice-1`, the second takes
    // `twice-3`, which has the same PDF. Whichever ends last must see that the other compile is gone and delete the PDF.
    await client.unsafe(
      `insert into regulations_blobs (hash, content_type, content, created_at)
       select 'pdf-twice-' || n, 'application/pdf', '\\x00', $1::timestamptz from generate_series(1, 2) n`,
      [OLD]
    )
    await client.unsafe(
      `insert into regulations_compiles (hash, ok, pdf_blob, errors, log, duration_ms, created_at)
       select 'twice-' || n, true, 'pdf-twice-' || case n when 2 then 2 else 1 end, '[]', '', 1,
         $1::timestamptz + n * interval '1 minute' from generate_series(1, 3) n`,
      [OLD]
    )
    const busy = await hold("select 1 from regulations_blobs where hash = 'pdf-twice-2' for update")
    const both = [cleanRegulationsCompiles({ client, signal: live(), now: NOW, batchSize: 2 })]
    await waitingForLock(1)
    both.push(cleanRegulationsCompiles({ client, signal: live(), now: NOW, batchSize: 2 }))
    await Promise.race([both[1], waitingForLock(2)])
    await busy()
    const deleted = (await Promise.all(both)).map((result) => result?.compiles?.deleted ?? 0)
    assert.equal(deleted[0] + deleted[1], 3)
    assert.deepEqual(await left("twice-"), [])
    checked.push("two cleanups at once leave no PDF behind when each deletes one of the compiles that share it")
  }

  {
    // The count shown before the switch is turned on: what the next complete run deletes, not counting as kept the
    // compiles whose references go first.
    const { cleanRegulationsCompiles } = await import("@/retention")
    const { createDeletions } = await import("@/switches/deletions")
    const count = createDeletions(client, () => NOW)["regulations-compile-cleanup"]
    const clean = (from: CancellableClient = client) =>
      cleanRegulationsCompiles({ client: from, signal: live(), now: NOW, batchSize: 2 })
    const turn = (on: boolean) =>
      client.unsafe(`update common_switches set "on" = ${on} where name = 'regulations-compile-cleanup'`)
    const OLD = new Date(NOW.getTime() - 60 * DAY)
    const RECENT = new Date(NOW.getTime() - 5 * DAY)
    await clean()
    assert.deepEqual(await count(), { count: 0, unit: "preview compiles" })
    const names = ["no-ref", "old-ref", "two-old-refs", "old-and-recent-ref", "shown", "good", "five", "six"]
    for (const name of names)
      await client.unsafe(
        `insert into regulations_compiles (hash, ok, pdf_blob, errors, log, duration_ms, created_at)
         values ($1, false, null, '[]', '', 1, $2)`,
        [`count-${name}`, OLD]
      )
    for (const [draft, name, at] of [
      ["d1", "old-ref", OLD],
      ["d1", "two-old-refs", OLD],
      ["d2", "two-old-refs", OLD],
      ["d1", "old-and-recent-ref", OLD],
      ["d2", "old-and-recent-ref", RECENT],
      ["d1", "shown", OLD],
      ["d2", "good", OLD],
    ] as const)
      await client.unsafe("insert into regulations_compile_refs (draft_id, hash, created_at) values ($1, $2, $3)", [
        draft,
        `count-${name}`,
        at,
      ])
    // `current` and `last-good`, kept until now, go too.
    await client.unsafe("update regulations_draft_compiles set hash = 'count-shown' where draft_id = 'd1'")
    await client.unsafe("update regulations_draft_compiles set last_good_hash = 'count-good' where draft_id = 'd2'")
    const [{ others }] = (await client.unsafe(
      "select count(*)::int as others from regulations_compiles where hash not like 'count-%'"
    )) as [{ others: number }]
    const { count: counted } = await count()
    assert.ok(counted >= 5, `${counted}`)

    await turn(false)
    assert.equal(await clean(), null)
    await client.unsafe("alter table common_switches rename to switches_away")
    assert.equal(await clean(), null)
    await client.unsafe("alter table switches_away rename to common_switches")
    assert.equal((await count()).count, counted)
    checked.push("compiles stay while the switch is off or can't be read")

    // Turned off while the first batch of compiles is deleted.
    await turn(true)
    let compileBatches = 0
    const turnedOff: CancellableClient = {
      begin: async (work) => {
        const result = await client.begin(work)
        const [row] = result as { pdfs?: number }[]
        if (row?.pdfs !== undefined && ++compileBatches === 1) await turn(false)
        return result
      },
    }
    const stopped = await clean(turnedOff)
    assert.equal(stopped?.refs?.complete, true)
    assert.deepEqual(stopped?.compiles, { deleted: 2, batches: 1, complete: false, stopped: true })
    assert.equal((await count()).count, counted - 2)
    checked.push("turning the switch off between two batches of compiles stops the run before the next one")

    await turn(true)
    const rest = await clean()
    assert.deepEqual([rest?.compiles?.complete, rest?.compiles?.deleted], [true, counted - 2])
    const left = (await client.unsafe(
      "select hash from regulations_compiles where hash like 'count-%' order by hash"
    )) as { hash: string }[]
    assert.deepEqual(
      left.map((row) => row.hash),
      ["count-good", "count-old-and-recent-ref", "count-shown"]
    )
    const [{ now: othersLeft }] = (await client.unsafe(
      "select count(*)::int as now from regulations_compiles where hash not like 'count-%'"
    )) as [{ now: number }]
    assert.equal(names.length - left.length + others - othersLeft, counted)
    checked.push("the count equals the compiles the next complete run deletes")
  }

  {
    // The blog's images: what no draft and no version shows, after 7 days.
    const { cleanPostImages } = await import("@/retention")
    const { createDeletions } = await import("@/switches/deletions")
    const count = createDeletions(client, () => NOW)["post-images-cleanup"]
    const removed: string[] = []
    const remove = async (urls: string[]) => void removed.push(...urls)
    const clean = (from: CancellableClient = client) =>
      cleanPostImages({ client: from, signal: live(), now: NOW, batchSize: 2, remove })
    const post = "00000000-0000-4000-8000-000000000001"
    await client.unsafe("insert into web_posts (id, author_sub) values ($1, 'usr_ada')", [post])
    const ids: Record<string, number> = {}
    for (const [name, days] of [
      ["draft", 60],
      ["older-version", 60],
      ["current-version", 60],
      ["recent", 6],
      ["unused-1", 8],
      ["unused-2", 60],
      ["unused-3", 60],
      ["being-saved", 60],
    ] as const) {
      const [row] = (await client.unsafe(
        `insert into web_post_images (post_id, width, height, copies, link_preview_url, uploaded_by_sub, unused_since, created_at)
         values ($1, 700, 350, jsonb_build_array(jsonb_build_object('url', $2 || '-640'), jsonb_build_object('url', $2 || '-700')),
           $2 || '-preview', 'usr_ada', $3, '2026-01-01') returning id`,
        [post, name, new Date(NOW.getTime() - days * DAY)]
      )) as [{ id: number }]
      ids[name] = row.id
    }
    const left = async () =>
      (
        (await client.unsafe("select link_preview_url as url from web_post_images order by id")) as { url: string }[]
      ).map((row) => row.url.replace("-preview", ""))
    const draftShows = (...names: string[]) => `update web_posts set image_ids = '{${names.map((name) => ids[name])}}'`
    await client.unsafe(draftShows("draft"))
    for (const [index, name] of ["older-version", "current-version"].entries())
      await client.unsafe(
        `insert into web_post_versions (post_id, revision, author_name, published_by_sub, tag_ids, created_at, image_ids)
         values ($1, $2, 'Ada', 'usr_ada', '{}', now(), $3::int[])`,
        [post, index + 1, `{${ids[name]}}`]
      )

    // Off until someone turns it on.
    assert.equal(await clean(), null)
    assert.equal((await left()).length, 8)
    assert.deepEqual(await count(), { count: 4, unit: "blog images" })
    await client.unsafe(
      `insert into common_switches (name, "on", changed_by, changed_at) values ('post-images-cleanup', true, 'usr_ada', now())`
    )
    // A draft is being saved with an old image when the cleanup starts: it waits, then finds the image in use.
    const saved = await hold(draftShows("draft", "being-saved"))
    const running = clean()
    await waitingForLock(1)
    await saved()
    const run = await running
    assert.deepEqual([run?.deleted, run?.complete], [3, true])
    assert.deepEqual(await left(), ["draft", "older-version", "current-version", "recent", "being-saved"])
    assert.deepEqual(
      removed.sort(),
      ["unused-1", "unused-2", "unused-3"].flatMap((name) => ["640", "700", "preview"].map((end) => `${name}-${end}`))
    )
    assert.equal((await count()).count, 0)
    checked.push("blog images go with their files, except recent ones and those a draft or any version shows")

    // No file goes when its row stays.
    await client.unsafe(draftShows("draft"))
    removed.length = 0
    const failing: CancellableClient = {
      begin: (work) =>
        client.begin(async (tx) => {
          await work(tx)
          throw new Error("commit failed")
        }),
    }
    await clean(failing).catch(() => null)
    assert.deepEqual(removed, [])
    assert.ok((await left()).includes("being-saved"))
    checked.push("a batch of blog images that isn't committed deletes no file")
  }

  {
    const { cleanPostPreviewLinks } = await import("@/retention")
    await client.unsafe(
      `insert into web_post_preview_links (token_hash, post_id, expires_at)
       select name, (select id from web_posts limit 1), $1::timestamptz + age from (values
         ('expired-long-ago', interval '-1 year'), ('expired', interval '-1 second'), ('works', interval '1 second')
       ) as links (name, age)`,
      [NOW.toISOString()]
    )
    const run = await cleanPostPreviewLinks({ client, signal: new AbortController().signal, now: NOW, batchSize: 1 })
    assert.equal(run?.deleted, 2)
    const left = (await client.unsafe("select token_hash from web_post_preview_links")) as { token_hash: string }[]
    assert.deepEqual(
      left.map((row) => row.token_hash),
      ["works"]
    )
    checked.push("expired links to blog drafts go")
  }

  console.log(JSON.stringify({ checked }))
} finally {
  await closeBackend?.()
  await client.close()
  await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`)
  await admin.close()
}
