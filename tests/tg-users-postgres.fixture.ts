import assert from "node:assert/strict"
import { SQL } from "bun"
import type { Context } from "@/trpc"

// A disposable database on the integration server, with the fixed test credentials used in CI. Runs under Bun, like
// production, so it also checks the v2 cipher on Bun's crypto (the unit tests run on Node).
const config = { hostname: "127.0.0.1", port: Number(process.env.SEED_TEST_DB_PORT), username: "seed_test" }
const password = "seed_test"
const database = `tg_users_test_${process.pid}`
const admin = new SQL({ ...config, password, database: "postgres" })
const checked: string[] = []
let closeBackend: (() => Promise<void>) | undefined
let createdDatabase = false
try {
  await admin.unsafe(`CREATE DATABASE ${database}`)
  createdDatabase = true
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
  const { DB, SCHEMA } = await import("@/db")
  closeBackend = () => DB.$client.close()
  const { eq, sql } = await import("drizzle-orm")
  const { SCOPE } = await import("@/idp/policies")
  const { userCipher, userFieldContext, usernameIndex } = await import("@/utils/users")
  const { isSealed } = await import("@/utils/cipher")
  const users = (await import("@/routers/tg/users")).default
  const s = SCHEMA.TG

  const dashboard = users.createCaller({
    auth: {
      kind: "token",
      actor: { kind: "user", sub: "tg-users-reader", client: "admin", telegramId: null },
      scopes: new Set([SCOPE.admin]),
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
    auth: { kind: "token", actor: { kind: "service", client: "telegram" }, scopes: new Set([SCOPE.tgIngest]) },
  } satisfies Context)
  const found = async (username: string) => {
    const result = await dashboard.getByUsername({ username })
    return result.error === null ? result.user.id : result.error
  }
  const indexOf = async (userId: number) =>
    (await DB.select({ index: s.users.usernameIndex }).from(s.users).where(eq(s.users.userId, userId)))[0]?.index

  // A row written before the blind index: legacy ciphertexts, no index.
  await DB.insert(s.users).values({
    userId: 202,
    firstName: userCipher.legacyEncrypt("Anna"),
    username: userCipher.legacyEncrypt("anna_now"),
    isBot: false,
  })
  assert.equal(await found("@Anna_Now"), 202)
  assert.equal((await dashboard.get({ userId: 202 })).user?.firstName, "Anna")
  // Before April 2026 the legacy format was written with a random IV under the same key; such rows still read.
  const { createCipheriv, pbkdf2Sync, randomBytes } = await import("node:crypto")
  const legacyKey = pbkdf2Sync(Buffer.from(process.env.ENCRYPTION_KEY ?? "", "hex"), "tg.users", 100_000, 32, "sha256")
  const iv = randomBytes(12)
  const randomIv = createCipheriv("aes-256-gcm", legacyKey, iv)
  const ciphertext = randomIv.update("Marco", "utf8", "hex") + randomIv.final("hex")
  await DB.insert(s.users).values({
    userId: 808,
    firstName: `${iv.toString("hex")}:${ciphertext}:${randomIv.getAuthTag().toString("hex")}`,
    isBot: false,
  })
  assert.equal((await dashboard.get({ userId: 808 })).user?.firstName, "Marco")
  checked.push("finds and reads legacy rows without a blind index, zero-IV or random-IV")

  assert.deepEqual(await bot.add({ users: [{ id: 303, firstName: "Luca", username: "Luca_X", isBot: false }] }), {
    error: null,
  })
  assert.equal(await indexOf(303), usernameIndex("luca_x"))
  const [stored] = await DB.select().from(s.users).where(eq(s.users.userId, 303))
  assert.ok(isSealed(stored?.firstName ?? "") && isSealed(stored?.username ?? ""), "the bot's upsert writes v2")
  assert.equal(await found("luca_x"), 303)
  checked.push("the bot's upsert stores v2 values and the blind index, and the lookup uses it")

  await bot.add({ users: [{ id: 303, firstName: "Luca", username: "luca_y", isBot: false }] })
  assert.equal(await found("luca_x"), "NOT_FOUND")
  assert.equal(await found("luca_y"), 303)
  await bot.add({ users: [{ id: 303, firstName: "Luca", isBot: false }] })
  assert.equal(await indexOf(303), null)
  assert.equal(await found("luca_y"), "NOT_FOUND")
  checked.push("a renamed or removed username moves or clears the blind index")

  // Someone with write access copies Anna's index into a more recently updated row: the lookup checks the decrypted
  // username, so it still returns Anna. The same goes for a stale index left by code that didn't maintain it.
  await bot.add({ users: [{ id: 202, firstName: "Anna", username: "anna_now", isBot: false }] })
  await bot.add({ users: [{ id: 404, firstName: "Sara", username: "sara_big", isBot: false }] })
  await DB.update(s.users)
    .set({ usernameIndex: usernameIndex("anna_now"), updatedAt: sql`now() + interval '1 day'` })
    .where(eq(s.users.userId, 404))
  assert.equal(await found("anna_now"), 202)
  // Sara's own index is gone, and her username is in v2, which the legacy fallback can't match: she is not found until
  // the bot rewrites her row or the re-encryption job repairs the index (src/tg/reencrypt.ts), never as someone else.
  assert.equal(await found("sara_big"), "NOT_FOUND")
  checked.push("a copied or stale blind index never returns someone else")

  // Telegram usernames can move to another account: the most recently updated owner wins.
  await bot.add({ users: [{ id: 505, firstName: "Old", username: "moved_name", isBot: false }] })
  await bot.add({ users: [{ id: 606, firstName: "New", username: "moved_name", isBot: false }] })
  await DB.update(s.users).set({ updatedAt: sql`now() - interval '1 day'` }).where(eq(s.users.userId, 505))
  assert.equal(await found("moved_name"), 606)
  checked.push("among users sharing a username, returns the most recently updated")

  assert.equal(await found("an@na"), "NOT_FOUND")
  assert.equal(await found(""), "NOT_FOUND")
  checked.push("an invalid username is not found")

  // A row in the v2 format written directly, with only a first name and a username.
  const seal = (value: string, column: "first_name" | "username") =>
    userCipher.seal(value, userFieldContext(707, column))
  await DB.insert(s.users).values({
    userId: 707,
    firstName: seal("Giulia", "first_name"),
    username: seal("giulia_v2", "username"),
    usernameIndex: usernameIndex("giulia_v2"),
    isBot: false,
  })
  assert.deepEqual((await dashboard.get({ userId: 707 })).user, {
    id: 707,
    firstName: "Giulia",
    lastName: undefined,
    username: "giulia_v2",
    isBot: false,
    langCode: undefined,
  })
  assert.equal(await found("Giulia_V2"), 707)
  checked.push("reads and finds rows in the v2 format")

  console.log(JSON.stringify({ checked }))
} finally {
  await closeBackend?.()
  if (createdDatabase) await admin.unsafe(`DROP DATABASE ${database} WITH (FORCE)`)
  await admin.close()
}
