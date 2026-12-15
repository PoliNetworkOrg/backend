/**
 * Rehearses the pre-deploy migration (src/db/deploy.ts) on a populated, disposable database at the previous release's
 * schema, with writers inserting into tg_messages and tg_audit_log all along, and compares it with the old path:
 * Drizzle's migrate(), whose plain CREATE INDEX holds a SHARE lock on the table until the batch commits.
 *
 *   bun --no-env-file scripts/rehearse-migration-deploy.ts --port <port> [--host 127.0.0.1] [--user seed_test]
 *     [--password seed_test] [--messages 500000] [--audit 300000] [--writers 4]
 *
 * It creates its own databases (rehearsal_<pid>_*) on that server, fills them with synthetic rows only, and drops them
 * at the end. Use a disposable server, never production. Prints a JSON summary on the last line.
 */
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseArgs } from "node:util"
import { SQL } from "bun"
import { desc, eq } from "drizzle-orm"
import { drizzle } from "drizzle-orm/bun-sql"
import { migrate } from "drizzle-orm/bun-sql/migrator"
import { alias, QueryBuilder } from "drizzle-orm/pg-core"
import { type DatabaseConnection, type MigrationLog, runMigrations } from "@/db/migrator"
import { auditLog } from "@/db/schema/tg/audit-log"
import { groups } from "@/db/schema/tg/groups"
import { users } from "@/db/schema/tg/users"
import { endedMeasures } from "@/utils/audit-log"

const { values: args } = parseArgs({
  options: {
    host: { type: "string", default: "127.0.0.1" },
    port: { type: "string" },
    user: { type: "string", default: "seed_test" },
    password: { type: "string", default: "seed_test" },
    messages: { type: "string", default: "500000" },
    audit: { type: "string", default: "300000" },
    writers: { type: "string", default: "4" },
  },
})
if (!args.port) throw new Error("--port is required")
const MESSAGES = Number(args.messages)
const AUDIT = Number(args.audit)
const WRITERS = Number(args.writers)
const FIRST_NEW = "0074_tg_messages_author_timestamp"
const prefix = `rehearsal_${process.pid}`
const connectionOf = (database: string): DatabaseConnection => ({
  host: args.host,
  port: Number(args.port),
  user: args.user,
  password: args.password,
  database,
})
const clientOf = (database: string, max = 1) =>
  new SQL({ hostname: args.host, port: Number(args.port), username: args.user, password: args.password, database, max })
const say = (message: string) => console.error(`[rehearsal] ${message}`)
const quiet: MigrationLog = { info: () => {}, warn: (details, message) => say(`${message} ${JSON.stringify(details)}`) }

const admin = clientOf("postgres")
const created: string[] = []
const folders: string[] = []
const summary: Record<string, unknown> = { messages: MESSAGES, audit: AUDIT, writers: WRITERS }

/** drizzle/ with its journal cut before `tag`: the previous release's migrations. */
async function folderBefore(tag: string) {
  const folder = await mkdtemp(join(tmpdir(), "rehearsal-"))
  folders.push(folder)
  await cp("drizzle", folder, { recursive: true })
  const journalPath = join(folder, "meta", "_journal.json")
  const journal = JSON.parse(await readFile(journalPath, "utf8"))
  const at = journal.entries.findIndex((entry: { tag: string }) => entry.tag === tag)
  await writeFile(journalPath, JSON.stringify({ ...journal, entries: journal.entries.slice(0, at) }))
  return folder
}

async function createDatabase(suffix: string, template?: string) {
  const name = `${prefix}_${suffix}`
  await admin.unsafe(`CREATE DATABASE ${name}${template ? ` TEMPLATE ${template}` : ""}`)
  created.push(name)
  return name
}

async function timed<T>(body: () => Promise<T>) {
  const started = performance.now()
  const result = await body()
  return { result, ms: Math.round(performance.now() - started) }
}

const READ_TIMEOUT_MS = 60_000

