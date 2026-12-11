import assert from "node:assert/strict"
import { SQL } from "bun"
import { eq } from "drizzle-orm"

const port = Number(process.env.SEED_TEST_DB_PORT)
const admin = new SQL({
  hostname: "127.0.0.1",
  port,
  username: "seed_test",
  password: "seed_test",
  database: "postgres",
})
const databaseName = `tg_messages_test_${process.pid}`
await admin.unsafe(`CREATE DATABASE ${databaseName}`)
// `@/db` connects to, and migrates, the database the environment names when it is first imported.
Object.assign(process.env, {
  DB_HOST: "127.0.0.1",
  DB_PORT: String(port),
  DB_USER: "seed_test",
  DB_PASS: "seed_test",
  DB_NAME: databaseName,
  ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  LOG_LEVEL: "silent",
})
const { DB, SCHEMA } = await import("@/db")
const router = await import("@/routers/tg/messages")
const bot = router.default.createCaller({
  auth: { kind: "token", actor: { kind: "service", client: "telegram" }, scopes: new Set(["backend:tg:ingest"]) },
})

const checked: string[] = []
try {
  const message = (messageId: number, text: string, chatId = -1001234567890) => ({
    chatId,
    messageId,
    authorId: 202,
    message: text,
    timestamp: new Date("2026-12-01T10:00:00Z"),
  })
  // 4,096 UTF-16 code units, Telegram's limit, of three-byte characters: 12,288 bytes of UTF-8.
  const long = "漢".repeat(4096)
  assert.deepEqual(await bot.add({ messages: [message(1, long), message(2, "ciao")] }), { error: null })
  const stored = await DB.select().from(SCHEMA.TG.messages).where(eq(SCHEMA.TG.messages.messageId, 1))
  assert.equal(stored.length, 1)
  assert.ok(stored[0].message.length > 8704, "the encrypted text is longer than the old column")
  assert.equal(router.tgMessagesCipher.decrypt(stored[0].message), long)
  assert.equal((await DB.select().from(SCHEMA.TG.messages)).length, 2)
  checked.push("stores a Telegram message at its length limit in three-byte characters, with the rest of its batch")

  // A chat ID past bigint: PostgreSQL refuses the row, which is not an encryption failure.
  assert.deepEqual(await bot.add({ messages: [message(3, "ciao", 2 ** 70)] }), { error: "INTERNAL_SERVER_ERROR" })
  checked.push("reports a database failure as INTERNAL_SERVER_ERROR, not ENCRYPT_ERROR")
  console.log(JSON.stringify({ checked }))
} finally {
  await DB.$client.close()
  await admin.unsafe(`DROP DATABASE ${databaseName} WITH (FORCE)`)
  await admin.close()
}
