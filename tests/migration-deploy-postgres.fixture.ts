import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { SQL } from "bun"
import { drizzle } from "drizzle-orm/bun-sql"
import { migrate } from "drizzle-orm/bun-sql/migrator"
import {
  checkSchemaCompatibility,
  type DatabaseConnection,
  MIGRATION_LOCK_KEY,
  type MigrationReport,
  readMigrations,
  runMigrations,
  SchemaIncompatibleError,
} from "@/db/migrator"
import { ONLINE_INDEXES } from "@/db/online-indexes"
import { type MigrationDatabase, withMigrationDatabase } from "./fixtures/migration-postgres"

// The pre-deploy migration (src/db/migrator.ts, src/db/online-index-builder.ts) against disposable databases: fresh
// install, upgrade from the previous release, the advisory lock, the migration session's timeouts, the batch's lock
// budget and retries, and every branch of the online index pre-step.

const checked: string[] = []
const measured: Record<string, unknown> = {}
const AUTHOR_INDEX = ONLINE_INDEXES.find(({ name }) => name === "tg_messages_author_timestamp_idx")
const AUDIT_INDEX = ONLINE_INDEXES.find(({ name }) => name === "tg_audit_log_target_type_idx")
assert.ok(AUTHOR_INDEX && AUDIT_INDEX)
const FIRST_ONLINE = AUTHOR_INDEX.migration // 0074: the previous release (main) stops just before it.
const AUTHOR_DEFINITION = `CREATE INDEX ${AUTHOR_INDEX.name} ON public.tg_messages USING btree (author_id, "timestamp" DESC)`
const AUDIT_DEFINITION = `CREATE INDEX ${AUDIT_INDEX.name} ON public.tg_audit_log USING btree (target_id, type)`
const fast = { retryDelayMs: 100, progressIntervalMs: 50 }
const temporary: string[] = []

const errorOf = async (promise: Promise<unknown>) => {
  try {
    await promise
  } catch (error) {
    return error as Error & { errno?: string }
  }
  assert.fail("expected a rejection")
}

const drizzleMigrate = async (connection: DatabaseConnection, folder: string) => {
  const db = drizzle({ connection: { ...connection, ssl: false } })
  try {
    await migrate(db, { migrationsFolder: folder })
  } finally {
    await db.$client.close()
  }
}

const recorded = async (db: MigrationDatabase) =>
  (await db.sql.unsafe(`SELECT hash, created_at::text FROM drizzle.__drizzle_migrations ORDER BY id`)).map(
    (row: { hash: string; created_at: string }) => `${row.created_at}:${row.hash}`
  )

const indexState = async (db: MigrationDatabase, name: string) => {
  const [row] = await db.sql.unsafe(
    `SELECT c.oid::bigint AS oid, i.indisvalid AS valid, i.indisready AS ready, pg_get_indexdef(c.oid) AS definition
       FROM pg_class c JOIN pg_index i ON i.indexrelid = c.oid WHERE c.oid = to_regclass($1)`,
    [name]
  )
  return row ? { oid: Number(row.oid), valid: row.valid, ready: row.ready, definition: row.definition } : null
}

const columnExists = async (db: MigrationDatabase, table: string, column: string) =>
  (
    await db.sql.unsafe(`SELECT 1 FROM information_schema.columns WHERE table_name = $1 AND column_name = $2`, [
      table,
      column,
    ])
  ).length > 0

/** The previous release's database, with Telegram messages and moderation records. */
const populated = async (label: string, body: (db: MigrationDatabase) => Promise<void>) =>
  withMigrationDatabase(label, async (db) => {
    await db.migrateBefore(FIRST_ONLINE)
    await db.sql.unsafe(`
      INSERT INTO tg_messages (chat_id, message_id, author_id, "timestamp", message)
        SELECT -1000000000000 - (1 + n % 50), n, 1 + n % 500, timestamptz '2026-12-01' + n * interval '1 second', 'x'
          FROM generate_series(1, 20000) n;
      INSERT INTO tg_audit_log (target_id, group_id, type, until)
        SELECT 1 + n % 700, -1000000000000 - n % 50, (ARRAY['ban','unban','mute','unmute','kick'])[1 + n % 5], NULL
          FROM generate_series(1, 5000) n;
      ANALYZE tg_messages; ANALYZE tg_audit_log;`)
    await body(db)
  })

