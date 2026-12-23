import assert from "node:assert/strict"
import type { Context } from "@/trpc"
import { migratedDb } from "./fixtures/migrated-db"
import { withMigrationDatabase } from "./fixtures/migration-postgres"

// tg.messages.add as the bot calls it. The bot sends again a whole batch that failed, with every newer message, so
// one message the backend cannot store would stop the storage of all of them: any text Telegram accepts, and a batch
// of any size, must be stored.

const MIGRATION = "0083_tg_messages_text"
const CHAT = -1001234567890
const checked: string[] = []

await withMigrationDatabase("tg_messages", async (db) => {
  Object.assign(process.env, {
    NODE_ENV: "test",
    DB_HOST: db.connection.host,
    DB_PORT: String(db.connection.port),
    DB_USER: db.connection.user,
    DB_PASS: db.connection.password,
    DB_NAME: db.connection.database,
    ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    LOG_LEVEL: "silent",
  })
  const { messageContext, tgMessagesCipher } = await import("@/utils/messages")

  // A database still on the previous release, with a message stored there.
  await db.migrateBefore(MIGRATION)
  const earlier = { chatId: CHAT, messageId: 1, authorId: 10, text: "д".repeat(3000) }
  await db.sql.unsafe(
    `insert into tg_messages (chat_id, message_id, author_id, "timestamp", message) values ($1, $2, $3, now(), $4)`,
    [
      earlier.chatId,
      earlier.messageId,
      earlier.authorId,
      tgMessagesCipher.encrypt(earlier.text, messageContext(earlier)),
    ]
  )

  // The backend's own migration runner applies the rest, as at startup.
  const { DB, SCHEMA } = await migratedDb()
  try {
    const { count, eq } = await import("drizzle-orm")
    const { SCOPE } = await import("@/idp/policies")
    const router = (await import("@/routers/tg/messages")).default
    const bot = router.createCaller({
      auth: {
        kind: "token",
        actor: { kind: "service", client: "telegram" },
        scopes: new Set([SCOPE.tgIngest, SCOPE.tgRead]),
      },
    } satisfies Context)
    const stored = async (chatId: number) =>
      (await DB.select({ n: count() }).from(SCHEMA.TG.messages).where(eq(SCHEMA.TG.messages.chatId, chatId)))[0]?.n

    const [column] = await db.sql`select data_type from information_schema.columns
      where table_name = 'tg_messages' and column_name = 'message'`
    assert.equal(column.data_type, "text")
    const before = await bot.get({ chatId: earlier.chatId, messageId: earlier.messageId })
    assert.equal(before.error, null)
    assert.equal(before.message?.message, earlier.text)
    checked.push("a message stored before the column became text still decrypts to the same text")

    // 4,096 characters, Telegram's limit, of 3 UTF-8 bytes each; the earlier column held at most 2,165 of them.
    const long = "漢".repeat(4096)
    const timestamp = new Date("2026-12-01T10:00:00Z")
    assert.deepEqual(
      await bot.add({
        messages: [
          { chatId: CHAT, messageId: 2, authorId: 11, message: long, timestamp },
          { chatId: CHAT, messageId: 3, authorId: 12, message: "ciao", timestamp },
        ],
      }),
      { error: null }
    )
    assert.equal(await stored(CHAT), 3)
    const got = await bot.get({ chatId: CHAT, messageId: 2 })
    assert.equal(got.error, null)
    assert.equal(got.message?.message, long)
    assert.equal((await bot.get({ chatId: CHAT, messageId: 3 })).message?.message, "ciao")
    checked.push("a batch with a 4,096-character message of 3-byte characters is stored whole and read back unchanged")

    // More rows than one statement can carry (5 parameters each, 65,535 at most): what a bot holding a failed batch
    // for hours sends.
    const many = Array.from({ length: 13_108 }, (_, i) => ({
      chatId: CHAT - 1,
      messageId: i + 1,
      authorId: 20 + (i % 50),
      message: `m${i}`,
      timestamp,
    }))
    assert.deepEqual(await bot.add({ messages: many }), { error: null })
    assert.equal(await stored(CHAT - 1), many.length)
    // Sent again with one more: the stored ones are skipped, the new one is added.
    const resent = [...many, { ...many[0], messageId: many.length + 1, message: "new" }]
    assert.deepEqual(await bot.add({ messages: resent }), { error: null })
    assert.equal(await stored(CHAT - 1), many.length + 1)
    assert.equal((await bot.get({ chatId: CHAT - 1, messageId: many.length })).message?.message, `m${many.length - 1}`)
    checked.push("a batch of 13,108 messages is stored, and sending it again adds only what is new")
  } finally {
    await DB.$client.close()
  }
})

console.log(JSON.stringify({ checked }))
