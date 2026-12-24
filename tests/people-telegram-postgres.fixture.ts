import assert from "node:assert/strict"
import { SQL } from "bun"
import { migratedDb } from "./fixtures/migrated-db"

const port = Number(process.env.SEED_TEST_DB_PORT)
const admin = new SQL({
  hostname: "127.0.0.1",
  port,
  username: "seed_test",
  password: "seed_test",
  database: "postgres",
})
const databaseName = `people_telegram_test_${process.pid}`
await admin.unsafe(`CREATE DATABASE ${databaseName}`)
// `migratedDb()` migrates the database the environment names, then `@/db` connects to it.
Object.assign(process.env, {
  DB_HOST: "127.0.0.1",
  DB_PORT: String(port),
  DB_USER: "seed_test",
  DB_PASS: "seed_test",
  DB_NAME: databaseName,
  ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  LOG_LEVEL: "silent",
})
const { DB, SCHEMA } = await migratedDb()
const { encryptUser } = await import("@/utils/users")
const { telegramUsernames } = await import("@/people/telegram-pg")

const checked: string[] = []
try {
  await DB.insert(SCHEMA.TG.users).values([
    await encryptUser({ id: 202, firstName: "Anna", username: "Anna_Now", isBot: false }),
    await encryptUser({ id: 303, firstName: "Luca", isBot: false }),
    // A 16-digit ID, past 32 bits and within Telegram's 52.
    await encryptUser({ id: 4_503_599_627_370_495, firstName: "Sara", username: "sara_big", isBot: false }),
  ])
  const usernames = await telegramUsernames(DB)(["202", "303", "404", "4503599627370495"])
  assert.deepEqual(
    [...usernames].sort(),
    [
      ["202", "anna_now"],
      ["303", null],
      ["4503599627370495", "sara_big"],
    ].sort()
  )
  checked.push("reads and decrypts tg_users usernames by Telegram ID, null for a user without one")
  console.log(JSON.stringify({ checked }))
} finally {
  await DB.$client.close()
  await admin.unsafe(`DROP DATABASE ${databaseName} WITH (FORCE)`)
  await admin.close()
}