/** A one-connection client of the database. */
const session = ({ connection }: MigrationDatabase) =>
  new SQL({
    hostname: connection.host,
    port: connection.port,
    username: connection.user,
    password: connection.password,
    database: connection.database,
    max: 1,
  })

/** A session holding an uncommitted insert into tg_messages: concurrent index builds wait for it. */
const openWriter = async (db: MigrationDatabase) => {
  const writer = session(db)
  await writer.unsafe("BEGIN")
  await writer.unsafe(
    `INSERT INTO tg_messages (chat_id, message_id, author_id, "timestamp", message) VALUES (-1, 1, 1, now(), 'x')`
  )
  const [{ pid }] = await writer.unsafe("SELECT pg_backend_pid() AS pid")
  return {
    pid: Number(pid),
    end: async (how: "COMMIT" | "ROLLBACK" = "ROLLBACK") => {
      await writer.unsafe(how)
      await writer.close()
    },
  }
}

// 1. Fresh install: the runner records exactly what drizzle-orm's migrate() records, and creates the online indexes
// through their migrations (no table yet, so the pre-step skips them).
await withMigrationDatabase("deploy_fresh", async (viaRunner) => {
  await withMigrationDatabase("deploy_fresh_drizzle", async (viaDrizzle) => {
    const report = await runMigrations(viaRunner.connection)
    await viaDrizzle.migrateAll()
    const journal = readMigrations()
    assert.equal(report.applied.length, journal.length)
    assert.deepEqual(
      report.applied,
      journal.map(({ tag }) => tag)
    )
    assert.equal(report.attempts, 1)
    assert.deepEqual(
      report.indexes.map(({ name, outcome }) => `${name}:${outcome}`),
      ONLINE_INDEXES.map(({ name }) => `${name}:skipped`)
    )
    assert.deepEqual(await recorded(viaRunner), await recorded(viaDrizzle))
    assert.equal(report.compatibility.compatible, true)
    for (const [name, definition] of [
      [AUTHOR_INDEX.name, AUTHOR_DEFINITION],
      [AUDIT_INDEX.name, AUDIT_DEFINITION],
    ]) {
      const state = await indexState(viaRunner, name)
      assert.deepEqual(state && [state.definition, state.valid, state.ready], [definition, true, true])
    }
    // Interchangeable: drizzle's own migrate() and a second run find nothing to do.
    await drizzleMigrate(viaRunner.connection, "drizzle")
    const again = await runMigrations(viaRunner.connection)
    assert.deepEqual([again.applied, again.attempts, again.indexes], [[], 0, []])
    assert.deepEqual(await recorded(viaRunner), await recorded(viaDrizzle))
    measured.freshInstallMs = report.durationMs
    checked.push("fresh install: same bookkeeping as drizzle's migrate(), online indexes created by their migrations")
  })
})

