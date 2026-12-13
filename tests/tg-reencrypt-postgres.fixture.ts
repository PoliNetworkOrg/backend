import assert from "node:assert/strict"
import { createCipheriv, pbkdf2Sync, randomBytes } from "node:crypto"
import { SQL } from "bun"
import pino from "pino"
import type { TableSummary } from "@/tg/reencrypt"
import type { Context } from "@/trpc"

// The re-encryption job of backend#136 part 2 (src/tg/reencrypt.ts) against real PostgreSQL, under Bun like
// production. Each scenario gets its own database: the first is the one `@/db` (and so the tRPC routers) connects to,
// the others get their own small pool, which the job takes as an argument and which closes when the scenario ends, so
// the file holds few connections while other Postgres-backed test files run beside it.
const config = { hostname: "127.0.0.1", port: Number(process.env.SEED_TEST_DB_PORT), username: "seed_test" }
const password = "seed_test"
const base = `tg_reencrypt_test_${process.pid}`
const admin = new SQL({ ...config, password, database: "postgres" })
const databases: string[] = []
const closers: (() => Promise<void>)[] = []
const checked: string[] = []

const createDatabase = async (name: string) => {
  const database = `${base}_${name}`
  await admin.unsafe(`CREATE DATABASE ${database}`)
  databases.push(database)
  return database
}