/** Execution time and buffers of `query` (after `warm` unmeasured runs), or the timeout it hit. */
async function explain(client: SQL, query: { sql: string; params: unknown[] }, warm: number) {
  try {
    for (let run = 0; run < warm; run++) await client.unsafe(query.sql, query.params as never[])
    const [row] = await client.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query.sql}`, query.params as never[])
    const [plan] = typeof row["QUERY PLAN"] === "string" ? JSON.parse(row["QUERY PLAN"]) : row["QUERY PLAN"]
    return {
      ms: Number(plan["Execution Time"].toFixed(2)),
      buffers: (plan.Plan["Shared Hit Blocks"] ?? 0) + (plan.Plan["Shared Read Blocks"] ?? 0),
      rows: plan.Plan["Actual Rows"],
    }
  } catch (error) {
    if ((error as { errno?: string }).errno !== "57014") throw error
    return { timedOutAfterMs: READ_TIMEOUT_MS }
  }
}

/** The audit-log reads lane A6 measured: the retention sweep's selection and one target's history. */
async function auditReads(database: string, target: number) {
  const client = clientOf(database)
  try {
    await client.unsafe(`SET statement_timeout = ${READ_TIMEOUT_MS}`)
    const sweep = new QueryBuilder().select({ id: auditLog.id }).from(auditLog).where(endedMeasures(new Date())).toSQL()
    const admins = alias(users, "admin")
    const history = new QueryBuilder()
      .select()
      .from(auditLog)
      .where(eq(auditLog.targetId, target))
      .leftJoin(groups, eq(auditLog.groupId, groups.telegramId))
      .leftJoin(admins, eq(auditLog.actorTgId, admins.userId))
      .orderBy(desc(auditLog.createdAt))
      .toSQL()
    return { retentionSweep: await explain(client, sweep, 0), moderationHistory: await explain(client, history, 2) }
  } finally {
    await client.close()
  }
}

type Write = { at: number; ms: number; table: string }

/** Writers inserting like the bot: batches of 10 messages, and a moderation record every fifth batch. */
function startWriters(database: string) {
  const client = clientOf(database, WRITERS)
  const writes: Write[] = []
  let stopped = false
  let next = 50_000_000
  const loops = Array.from({ length: WRITERS }, async () => {
    for (let round = 0; !stopped; round++) {
      const first = next
      next += 10
      let at = performance.now()
      await client.unsafe(
        `INSERT INTO tg_messages (chat_id, message_id, author_id, "timestamp", message)
           SELECT -1000000000000 - (1 + n % 2000), n, 1 + n % 50000, now(), 'live ' || n
             FROM generate_series($1::bigint, $1::bigint + 9) n
           ON CONFLICT DO NOTHING`,
        [first]
      )
      writes.push({ at, ms: performance.now() - at, table: "tg_messages" })
      if (round % 5 === 0) {
        at = performance.now()
        await client.unsafe(
          `INSERT INTO tg_audit_log (target_id, group_id, type, until, basis) VALUES ($1, -1000000000001, 'mute', now() + interval '1 day', 'automatic')`,
          [1 + (first % 100_000)]
        )
        writes.push({ at, ms: performance.now() - at, table: "tg_audit_log" })
      }
    }
  })
  return async () => {
    stopped = true
    await Promise.all(loops)
    await client.close()
    return writes
  }
}

const percentile = (sorted: number[], p: number) =>
  sorted.length ? Number(sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))].toFixed(1)) : null

/** Write latency while [from, to] ran, against the second before it. */
function writeStats(writes: Write[], from: number, to: number) {
  const describe = (selected: Write[], seconds: number) => {
    const latencies = selected.map(({ ms }) => ms).sort((a, b) => a - b)
    return {
      writes: selected.length,
      perSecond: Math.round(selected.length / seconds),
      p50ms: percentile(latencies, 0.5),
      p99ms: percentile(latencies, 0.99),
      maxMs: latencies.length ? Number(latencies.at(-1)?.toFixed(1)) : null,
    }
  }
  const during = writes.filter(({ at, ms }) => at + ms >= from && at <= to)
  const baseline = writes.filter(({ at }) => at >= from - 2000 && at < from)
  // The longest stretch with no write completing, per table: how long writers stood blocked.
  const stall = (table: string) => {
    const ends = writes
      .filter((write) => write.table === table)
      .map(({ at, ms }) => at + ms)
      .filter((end) => end >= from && end <= to + 5000)
      .sort((a, b) => a - b)
    let longest = 0
    for (let at = 1; at < ends.length; at++) longest = Math.max(longest, ends[at] - ends[at - 1])
    return Math.round(longest)
  }
  return {
    windowMs: Math.round(to - from),
    baseline: describe(baseline, 2),
    during: describe(during, Math.max(0.001, (to - from) / 1000)),
    longestStallMs: { tg_messages: stall("tg_messages"), tg_audit_log: stall("tg_audit_log") },
  }
}

try {
  // 1. The previous release's database, populated.
  const base = await createDatabase("base")
  const previous = await folderBefore(FIRST_NEW)
  await runMigrations(connectionOf(base), { migrationsFolder: previous, onlineIndexes: [], log: quiet })
  say(`populating ${MESSAGES} messages and ${AUDIT} moderation records`)
  const filled = await timed(async () => {
    const client = clientOf(base)
    await client.unsafe(`
      INSERT INTO tg_groups (telegram_id, title) SELECT -1000000000000 - g, 'Group ' || g FROM generate_series(1, 2000) g;
      INSERT INTO tg_messages (chat_id, message_id, author_id, "timestamp", message)
        SELECT -1000000000000 - (1 + (n * 7919) % 2000), n, 1 + (n * 104729) % 50000,
               now() - interval '30 days' + n * (interval '30 days' / ${MESSAGES}),
               encode(sha256(n::text::bytea), 'base64') || repeat('x', (n % 23)::int * 10)
          FROM generate_series(1::bigint, ${MESSAGES}) n;
      INSERT INTO tg_audit_log (target_id, group_id, type, until, created_at, basis)
        SELECT 1 + (n * 7919) % 100000,
               CASE WHEN t IN ('ban_all', 'unban_all') THEN NULL ELSE -1000000000000 - (1 + n % 2000) END,
               t,
               CASE WHEN t IN ('ban', 'mute') AND n % 4 <> 0 THEN created + (1 + n % 60)::int * interval '1 day' END,
               created, 'legacy'
          FROM (SELECT n,
                       (ARRAY['ban','ban','mute','mute','unban','unmute','kick','kick','ban_all','unban_all'])[1 + n % 10] AS t,
                       now() - interval '3 years' + n * (interval '3 years' / ${AUDIT}) AS created
                  FROM generate_series(1::bigint, ${AUDIT}) n) s;`)
    await client.unsafe("VACUUM ANALYZE tg_messages")
    await client.unsafe("VACUUM ANALYZE tg_audit_log")
    await client.unsafe("VACUUM ANALYZE tg_groups")
    const [{ size }] = await client.unsafe("SELECT pg_size_pretty(pg_total_relation_size('tg_messages')) AS size")
    const [{ target }] = await client.unsafe(
      "SELECT target_id AS target FROM tg_audit_log GROUP BY target_id ORDER BY count(*) DESC LIMIT 1"
    )
    await client.close()
    return { size, target: Number(target) }
  })
  summary.populateMs = filled.ms
  summary.tgMessagesSize = filled.result.size

  // 2. Lane A6's reads, before the audit index.
  say("measuring the audit-log reads without the index")
  summary.auditReadsBefore = await auditReads(base, filled.result.target)

  // 3. Two identical clones: one migrated by the pre-deploy runner, one by the old path.
  const online = await createDatabase("online", base)
  const plain = await createDatabase("plain", base)

  say("pre-deploy runner (online indexes, then the batch) with writers running")
  {
    const stop = startWriters(online)
    await Bun.sleep(2500)
    const from = performance.now()
    const report = await runMigrations(connectionOf(online), {
      indexBuild: { progressIntervalMs: 100 },
      log: quiet,
      applicationName: "rehearsal-deploy",
    })
    const to = performance.now()
    await Bun.sleep(1000)
    const writes = await stop()
    summary.online = {
      applied: report.applied,
      durationMs: report.durationMs,
      indexes: report.indexes.map(({ name, outcome, attempts, durationMs, progress }) => ({
        name,
        outcome,
        attempts,
        durationMs,
        phases: [...new Set(progress.map(({ phase }) => phase))],
        lastProgress: progress.at(-1) ?? null,
      })),
      writes: writeStats(writes, from, to),
    }
  }

  say("old path (drizzle migrate: plain CREATE INDEX inside the batch) with writers running")
  {
    const stop = startWriters(plain)
    await Bun.sleep(2500)
    const from = performance.now()
    const db = drizzle({ connection: { ...connectionOf(plain), ssl: false } })
    await migrate(db, { migrationsFolder: "drizzle" })
    await db.$client.close()
    const to = performance.now()
    await Bun.sleep(1000)
    const writes = await stop()
    summary.plain = { durationMs: Math.round(to - from), writes: writeStats(writes, from, to) }
  }

  // 4. Lane A6's reads with the index the runner built.
  say("measuring the audit-log reads with the index")
  summary.auditReadsAfter = await auditReads(online, filled.result.target)
  const check = clientOf(online)
  summary.onlineIndexes = await check.unsafe(
    `SELECT c.relname AS name, i.indisvalid AS valid, i.indisready AS ready, pg_get_indexdef(c.oid) AS definition
       FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
      WHERE c.relname IN ('tg_messages_author_timestamp_idx', 'tg_audit_log_target_type_idx') ORDER BY 1`
  )
  summary.tracked = await check.unsafe(
    "SELECT index_name, outcome, attempt, finished_at - started_at AS took FROM drizzle.__online_index_builds ORDER BY id"
  )
  await check.close()
} finally {
  for (const name of created.reverse()) await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
  await admin.close()
  await Promise.all(folders.map((folder) => rm(folder, { recursive: true, force: true })))
}

console.log(JSON.stringify(summary))