// 2. Upgrade from the previous release: the pre-step builds both indexes concurrently, the migrations adopt them.
await populated("deploy_upgrade", async (db) => {
  const prebuilt = await runMigrations(db.connection, { indexesOnly: true, indexBuild: fast })
  assert.deepEqual(prebuilt.applied, [])
  assert.deepEqual(
    prebuilt.indexes.map(({ name, outcome, attempts }) => `${name}:${outcome}:${attempts}`),
    [`${AUTHOR_INDEX.name}:built:1`, `${AUDIT_INDEX.name}:built:1`]
  )
  assert.equal(prebuilt.compatibility.compatible, false)
  assert.equal(prebuilt.compatibility.pending[0], FIRST_ONLINE)
  const author = await indexState(db, AUTHOR_INDEX.name)
  const audit = await indexState(db, AUDIT_INDEX.name)
  assert.deepEqual(author && [author.definition, author.valid, author.ready], [AUTHOR_DEFINITION, true, true])
  assert.deepEqual(audit && [audit.definition, audit.valid, audit.ready], [AUDIT_DEFINITION, true, true])
  assert.equal(await columnExists(db, "web_association_mail", "state"), false)

  const report = await runMigrations(db.connection, { indexBuild: fast })
  assert.deepEqual(
    report.indexes.map(({ name, outcome }) => `${name}:${outcome}`),
    [`${AUTHOR_INDEX.name}:kept`, `${AUDIT_INDEX.name}:kept`]
  )
  assert.equal(report.applied[0], FIRST_ONLINE)
  // Every migration after it, the latest included: later ones keep coming after the online indexes'.
  assert.ok(report.applied.includes(AUDIT_INDEX.migration))
  assert.equal(report.applied.at(-1), readMigrations().at(-1)?.tag)
  assert.equal(report.compatibility.compatible, true)
  // The migrations kept the pre-built indexes (same oid), and the rest of the upgrade happened.
  assert.equal((await indexState(db, AUTHOR_INDEX.name))?.oid, author?.oid)
  assert.equal((await indexState(db, AUDIT_INDEX.name))?.oid, audit?.oid)
  assert.equal(await columnExists(db, "web_association_mail", "state"), true)
  const tracked = await db.sql.unsafe(
    `SELECT index_name || ':' || outcome AS row FROM drizzle.__online_index_builds ORDER BY id`
  )
  assert.deepEqual(
    tracked.map(({ row }: { row: string }) => row),
    [`${AUTHOR_INDEX.name}:built`, `${AUDIT_INDEX.name}:built`, `${AUTHOR_INDEX.name}:kept`, `${AUDIT_INDEX.name}:kept`]
  )
  measured.upgradeBuildMs = prebuilt.indexes.map(({ name, durationMs }) => ({ name, durationMs }))
  checked.push("upgrade: indexes built concurrently first, kept by their migrations, outcomes tracked")
})

// 3. The migration session's timeouts reach every migration, and only the runner's own session. 0019 runs
// SET LOCAL statement_timeout = '5s' and lock_timeout = '500ms'; under drizzle's single transaction they reach every
// later migration of a fresh install.
const probeFolder = async (db: MigrationDatabase) => {
  const folder = await db.folderBefore("0020_idp_state")
  const journalPath = join(folder, "meta", "_journal.json")
  const journal = JSON.parse(await readFile(journalPath, "utf8"))
  const last = journal.entries.at(-1)
  assert.match(last.tag, /^0019_/)
  journal.entries.push({ ...last, idx: last.idx + 1, when: last.when + 1, tag: "0020_probe" })
  await writeFile(journalPath, JSON.stringify(journal))
  await writeFile(
    join(folder, "0020_probe.sql"),
    `CREATE TABLE migration_probe AS SELECT current_setting('statement_timeout') AS statement_timeout,
       current_setting('lock_timeout') AS lock_timeout, current_setting('application_name') AS application_name,
       current_setting('client_connection_check_interval') AS client_check;`
  )
  return folder
}
await withMigrationDatabase("deploy_timeouts_drizzle", async (db) => {
  await drizzleMigrate(db.connection, await probeFolder(db))
  const [probe] = await db.sql.unsafe("SELECT statement_timeout, lock_timeout FROM migration_probe")
  assert.deepEqual({ ...probe }, { statement_timeout: "5s", lock_timeout: "500ms" })
})
await withMigrationDatabase("deploy_timeouts_runner", async (db) => {
  await runMigrations(db.connection, { migrationsFolder: await probeFolder(db) })
  const [probe] = await db.sql.unsafe(
    "SELECT statement_timeout, lock_timeout, application_name, client_check FROM migration_probe"
  )
  assert.deepEqual(
    { ...probe },
    { statement_timeout: "15min", lock_timeout: "5s", application_name: "backend-migrate", client_check: "5s" }
  )
  const [api] = await db.sql.unsafe(
    "SELECT current_setting('statement_timeout') AS statement_timeout, current_setting('lock_timeout') AS lock_timeout"
  )
  assert.deepEqual({ ...api }, { statement_timeout: "0", lock_timeout: "0" })
  checked.push("migration session timeouts: restored after 0019's SET LOCAL, never on other sessions")
})