try {
  const main = await createDatabase("converts")
  Object.assign(process.env, {
    NODE_ENV: "test",
    DB_HOST: config.hostname,
    DB_PORT: String(config.port),
    DB_USER: config.username,
    DB_PASS: password,
    DB_NAME: main,
    ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    LOG_LEVEL: "silent",
  })
  const { DB, SCHEMA } = await import("@/db")
  closers.push(() => DB.$client.close())
  const { schema } = await import("@/db/schema")
  const { drizzle } = await import("drizzle-orm/bun-sql")
  const { migrate } = await import("drizzle-orm/bun-sql/migrator")
  const { and, eq, sql } = await import("drizzle-orm")
  const { SCOPE } = await import("@/idp/policies")
  const { isSealed } = await import("@/utils/cipher")
  const { decryptUser, normalizeTelegramUsername, userCipher, userFieldContext, usernameIndex } = await import(
    "@/utils/users"
  )
  const { messageContext, tgMessagesCipher } = await import("@/utils/messages")
  const { reencryptTelegramData } = await import("@/tg/reencrypt")
  const { logger } = await import("@/logger")
  const usersRouter = (await import("@/routers/tg/users")).default
  const messagesRouter = (await import("@/routers/tg/messages")).default
  const s = SCHEMA.TG
  type Database = typeof DB

  /**
   * Runs `run` on a fresh, migrated database with its own pool, closed when it returns. Three connections are enough:
   * the job's transaction, a write from another connection (the bot) or a held lock, and the job's final count.
   */
  const scenario = async (name: string, run: (db: Database) => Promise<void>) => {
    const database = await createDatabase(name)
    const db = drizzle({
      connection: {
        database,
        host: config.hostname,
        port: config.port,
        user: config.username,
        password,
        ssl: false,
        max: 3,
      },
      schema,
    })
    try {
      await migrate(db, { migrationsFolder: "./drizzle" })
      await run(db)
    } finally {
      await db.$client.close()
    }
  }

  /** Runs `run` with the job's logs written as JSON lines, as in production, and returns them. */
  const captureLogs = async (run: () => Promise<void>) => {
    const lines: string[] = []
    const sink = pino({ level: "info" }, { write: (line: string) => lines.push(line) })
    const levels = ["info", "warn", "error"] as const
    const saved = levels.map((level) => logger[level])
    for (const level of levels) logger[level] = sink[level].bind(sink)
    try {
      await run()
    } finally {
      levels.forEach((level, i) => {
        logger[level] = saved[i] ?? logger[level]
      })
    }
    return lines.map((line) => JSON.parse(line) as Record<string, unknown>)
  }

  const dashboardContext = {
    auth: {
      kind: "token",
      actor: { kind: "user", sub: "tg-reader", client: "admin", telegramId: null },
      scopes: new Set([SCOPE.admin]),
    },
    access: {
      has: (_, permission) => ["admin:access", "tg:users:read", "tg:messages:read"].includes(permission),
      current: () => null,
      subjectBySub: () => undefined,
      subjectByTelegramId: () => undefined,
      status: () => ({ lastSyncAt: 1, fresh: true, generation: 1, subjects: 1 }),
    },
  } satisfies Context
  const botContext = {
    auth: { kind: "token", actor: { kind: "service", client: "telegram" }, scopes: new Set([SCOPE.tgIngest]) },
  } satisfies Context
  const usersApi = usersRouter.createCaller(dashboardContext)
  const usersBot = usersRouter.createCaller(botContext)
  const messagesApi = messagesRouter.createCaller(dashboardContext)
  const messagesBot = messagesRouter.createCaller(botContext)

  // Legacy values as the backend wrote them: with the zero IV since April 2026, with a random IV before.
  const legacyUser = (value: string) => userCipher.legacyEncrypt(value)
  const legacyMessage = (value: string) => tgMessagesCipher.legacyEncrypt(value)
  const randomIv = (salt: string, value: string) => {
    const key = pbkdf2Sync(Buffer.from(process.env.ENCRYPTION_KEY ?? "", "hex"), salt, 100_000, 32, "sha256")
    const iv = randomBytes(12)
    const cipher = createCipheriv("aes-256-gcm", key, iv)
    const ciphertext = cipher.update(value, "utf8", "hex") + cipher.final("hex")
    return `${iv.toString("hex")}:${ciphertext}:${cipher.getAuthTag().toString("hex")}`
  }
  /** A legacy value whose tag no longer matches: it can never be decrypted. */
  const corrupt = (payload: string) =>
    payload.replace(/:([0-9a-f])([0-9a-f]{31})$/, (_, c, rest) => `:${c === "0" ? "1" : "0"}${rest}`)

  const lastWeek = new Date("2026-12-04T10:00:00Z")
  const march = new Date("2026-03-01T10:00:00Z")
  const usersOf = (db: Database) => db.select().from(s.users).orderBy(s.users.userId)
  const messagesOf = (db: Database) => db.select().from(s.messages).orderBy(s.messages.chatId, s.messages.messageId)
  const userRow = async (db: Database, userId: number) =>
    (await db.select().from(s.users).where(eq(s.users.userId, userId)))[0]
  const empty = { converted: 0, skipped: 0, deleted: 0, failed: 0, remaining: 0 }
  /** The counts a test asserts on, without `scanned`. */
  function counts(table: TableSummary) {
    const { converted, skipped, deleted, failed, remaining } = table
    return { converted, skipped, deleted, failed, remaining }
  }

  // --- Legacy rows, zero-IV and random-IV, become v2 without changing what they read as.
  {
    await DB.insert(s.users).values([
      {
        userId: 202,
        firstName: legacyUser("Anna"),
        lastName: legacyUser("Rossi"),
        username: legacyUser("anna_now"),
        isBot: false,
        langCode: "it",
        updatedAt: march,
      },
      // Last seen before April 2026: random IVs, and never updated since it was created.
      {
        userId: 808,
        firstName: randomIv("tg.users", "Marco"),
        // Stored as Telegram sent it, capitals included: the backend lowercases usernames since April 2026.
        username: randomIv("tg.users", "Marco_Old"),
        isBot: false,
      },
      // Not a valid username: `encryptUser` would not store it.
      { userId: 505, firstName: legacyUser("Nadia"), username: legacyUser("nadia-x"), isBot: false, updatedAt: march },
      // The legacy format stored "" as itself.
      { userId: 111, firstName: legacyUser("Pia"), lastName: "", isBot: false, updatedAt: march },
      // Half converted: a v2 first name next to a legacy last name.
      {
        userId: 909,
        firstName: userCipher.seal("Giulia", userFieldContext(909, "first_name")),
        lastName: legacyUser("Bianchi"),
        isBot: true,
        updatedAt: march,
      },
    ])
    await DB.execute(sql`update tg_users set updated_at = null where user_id = 808`)
    assert.deepEqual(
      await usersBot.add({ users: [{ id: 303, firstName: "Luca", username: "luca_x", isBot: false }] }),
      {
        error: null,
      }
    )

    await DB.insert(s.messages).values([
      { chatId: -1001, messageId: 1, authorId: 202, timestamp: lastWeek, message: legacyMessage("ciao a tutti") },
      { chatId: -1001, messageId: 2, authorId: 808, timestamp: lastWeek, message: randomIv("tg.messages", "vecchio") },
      { chatId: -1001, messageId: 3, authorId: 202, timestamp: lastWeek, message: "" },
      { chatId: -1002, messageId: 1, authorId: 202, timestamp: lastWeek, message: legacyMessage("altro gruppo") },
    ])
    const add = await messagesBot.add({
      messages: [{ chatId: -1002, messageId: 2, authorId: 303, message: "già in v2", timestamp: lastWeek }],
    })
    assert.deepEqual(add, { error: null })

    const usersBefore = await usersOf(DB)
    const messagesBefore = await messagesOf(DB)
    const plainBefore = await Promise.all(usersBefore.map(decryptUser))
    assert.equal(usersBefore.find((u) => u.userId === 808)?.updatedAt, null)
    assert.ok(isSealed(messagesBefore.find((m) => m.chatId === -1002 && m.messageId === 2)?.message ?? ""))

    // Batches of 2, so the keyset pagination crosses batch boundaries on both tables.
    const first = await reencryptTelegramData(DB, { batchSize: 2 })
    assert.equal(first.status, "completed")
    assert.deepEqual(counts(first.tg_users), { ...empty, converted: 5 })
    assert.deepEqual(counts(first.tg_messages), { ...empty, converted: 4 })

    const usersAfter = await usersOf(DB)
    for (const user of usersAfter) {
      for (const value of [user.firstName, user.lastName, user.username]) assert.ok(value === null || isSealed(value))
    }
    const messagesAfter = await messagesOf(DB)
    assert.ok(messagesAfter.every((m) => isSealed(m.message)))
    checked.push("converts zero-IV, random-IV, empty and half-converted legacy rows to v2")

    assert.deepEqual(Object.fromEntries(usersAfter.map((u) => [u.userId, u.usernameIndex])), {
      111: null,
      202: usernameIndex("anna_now"),
      303: usernameIndex("luca_x"),
      505: null,
      808: usernameIndex("marco_old"),
      909: null,
    })
    assert.equal((await usersApi.getByUsername({ username: "@Anna_Now" })).user?.id, 202)
    assert.equal((await usersApi.getByUsername({ username: "marco_old" })).user?.id, 808)
    assert.equal((await usersApi.getByUsername({ username: "@Marco_Old" })).user?.username, "marco_old")
    checked.push("fills the username index, so converted users are found by username")

    // Only usernames change: normalized as `encryptUser` stores them, an invalid one dropped.
    assert.equal(plainBefore.find((u) => u.id === 808)?.username, "Marco_Old")
    assert.equal(plainBefore.find((u) => u.id === 505)?.username, "nadia-x")
    assert.equal(usersAfter.find((u) => u.userId === 505)?.username, null)
    const normalizedBefore = plainBefore.map((u) => ({
      ...u,
      username: (u.username && normalizeTelegramUsername(u.username)) || undefined,
    }))
    assert.deepEqual(await Promise.all(usersAfter.map(decryptUser)), normalizedBefore)
    checked.push("lowercases usernames stored with capitals and drops invalid ones")
    assert.deepEqual(
      plainBefore.find((u) => u.id === 111),
      {
        id: 111,
        firstName: "Pia",
        lastName: undefined,
        username: undefined,
        isBot: false,
        langCode: undefined,
      }
    )
    assert.deepEqual((await usersApi.get({ userId: 202 })).user, {
      id: 202,
      firstName: "Anna",
      lastName: "Rossi",
      username: "anna_now",
      isBot: false,
      langCode: "it",
    })
    const read = async (chatId: number, messageId: number) =>
      (await messagesApi.get({ chatId, messageId })).message?.message
    assert.equal(await read(-1001, 1), "ciao a tutti")
    assert.equal(await read(-1001, 2), "vecchio")
    assert.equal(await read(-1001, 3), "")
    assert.equal(await read(-1002, 1), "altro gruppo")
    assert.equal(await read(-1002, 2), "già in v2")
    // Each message is bound to its own row: the job used the ids the readers use.
    const moved = messagesAfter.find((m) => m.chatId === -1001 && m.messageId === 1)
    assert.ok(moved)
    assert.throws(() => tgMessagesCipher.decrypt(moved.message, messageContext({ ...moved, authorId: 303 })))
    const lastByAnna = await messagesApi.getLastByUser({ userId: 202 })
    assert.deepEqual(lastByAnna.messages?.map((m) => m.message).sort(), ["", "altro gruppo", "ciao a tutti"])
    checked.push("keeps the plaintext, read back through decryptUser and tg.messages")

    assert.deepEqual(
      usersAfter.map((u) => [u.userId, u.updatedAt?.toISOString() ?? null, u.createdAt.toISOString()]),
      usersBefore.map((u) => [u.userId, u.updatedAt?.toISOString() ?? null, u.createdAt.toISOString()])
    )
    // Rows already in v2 with a current index are not written at all.
    assert.deepEqual(
      usersAfter.find((u) => u.userId === 303),
      usersBefore.find((u) => u.userId === 303)
    )
    assert.deepEqual(
      messagesAfter.find((m) => m.chatId === -1002 && m.messageId === 2),
      messagesBefore.find((m) => m.chatId === -1002 && m.messageId === 2)
    )
    checked.push("preserves updated_at and leaves current rows alone")

    const second = await reencryptTelegramData(DB, { batchSize: 2 })
    assert.equal(second.status, "completed")
    assert.deepEqual(counts(second.tg_users), empty)
    assert.deepEqual(counts(second.tg_messages), empty)
    assert.deepEqual(await usersOf(DB), usersAfter)
    assert.deepEqual(await messagesOf(DB), messagesAfter)
    checked.push("a second run touches nothing")
  }

  // --- A row the bot rewrites between the job's read and its write is left as the bot wrote it.
  await scenario("cas", async (db) => {
    await db.insert(s.users).values([
      { userId: 1, firstName: legacyUser("Primo"), isBot: false, updatedAt: march },
      { userId: 2, firstName: legacyUser("Secondo"), isBot: false, updatedAt: march },
    ])
    await db.insert(s.messages).values([
      { chatId: -1001, messageId: 1, authorId: 1, timestamp: lastWeek, message: legacyMessage("prima") },
      { chatId: -1001, messageId: 2, authorId: 2, timestamp: lastWeek, message: legacyMessage("seconda") },
    ])
    const renamed = userCipher.encrypt("Rinominato", userFieldContext(1, "first_name"))
    const edited = tgMessagesCipher.encrypt("modificata", messageContext({ chatId: -1001, messageId: 1, authorId: 1 }))
    const touched: string[] = []

    const summary = await reencryptTelegramData(db, {
      // Runs inside the job's batch transaction: `db` writes through another connection, like the bot would.
      beforeWrite: async (table, id) => {
        touched.push(`${table}/${id}`)
        if (table === "tg_users" && id === "1") {
          await db.update(s.users).set({ firstName: renamed }).where(eq(s.users.userId, 1))
        }
        if (table === "tg_messages" && id === "-1001:1") {
          await db
            .update(s.messages)
            .set({ message: edited })
            .where(and(eq(s.messages.chatId, -1001), eq(s.messages.messageId, 1)))
        }
      },
    })
    assert.deepEqual(touched, ["tg_users/1", "tg_users/2", "tg_messages/-1001:1", "tg_messages/-1001:2"])
    assert.equal(summary.status, "completed")
    assert.deepEqual(counts(summary.tg_users), { ...empty, converted: 1, skipped: 1 })
    assert.deepEqual(counts(summary.tg_messages), { ...empty, converted: 1, skipped: 1 })
    assert.equal((await userRow(db, 1))?.firstName, renamed)
    assert.equal((await decryptUser((await userRow(db, 2)) ?? assert.fail())).firstName, "Secondo")
    const [first] = await db.select().from(s.messages).where(eq(s.messages.messageId, 1))
    assert.equal(first?.message, edited)
    checked.push("compare-and-set skips a row changed between the read and the write")
  })

  // --- Rows that can't be decrypted: legacy ones are deleted, v2 ones are kept.
  await scenario("undecryptable", async (db) => {
    await db.insert(s.users).values([
      ...[1, 2, 3, 4, 5].map((userId) => ({ userId, firstName: legacyUser(`Utente ${userId}`), isBot: false })),
      { userId: 6, firstName: legacyUser("Rotto"), lastName: corrupt(legacyUser("Davvero")), isBot: false },
      { userId: 7, firstName: "not-a-cipher-payload", isBot: false },
      // A first name sealed for another row: v2, but it doesn't open here. Perhaps a newer key: never deleted. Read
      // because it has a username, whose index the job checks.
      {
        userId: 8,
        firstName: userCipher.seal("Altrove", userFieldContext(99, "first_name")),
        username: userCipher.seal("altrove", userFieldContext(8, "username")),
        isBot: false,
      },
      { userId: 9, firstName: legacyUser("Ultimo"), isBot: false },
    ])
    await db.insert(s.messages).values([
      { chatId: -1001, messageId: 1, authorId: 1, timestamp: lastWeek, message: legacyMessage("leggibile") },
      { chatId: -1001, messageId: 2, authorId: 1, timestamp: lastWeek, message: corrupt(legacyMessage("illeggibile")) },
    ])

    const rewritten = userCipher.encrypt("Riscritto", userFieldContext(7, "first_name"))
    const summary = await reencryptTelegramData(db, {
      batchSize: 3,
      // The bot rewrites user 7 after the scan found it undecryptable, before the deletions: it is kept.
      beforeWrite: async (table, id) => {
        if (table === "tg_users" && id === "9") {
          await db.update(s.users).set({ firstName: rewritten }).where(eq(s.users.userId, 7))
        }
      },
    })
    assert.equal(summary.status, "completed")
    assert.deepEqual(counts(summary.tg_users), { ...empty, converted: 7, deleted: 1, skipped: 1, failed: 3 })
    assert.deepEqual(counts(summary.tg_messages), { ...empty, converted: 1, deleted: 1, failed: 1 })
    assert.deepEqual(
      (await usersOf(db)).map((u) => u.userId),
      [1, 2, 3, 4, 5, 7, 8, 9]
    )
    assert.equal((await userRow(db, 7))?.firstName, rewritten)
    assert.deepEqual(
      (await messagesOf(db)).map((m) => m.messageId),
      [1]
    )
    checked.push(
      "deletes the legacy rows that can't be decrypted, unless rewritten since, and keeps unreadable v2 ones"
    )
  })

  await scenario("unreadable_mixed", async (db) => {
    const unreadableFirstName = userCipher.seal("Altrove", userFieldContext(99, "first_name"))
    const unreadableUsername = userCipher.seal("altrove", userFieldContext(99, "username"))
    const oldIndex = usernameIndex("prima")
    await db.insert(s.users).values([
      { userId: 1, firstName: unreadableFirstName, lastName: legacyUser("Rossi"), isBot: false },
      {
        userId: 2,
        firstName: legacyUser("Giulia"),
        username: unreadableUsername,
        usernameIndex: oldIndex,
        isBot: false,
      },
    ])

    const summary = await reencryptTelegramData(db)
    assert.equal(summary.status, "completed")
    assert.deepEqual(counts(summary.tg_users), { ...empty, converted: 2, failed: 2 })
    const [first, second] = await usersOf(db)
    assert.ok(first?.lastName && second)
    assert.equal(first.firstName, unreadableFirstName)
    assert.ok(isSealed(first.lastName))
    assert.equal(userCipher.decrypt(first.lastName, userFieldContext(1, "last_name")), "Rossi")
    assert.ok(isSealed(second.firstName))
    assert.equal(userCipher.decrypt(second.firstName, userFieldContext(2, "first_name")), "Giulia")
    assert.equal(second.username, unreadableUsername)
    assert.equal(second.usernameIndex, oldIndex)
    checked.push("converts readable fields next to unreadable v2 fields, preserving an unreadable username's index")
  })

  // --- Too many rows that can't be decrypted (a wrong key?): nothing is deleted, and the run stops.
  await scenario("limit", async (db) => {
    await db
      .insert(s.users)
      .values([
        ...Array.from({ length: 11 }, (_, i) => ({ userId: i + 1, firstName: corrupt(legacyUser("X")), isBot: false })),
        { userId: 100, firstName: legacyUser("Buono"), isBot: false },
      ])
    await db
      .insert(s.messages)
      .values({ chatId: -1001, messageId: 1, authorId: 1, timestamp: lastWeek, message: legacyMessage("dopo") })

    const summary = await reencryptTelegramData(db)
    assert.equal(summary.status, "aborted")
    assert.deepEqual(counts(summary.tg_users), { ...empty, converted: 1, failed: 11, remaining: 11 })
    assert.deepEqual(counts(summary.tg_messages), { ...empty, remaining: 1 })
    assert.equal((await usersOf(db)).length, 12)
    assert.equal((await messagesOf(db)).length, 1)
    checked.push("over the safety limit, deletes nothing and stops")
  })

  // --- Stale indexes left by old pods are repaired, without touching the values.
  await scenario("index", async (db) => {
    const sealed = (userId: number, column: "first_name" | "username", value: string) =>
      userCipher.seal(value, userFieldContext(userId, column))
    await db.insert(s.users).values([
      // Someone else's index (a pod that didn't update it after a rename).
      {
        userId: 1,
        firstName: sealed(1, "first_name", "Sara"),
        username: sealed(1, "username", "sara_big"),
        usernameIndex: usernameIndex("sara_old"),
        isBot: false,
        updatedAt: march,
      },
      // No index at all.
      {
        userId: 2,
        firstName: sealed(2, "first_name", "Ugo"),
        username: sealed(2, "username", "ugo_x"),
        isBot: false,
        updatedAt: march,
      },
      // An index without a username.
      { userId: 3, firstName: sealed(3, "first_name", "Ada"), usernameIndex: usernameIndex("ada"), isBot: false },
    ])
    const before = await usersOf(db)

    const summary = await reencryptTelegramData(db)
    assert.equal(summary.status, "completed")
    assert.deepEqual(counts(summary.tg_users), { ...empty, converted: 3 })
    const after = await usersOf(db)
    assert.deepEqual(
      after.map((u) => u.usernameIndex),
      [usernameIndex("sara_big"), usernameIndex("ugo_x"), null]
    )
    assert.deepEqual(
      after.map(({ usernameIndex: _, ...rest }) => rest),
      before.map(({ usernameIndex: _, ...rest }) => rest)
    )
    assert.deepEqual(counts((await reencryptTelegramData(db)).tg_users), empty)
    checked.push("repairs stale username indexes")
  })

  // --- Another instance holds the lock: this run stops without changing anything.
  await scenario("lock", async (db) => {
    await db.insert(s.users).values({ userId: 1, firstName: legacyUser("Attesa"), isBot: false })
    const holder = await db.$client.reserve()
    try {
      await holder`begin`
      await holder`select pg_advisory_xact_lock(198074, 3)`
      const summary = await reencryptTelegramData(db)
      assert.equal(summary.status, "locked")
      assert.deepEqual(counts(summary.tg_users), { ...empty, remaining: 1 })
      await holder`rollback`
    } finally {
      holder.release()
    }
    assert.equal((await reencryptTelegramData(db)).tg_users.converted, 1)
    checked.push("stops when another instance holds the lock")
  })

  // --- A query fails mid-batch (here a lock timeout, as a deadlock with the bot or a closing pool would): the run
  // stops, and its logs name the table, the row and the error code, never a value the query carried.
  await scenario("query_error", async (db) => {
    await db.insert(s.users).values([
      { userId: 1, firstName: legacyUser("Uno"), username: legacyUser("uno_user"), isBot: false },
      { userId: 2, firstName: legacyUser("Due"), username: randomIv("tg.users", "Due_User"), isBot: false },
      { userId: 3, firstName: corrupt(legacyUser("Tre")), isBot: false },
    ])
    const stored = await usersOf(db)
    const values = stored.flatMap((u) => [u.firstName, u.username, u.usernameIndex]).filter((v) => v !== null)

    /** Runs the job while another connection holds a row lock on `userId`, and returns its logs. */
    const blockedBy = async (userId: number) => {
      const holder = await db.$client.reserve()
      let summary: Awaited<ReturnType<typeof reencryptTelegramData>> | undefined
      try {
        await holder`begin`
        await holder`select 1 from tg_users where user_id = ${userId} for update`
        const logs = await captureLogs(async () => {
          summary = await reencryptTelegramData(db)
        })
        await holder`rollback`
        return { summary: summary ?? assert.fail(), logs }
      } finally {
        holder.release()
      }
    }
    const assertNoValues = (logs: Record<string, unknown>[]) => {
      const text = logs.map((line) => JSON.stringify(line)).join("\n")
      for (const value of values) assert.ok(!text.includes(value), "a stored value is in the logs")
      assert.doesNotMatch(text, /v2\.k1\.|[0-9a-f]{24}:|params|failed query|update |delete from/i)
    }
    /** The error line: where the run stopped, and the error's name and codes. */
    const stopped = (logs: Record<string, unknown>[]) => {
      const line = logs.find((l) => String(l.msg).startsWith("[TG-REENCRYPT] stopped by an error"))
      const { query, name, code, errno } = (line?.error ?? {}) as Record<string, unknown>
      return { table: line?.table, id: line?.id, error: { query, name, code, errno } }
    }
    const lockTimeout = { query: true, name: "PostgresError", code: "ERR_POSTGRES_SERVER_ERROR", errno: "55P03" }

    // The compare-and-set update of user 2 waits for the lock, then times out: the batch rolls back.
    const update = await blockedBy(2)
    assert.equal(update.summary.status, "aborted")
    assert.deepEqual(counts(update.summary.tg_users), { ...empty, remaining: 3 })
    assertNoValues(update.logs)
    assert.deepEqual(stopped(update.logs), { table: "tg_users", id: "2", error: lockTimeout })
    assert.deepEqual(await usersOf(db), stored)

    // The batch converts users 1 and 2, then the delete of the undecryptable user 3 times out.
    const remove = await blockedBy(3)
    assert.equal(remove.summary.status, "aborted")
    assert.deepEqual(counts(remove.summary.tg_users), { ...empty, converted: 2, failed: 1, remaining: 1 })
    assertNoValues(remove.logs)
    assert.deepEqual(stopped(remove.logs), { table: "tg_users", id: "3", error: lockTimeout })

    const done = await reencryptTelegramData(db)
    assert.equal(done.status, "completed")
    assert.deepEqual(counts(done.tg_users), { ...empty, deleted: 1, failed: 1 })
    checked.push("logs no value carried by a query that fails, on update and on delete")
  })

  await scenario("delete_retry", async (db) => {
    const chatId = -1001
    const authorId = 1
    const corruptMessage = corrupt(legacyMessage("illeggibile"))
    const readableMessage = legacyMessage("leggibile")
    await db.insert(s.messages).values(
      Array.from({ length: 1200 }, (_, i) => ({
        chatId,
        messageId: i + 1,
        authorId,
        timestamp: lastWeek,
        message: i < 12 ? corruptMessage : readableMessage,
      }))
    )

    const holder = await db.$client.reserve()
    try {
      await holder`begin`
      await holder`select 1 from tg_messages where chat_id = ${chatId} and message_id = 1 for update`
      const first = await reencryptTelegramData(db)
      assert.equal(first.status, "aborted")
      assert.deepEqual(counts(first.tg_messages), { ...empty, converted: 1188, failed: 12, remaining: 12 })
      await holder`rollback`
    } finally {
      holder.release()
    }
    assert.equal((await db.select().from(s.reencryptDeleteApprovals)).length, 12)

    // Eleven unchanged candidates still exceed the fresh scan's threshold of ten. The
    // metadata edit invalidates the twelfth approval even though its ciphertext is the same.
    await db.update(s.messages).set({ authorId: 2 }).where(eq(s.messages.messageId, 12))
    const retry = await reencryptTelegramData(db)
    assert.equal(retry.status, "completed")
    assert.deepEqual(counts(retry.tg_messages), { ...empty, deleted: 11, failed: 12, skipped: 1, remaining: 1 })
    const rows = await messagesOf(db)
    assert.equal(rows.length, 1189)
    assert.equal(rows[0]?.messageId, 12)
    assert.equal(rows[0]?.message, corruptMessage)
    assert.equal(rows[0]?.authorId, 2)
    assert.deepEqual(await db.select().from(s.reencryptDeleteApprovals), [])

    const later = await reencryptTelegramData(db)
    assert.equal(later.status, "completed")
    assert.deepEqual(counts(later.tg_messages), { ...empty, deleted: 1, failed: 1 })
    checked.push("retries approved deletions after a lock timeout and skips a changed row")
  })

  console.log(JSON.stringify({ checked }))
} finally {
  for (const close of closers) await close().catch(() => undefined)
  for (const database of databases) await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`)
  await admin.close()
}
