import assert from "node:assert/strict"
import { and, desc, eq, type SQL } from "drizzle-orm"
import { QueryBuilder } from "drizzle-orm/pg-core"
import { groups } from "@/db/schema/tg/groups"
import { messages } from "@/db/schema/tg/messages"
import { newestMessagesFirst } from "@/routers/tg/messages-order"
import { type MigrationDatabase, withMigrationDatabase } from "./fixtures/migration-postgres"

// tg.messages.getLastByUser in one chat. tg_messages_chat_author_timestamp_idx stores "timestamp" DESC NULLS LAST, so
// the old `ORDER BY timestamp DESC` (NULLS FIRST) could not be read from it in order. The router now orders that read
// NULLS LAST (src/routers/tg/messages-order.ts); "timestamp" is NOT NULL, so the rows are the same.

const AUTHOR = 4242
const CHAT = -1000000000001
const LIMIT = 12
const checked: string[] = []
const measured: Record<string, unknown> = {}

// The statement of src/routers/tg/messages.ts, with the old or the new order.
const lastByUser = (order: SQL, chatId?: number) =>
  new QueryBuilder()
    .select()
    .from(messages)
    .where(chatId ? and(eq(messages.authorId, AUTHOR), eq(messages.chatId, chatId)) : eq(messages.authorId, AUTHOR))
    .leftJoin(groups, eq(messages.chatId, groups.telegramId))
    .orderBy(order)
    .limit(LIMIT)
    .toSQL()

type PlanNode = {
  "Node Type": string
  "Index Name"?: string
  "Shared Hit Blocks"?: number
  "Shared Read Blocks"?: number
  "Actual Total Time"?: number
  Plans?: PlanNode[]
}
const nodes = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodes)]

const explain = async (db: MigrationDatabase, query: { sql: string; params: unknown[] }) => {
  for (let warm = 0; warm < 3; warm++) await db.sql.unsafe(query.sql, query.params as never[])
  const [row] = await db.sql.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query.sql}`, query.params as never[])
  const [result] = typeof row["QUERY PLAN"] === "string" ? JSON.parse(row["QUERY PLAN"]) : row["QUERY PLAN"]
  const all = nodes(result.Plan)
  return {
    types: all.map((node) => node["Node Type"]),
    indexes: all.flatMap((node) => (node["Index Name"] ? [node["Index Name"]] : [])),
    buffers: (result.Plan["Shared Hit Blocks"] ?? 0) + (result.Plan["Shared Read Blocks"] ?? 0),
    ms: Number(result["Execution Time"].toFixed(3)),
  }
}

const ids = async (db: MigrationDatabase, query: { sql: string; params: unknown[] }) =>
  (await db.sql.unsafe(query.sql, query.params as never[]).values()).map((row: unknown[]) => `${row[0]}:${row[1]}`)

await withMigrationDatabase("tg_messages_chat_order", async (db) => {
  await db.migrateBefore("0074_tg_messages_author_timestamp")
  // 200,000 background messages in 400 chats; AUTHOR wrote 20,000 messages in CHAT in November, then 20,000 more in
  // other chats in December: their newest messages are elsewhere.
  await db.sql.unsafe(`
    INSERT INTO tg_groups (telegram_id, title) SELECT -1000000000000 - g, 'Group ' || g FROM generate_series(1, 400) g;
    INSERT INTO tg_messages (chat_id, message_id, author_id, "timestamp", message)
      SELECT -1000000000000 - (2 + n % 399), n, 1 + n % 1999, timestamptz '2026-12-01' + n * interval '10 seconds', 'x'
        FROM generate_series(1, 200000) n;
    INSERT INTO tg_messages (chat_id, message_id, author_id, "timestamp", message)
      SELECT ${CHAT}, 1000000 + n, ${AUTHOR}, timestamptz '2026-11-01' + n * interval '60 seconds', 'x'
        FROM generate_series(1, 20000) n;
    INSERT INTO tg_messages (chat_id, message_id, author_id, "timestamp", message)
      SELECT -1000000000000 - (2 + n % 399), 2000000 + n, ${AUTHOR}, timestamptz '2026-12-01' + n * interval '60 seconds', 'x'
        FROM generate_series(1, 20000) n;`)
  await db.sql.unsafe("VACUUM ANALYZE tg_messages")
  await db.sql.unsafe("VACUUM ANALYZE tg_groups")

  const before = lastByUser(desc(messages.timestamp), CHAT)
  const after = lastByUser(newestMessagesFirst(true), CHAT)
  const expected = (
    await db.sql
      .unsafe(
        `SELECT chat_id, message_id FROM tg_messages WHERE author_id = ${AUTHOR} AND chat_id = ${CHAT}
        ORDER BY "timestamp" DESC LIMIT ${LIMIT}`
      )
      .values()
  ).map((row: unknown[]) => `${row[0]}:${row[1]}`)
  assert.equal(expected.length, LIMIT)

  // The previous release's schema (main): the old order sorts every message of AUTHOR in CHAT.
  const mainOld = await explain(db, before)
  const mainNew = await explain(db, after)
  assert.ok(mainOld.types.includes("Sort"), JSON.stringify(mainOld))
  assert.ok(!mainNew.types.includes("Sort"), JSON.stringify(mainNew))
  assert.ok(mainNew.indexes.includes("tg_messages_chat_author_timestamp_idx"), JSON.stringify(mainNew))
  assert.deepEqual(await ids(db, before), expected)
  assert.deepEqual(await ids(db, after), expected)
  checked.push("main: the old order sorts, the new one reads the chat/author index in order, same rows")

  // With every migration (the author index of 0074 too): the old order either sorts or walks AUTHOR's history in
  // other chats; the new one still reads only the rows it returns.
  await db.migrateAll()
  await db.sql.unsafe("ANALYZE tg_messages")
  const allOld = await explain(db, before)
  const allNew = await explain(db, after)
  assert.ok(!allNew.types.includes("Sort"), JSON.stringify(allNew))
  assert.ok(allNew.indexes.includes("tg_messages_chat_author_timestamp_idx"), JSON.stringify(allNew))
  assert.ok(allNew.buffers < allOld.buffers, JSON.stringify({ allOld, allNew }))
  assert.deepEqual(await ids(db, before), expected)
  assert.deepEqual(await ids(db, after), expected)
  checked.push("after 0074: the new order still reads only the returned rows, same rows")

  // Across chats the order is unchanged and served by the author index.
  const across = lastByUser(newestMessagesFirst(false))
  assert.equal(across.sql, lastByUser(desc(messages.timestamp)).sql)
  const acrossPlan = await explain(db, across)
  assert.ok(!acrossPlan.types.includes("Sort"), JSON.stringify(acrossPlan))
  assert.ok(acrossPlan.indexes.includes("tg_messages_author_timestamp_idx"), JSON.stringify(acrossPlan))
  checked.push("across chats: unchanged statement, author index, no sort")

  measured.main = { old: mainOld, new: mainNew }
  measured.afterMigrations = { old: allOld, new: allNew }
  measured.acrossChats = acrossPlan
})

console.log(JSON.stringify({ checked, measured }))