// The failure seen under load, reduced: a migration's SET LOCAL cancelling a later, slower migration.
const slowFolder = await mkdtemp(join(tmpdir(), "deploy-slow-"))
temporary.push(slowFolder)
await mkdir(join(slowFolder, "meta"))
await writeFile(
  join(slowFolder, "meta", "_journal.json"),
  JSON.stringify({
    version: "7",
    dialect: "postgresql",
    entries: [
      { idx: 0, version: "7", when: 1000, tag: "0000_budget", breakpoints: true },
      { idx: 1, version: "7", when: 2000, tag: "0001_slow", breakpoints: true },
    ],
  })
)
await writeFile(join(slowFolder, "0000_budget.sql"), "SET LOCAL statement_timeout = '300ms';")
await writeFile(join(slowFolder, "0001_slow.sql"), "CREATE TABLE slow_table AS SELECT 1 AS n FROM pg_sleep(0.6);")
await withMigrationDatabase("deploy_slow", async (db) => {
  const error = await errorOf(drizzleMigrate(db.connection, slowFolder))
  assert.match(`${error.message} ${(error.cause as Error | undefined)?.message ?? ""}`, /statement timeout/)
  const report = await runMigrations(db.connection, { migrationsFolder: slowFolder })
  assert.deepEqual(report.applied, ["0000_budget", "0001_slow"])
  assert.equal((await db.sql.unsafe("SELECT count(*)::int AS n FROM slow_table"))[0].n, 1)
  checked.push("a migration's SET LOCAL statement_timeout no longer cancels a later migration")
})

// 4. The advisory lock: concurrent runners migrate once; a runner gives up after its lock wait.
await withMigrationDatabase("deploy_lock", async (db) => {
  const reports = await Promise.all([runMigrations(db.connection), runMigrations(db.connection)])
  const counts = reports.map(({ applied }) => applied.length).sort((a, b) => a - b)
  assert.deepEqual(counts, [0, readMigrations().length])
  const [{ rows, distinct }] = await db.sql.unsafe(
    "SELECT count(*)::int AS rows, count(DISTINCT created_at)::int AS distinct FROM drizzle.__drizzle_migrations"
  )
  assert.deepEqual([rows, distinct], [readMigrations().length, readMigrations().length])
  assert.ok(reports.some(({ lockWaitMs }) => lockWaitMs > 0))

  const holder = session(db)
  await holder.unsafe(`SELECT pg_advisory_lock(${MIGRATION_LOCK_KEY})`)
  const [{ pid }] = await holder.unsafe("SELECT pg_backend_pid() AS pid")
  const error = (await errorOf(runMigrations(db.connection, { lockWaitMs: 400 }))) as Error & { holders?: unknown[] }
  assert.equal(error.name, "MigrationLockTimeoutError")
  assert.deepEqual(
    error.holders?.map((row) => Number((row as { pid: number }).pid)),
    [Number(pid)]
  )
  await holder.close()
  checked.push("advisory lock: two concurrent runners migrate once; a held lock times the runner out")
})

// 5. The batch's lock budget: a busy table fails the attempt, the batch rolls back whole and is retried.
await withMigrationDatabase("deploy_batch_retry", async (db) => {
  const next = "0075_association_mail_state"
  await db.migrateBefore(next)
  const before = await recorded(db)
  const hold = async () => {
    const holder = session(db)
    await holder.unsafe("BEGIN")
    await holder.unsafe("LOCK TABLE web_association_mail IN ACCESS SHARE MODE")
    return holder
  }
  const options = { onlineIndexes: [], session: { lockTimeout: "200ms" }, retryDelayMs: 100 }

  let holder = await hold()
  const error = await errorOf(runMigrations(db.connection, { ...options, attempts: 2 }))
  assert.equal(error.errno, "55P03")
  await holder.close()
  // A failed upgrade leaves the previous release's schema: nothing recorded, no new column.
  assert.deepEqual(await recorded(db), before)
  assert.equal(await columnExists(db, "web_association_mail", "state"), false)

  holder = await hold()
  setTimeout(() => void holder.unsafe("ROLLBACK").then(() => holder.close()), 600)
  const report: MigrationReport = await runMigrations(db.connection, { ...options, attempts: 6 })
  assert.ok(report.attempts >= 2, `attempts: ${report.attempts}`)
  assert.equal(report.applied[0], next)
  assert.equal(await columnExists(db, "web_association_mail", "state"), true)
  measured.batchAttempts = report.attempts
  checked.push("migration lock budget: a busy table rolls the batch back whole; it is retried until it fits")
})

