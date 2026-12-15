import assert from "node:assert/strict"
import { and, eq } from "drizzle-orm"
import { QueryBuilder } from "drizzle-orm/pg-core"
import { groups } from "@/db/schema/tg/groups"
import { messages } from "@/db/schema/tg/messages"
import { newestMessagesFirst } from "@/routers/tg/messages-order"
import { rejection, withMigrationDatabase } from "./fixtures/migration-postgres"

const MIGRATION = "0074_tg_messages_author_timestamp"
const INDEX = "tg_messages_author_timestamp_idx"
const DEFINITION = `CREATE INDEX ${INDEX} ON public.tg_messages USING btree (author_id, "timestamp" DESC)`
const AUTHOR = 4242
const LIMIT = 15
const checked: string[] = []
const measured: Record<string, unknown> = {}

// The statement tg.messages.getLastByUser runs, built from the same schema objects as src/routers/tg/messages.ts.
const lastByUser = (chatId?: number) =>
  new QueryBuilder()
    .select()
    .from(messages)
    .where(chatId ? and(eq(messages.authorId, AUTHOR), eq(messages.chatId, chatId)) : eq(messages.authorId, AUTHOR))
    .leftJoin(groups, eq(messages.chatId, groups.telegramId))
    .orderBy(newestMessagesFirst(Boolean(chatId)))
    .limit(LIMIT)
    .toSQL()

type PlanNode = { "Node Type": string; "Index Name"?: string; "Shared Hit Blocks"?: number; Plans?: PlanNode[] }
const nodes = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodes)]

await withMigrationDatabase("tg_messages_index", async (db) => {
  const explain = async (chatId?: number) => {
    const { sql, params } = lastByUser(chatId)
    const [row] = await db.sql.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, params)
    const plan = (typeof row["QUERY PLAN"] === "string" ? JSON.parse(row["QUERY PLAN"]) : row["QUERY PLAN"])[0].Plan
    const all = nodes(plan)
    return {
      indexes: all.flatMap((node) => (node["Index Name"] ? [node["Index Name"]] : [])),
      types: all.map((node) => node["Node Type"]),
      buffers: plan["Shared Hit Blocks"] ?? 0,
    }
  }

  await db.migrateBefore(MIGRATION)
  // 400 chats and 2,000 authors over two weeks: 120,000 messages, 6,000 of them by AUTHOR (an active member) in 20 chats.
  await db.sql.unsafe(`
    INSERT INTO tg_groups (telegram_id, title) SELECT -1000000000000 - g, 'Group ' || g FROM generate_series(1, 400) g;
    INSERT INTO tg_messages (chat_id, message_id, author_id, "timestamp", message)
      SELECT -1000000000000 - (1 + n % 400), n,
             CASE WHEN n % 20 = 0 THEN ${AUTHOR} ELSE 1 + n % 1999 END,
             timestamptz '2026-12-01T00:00:00Z' + n * interval '10 seconds', 'placeholder ciphertext'
        FROM generate_series(1, 120000) n;
    `)
  await db.sql.unsafe("VACUUM ANALYZE tg_messages")
  await db.sql.unsafe("VACUUM ANALYZE tg_groups")
  const expected = (
    await db.sql.unsafe(
      `SELECT message_id FROM tg_messages WHERE author_id = ${AUTHOR} ORDER BY "timestamp" DESC LIMIT ${LIMIT}`
    )
  ).map((row: { message_id: string | number }) => Number(row.message_id))
  const before = await explain()
  assert.ok(!before.indexes.includes(INDEX))
  measured.buffersBefore = before.buffers

  // The pre-deploy step builds the index concurrently; the migration keeps it as it is.
  await db.sql.unsafe(`CREATE INDEX CONCURRENTLY ${INDEX} ON tg_messages USING btree (author_id, "timestamp" DESC)`)
  const [{ oid: prebuilt }] = await db.sql`SELECT ${INDEX}::regclass::oid AS oid`
  await db.migrateAll()
  const [after] = await db.sql`
    SELECT i.indexrelid AS oid, i.indisvalid, i.indisready, pg_get_indexdef(i.indexrelid) AS definition
    FROM pg_index i WHERE i.indexrelid = ${INDEX}::regclass`
  assert.deepEqual(after, { oid: prebuilt, indisvalid: true, indisready: true, definition: DEFINITION })
  const kept = await db.sql`
    SELECT pg_get_indexdef(indexrelid) AS definition FROM pg_index WHERE indexrelid = 'tg_messages_chat_author_timestamp_idx'::regclass`
  assert.equal(kept.length, 1)
  checked.push("the migration keeps an index built concurrently before it, and the chat/author index")

  const crossChat = await explain()
  assert.deepEqual(
    crossChat.indexes.filter((name) => name.startsWith("tg_messages")),
    [INDEX]
  )
  assert.ok(!crossChat.types.includes("Sort"), `no sort over the author's messages: ${crossChat.types}`)
  assert.ok(crossChat.buffers < before.buffers, `${crossChat.buffers} buffers, ${before.buffers} before`)
  measured.buffersAfter = crossChat.buffers
  const { sql, params } = lastByUser()
  const rows = await db.sql.unsafe(sql, params)
  assert.deepEqual(
    rows.map((row: { message_id: string | number }) => Number(row.message_id)),
    expected
  )
  checked.push("Admin's cross-chat history reads the newest messages from the author index, without sorting")

  const inChat = await explain(-1000000000000 - 1)
  assert.ok(inChat.indexes.includes("tg_messages_chat_author_timestamp_idx"), inChat.indexes.join())
  checked.push("the bot's chat-scoped history still uses the chat/author index")
})

await withMigrationDatabase("tg_messages_index_guard", async (db) => {
  await db.migrateBefore(MIGRATION)
  await db.sql.unsafe(`CREATE INDEX ${INDEX} ON tg_messages (author_id)`)
  assert.match(await rejection(db.migrateAll()), /unexpected definition/)
  await db.sql.unsafe(`DROP INDEX ${INDEX}`)
  checked.push("the migration refuses a same-name index with another definition")

  // What an interrupted CREATE INDEX CONCURRENTLY leaves behind.
  await db.sql.unsafe(`CREATE INDEX ${INDEX} ON tg_messages USING btree (author_id, "timestamp" DESC)`)
  await db.sql.unsafe(`UPDATE pg_index SET indisvalid = false WHERE indexrelid = '${INDEX}'::regclass`)
  assert.match(await rejection(db.migrateAll()), /is invalid/)
  await db.sql.unsafe(`DROP INDEX ${INDEX}`)
  checked.push("the migration refuses an invalid index left by an interrupted build")

  await db.migrateAll()
  const [index] = await db.sql`SELECT pg_get_indexdef(${INDEX}::regclass) AS definition`
  assert.equal(index.definition, DEFINITION)
  checked.push("without a pre-built index the upgrade creates it")
})

await withMigrationDatabase("tg_messages_index_fresh", async (db) => {
  await db.migrateAll()
  const [index] = await db.sql`
    SELECT pg_get_indexdef(indexrelid) AS definition, indisvalid FROM pg_index WHERE indexrelid = ${INDEX}::regclass`
  assert.deepEqual(index, { definition: DEFINITION, indisvalid: true })
  checked.push("a fresh install creates the index")
})

console.log(JSON.stringify({ checked, measured }))