// 6. The pre-step refuses an index of the same name it does not own, and never touches it.
await populated("deploy_unexpected", async (db) => {
  await db.sql.unsafe(`CREATE INDEX ${AUTHOR_INDEX.name} ON tg_messages (author_id)`)
  const foreign = await indexState(db, AUTHOR_INDEX.name)
  const before = await recorded(db)
  const error = await errorOf(runMigrations(db.connection, { indexBuild: fast }))
  assert.equal(error.name, "UnexpectedIndexError")
  assert.match(error.message, /refusing to touch it/)
  assert.deepEqual(await indexState(db, AUTHOR_INDEX.name), foreign)
  assert.deepEqual(await recorded(db), before)

  await db.sql.unsafe(`DROP INDEX ${AUTHOR_INDEX.name}; CREATE INDEX ${AUTHOR_INDEX.name} ON tg_users (user_id)`)
  assert.equal((await errorOf(runMigrations(db.connection, { indexBuild: fast }))).name, "UnexpectedIndexError")
  checked.push("pre-step refuses a same-name index with another definition or on another table")
})

// 7. An invalid index left by an interrupted build is dropped on its own, then built again.
await populated("deploy_invalid", async (db) => {
  const writer = await openWriter(db)
  const builder = session(db)
  await builder.unsafe("SET lock_timeout = '300ms'")
  const failed = await errorOf(
    builder.unsafe(`CREATE INDEX CONCURRENTLY ${AUTHOR_INDEX.name} ON tg_messages USING ${AUTHOR_INDEX.using}`)
  )
  assert.equal(failed.errno, "55P03")
  await builder.close()
  await writer.end("COMMIT")
  const invalid = await indexState(db, AUTHOR_INDEX.name)
  assert.deepEqual(invalid && [invalid.definition, invalid.valid], [AUTHOR_DEFINITION, false])

  const report = await runMigrations(db.connection, { indexBuild: fast })
  const [author] = report.indexes
  assert.deepEqual([author.name, author.outcome, author.cleaned, author.attempts], [AUTHOR_INDEX.name, "built", 1, 1])
  const rebuilt = await indexState(db, AUTHOR_INDEX.name)
  assert.ok(rebuilt?.valid && rebuilt.ready && rebuilt.oid !== invalid?.oid)
  assert.equal(report.compatibility.compatible, true)
  checked.push("pre-step drops an invalid build (DROP INDEX CONCURRENTLY) and builds it again")
})

// 8. The build's lock budget: a long transaction fails the attempt; its invalid index is dropped and the build
// retried, with progress showing whom it waits for. Out of attempts, it leaves no invalid index and migrates nothing.
await populated("deploy_index_retry", async (db) => {
  let writer = await openWriter(db)
  const blockerPid = writer.pid
  setTimeout(() => void writer.end("COMMIT"), 900)
  const report = await runMigrations(db.connection, {
    indexBuild: { ...fast, lockTimeout: "300ms", attempts: 8, retryDelayMs: 150 },
  })
  const [author] = report.indexes
  assert.equal(author.outcome, "built")
  assert.ok(author.attempts >= 2 && author.cleaned >= 1, JSON.stringify(author))
  const waits = author.progress.filter(({ phase }) => phase.startsWith("waiting for"))
  assert.ok(
    waits.some(({ waitingFor }) => waitingFor?.pid === blockerPid),
    JSON.stringify(author.progress)
  )
  assert.equal(report.compatibility.compatible, true)
  measured.indexRetry = {
    attempts: author.attempts,
    cleaned: author.cleaned,
    phases: [...new Set(author.progress.map(({ phase }) => phase))],
  }

  await withMigrationDatabase("deploy_index_exhausted", async (other) => {
    await other.migrateBefore(FIRST_ONLINE)
    writer = await openWriter(other)
    const before = await recorded(other)
    const error = await errorOf(
      runMigrations(other.connection, { indexBuild: { ...fast, lockTimeout: "200ms", attempts: 2 } })
    )
    assert.equal(error.errno, "55P03")
    // Out of attempts: nothing migrated. While the long transaction lasts even the cleanup cannot drop the invalid
    // index (DROP INDEX CONCURRENTLY waits for it too); the next run drops it first.
    assert.deepEqual(await recorded(other), before)
    const left = await indexState(other, AUTHOR_INDEX.name)
    assert.ok(left === null || !left.valid)
    await writer.end()
    const retried = await runMigrations(other.connection, { indexBuild: fast })
    assert.deepEqual(
      [retried.indexes[0].outcome, retried.indexes[0].cleaned, retried.compatibility.compatible],
      ["built", left === null ? 0 : 1, true]
    )
    const outcomes = await other.sql.unsafe(
      `SELECT outcome FROM drizzle.__online_index_builds WHERE index_name = $1 ORDER BY id`,
      [AUTHOR_INDEX.name]
    )
    const sequence = outcomes.map(({ outcome }: { outcome: string }) => outcome)
    assert.deepEqual([sequence[0], sequence.at(-1)], ["failed", "built"])
    measured.exhausted = sequence
  })
  checked.push("index lock budget: retried with cleanup and progress; exhausted, it migrates nothing")
})

// 9. A build of the same index running in another session is refused, then kept once it finishes.
await populated("deploy_in_progress", async (db) => {
  const writer = await openWriter(db)
  const other = session(db)
  // Bun runs a query once something awaits it: `then` starts the other build now.
  const building = other
    .unsafe(`CREATE INDEX CONCURRENTLY ${AUTHOR_INDEX.name} ON tg_messages USING ${AUTHOR_INDEX.using}`)
    .then(() => "built")
  for (let tries = 0; ; tries++) {
    const [row] = await db.sql.unsafe(
      "SELECT count(*)::int AS n FROM pg_stat_progress_create_index WHERE index_relid = to_regclass($1)",
      [AUTHOR_INDEX.name]
    )
    if (row.n > 0) break
    assert.ok(tries < 100, "the other build started")
    await Bun.sleep(50)
  }
  const error = await errorOf(runMigrations(db.connection, { indexBuild: fast }))
  assert.equal(error.name, "IndexBuildInProgressError")
  await writer.end("COMMIT")
  await building
  await other.close()
  const report = await runMigrations(db.connection, { indexBuild: fast })
  assert.equal(report.indexes[0].outcome, "kept")
  assert.equal(report.compatibility.compatible, true)
  checked.push("pre-step refuses an index another session is building, then keeps it")
})

// 10. The startup check: read-only, fails on a database behind this build, passes on one ahead of it.
await withMigrationDatabase("deploy_check", async (db) => {
  const client = session(db)
  const empty = await checkSchemaCompatibility(client)
  assert.deepEqual([empty.compatible, empty.database, empty.pending.length], [false, null, readMigrations().length])
  assert.equal((await db.sql.unsafe("SELECT to_regnamespace('drizzle') AS s"))[0].s, null)

  await db.migrateBefore(AUDIT_INDEX.migration)
  const tags = readMigrations().map(({ tag }) => tag)
  const before = await recorded(db)
  const behind = await checkSchemaCompatibility(client)
  assert.deepEqual(
    [behind.compatible, behind.pending, behind.database?.tag],
    [false, tags.slice(tags.indexOf(AUDIT_INDEX.migration)), "0076_group_search_prepared"]
  )
  const { assertSchemaCompatible } = await import("@/db/migrator")
  const error = await errorOf(assertSchemaCompatible(client))
  assert.ok(error instanceof SchemaIncompatibleError)
  assert.match(error.message, /0077_tg_audit_log_target_type/)
  assert.deepEqual(await recorded(db), before)

  await db.migrateAll()
  const ahead = await checkSchemaCompatibility(client, readMigrations(await db.folderBefore(AUDIT_INDEX.migration)))
  assert.deepEqual([ahead.compatible, ahead.ahead, ahead.database?.tag], [true, true, null])
  assert.equal((await checkSchemaCompatibility(client)).compatible, true)
  await client.close()
  checked.push("startup check: read-only; behind fails, current and ahead pass")
})

await Promise.all(temporary.map((folder) => rm(folder, { recursive: true, force: true })))
console.log(JSON.stringify({ checked, measured }))
