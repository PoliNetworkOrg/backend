import { count, eq, type SQL, sql } from "drizzle-orm"
import { z } from "zod"
import { audit } from "@/audit/option"
import { DB, SCHEMA } from "@/db"
import { botReadOrDashboard, dashboard, SCOPE } from "@/idp/policies"
import { logger } from "@/logger"
import { createTRPCRouter, policy } from "@/trpc"
import { DecryptError } from "@/utils/cipher"
import { upsertMultipleSetSql } from "@/utils/db"
import {
  decryptUser,
  encryptUser,
  normalizeTelegramUsername,
  TgUserSchema,
  userCipher,
  usernameIndex,
} from "@/utils/users"

const s = SCHEMA.TG
const upsertSet = upsertMultipleSetSql(s.users, [
  "firstName",
  "lastName",
  "username",
  "usernameIndex",
  "langCode",
  "isBot",
])

/** The calendar day a user was first stored, in the association's time zone ("2026-10-11"). */
const creationDay = sql<string>`to_char(${s.users.createdAt} AT TIME ZONE 'Europe/Rome', 'YYYY-MM-DD')`

/** How many rows sharing a username lookup are checked: more than one only after a username moved between accounts. */
const USERNAME_CANDIDATES = 5

/**
 * The most recently updated user whose stored username, once decrypted, is `username`. Rows are first found by `where`
 * (the blind index, or the legacy ciphertext), then checked against the decrypted value, so a stale or copied index
 * never returns someone else. `decryptFailed` reports that a candidate could not be decrypted.
 */
async function findByUsername(username: string, where: SQL) {
  const rows = await DB.select()
    .from(s.users)
    .where(where)
    .orderBy(sql`${s.users.updatedAt} DESC NULLS LAST`, sql`${s.users.createdAt} DESC`)
    .limit(USERNAME_CANDIDATES)

  let decryptFailed = false
  for (const row of rows) {
    try {
      const user = await decryptUser(row)
      if (user.username === username) return { user, decryptFailed }
    } catch (error) {
      if (!(error instanceof DecryptError)) throw error
      logger.error({ error, userId: row.userId }, "error while decrypting a telegram user from table tg.users")
      decryptFailed = true
    }
  }
  return { user: null, decryptFailed }
}

const CreationHistorySchema = z.union([
  z.object({
    days: z.array(z.object({ date: z.string(), count: z.number().int().nonnegative() })),
    error: z.null(),
  }),
  z.object({
    error: z.literal("INTERNAL_SERVER_ERROR"),
    days: z.null().optional(),
  }),
])

export default createTRPCRouter({
  getAll: policy(dashboard("tg:users:read")).query(async () => {
    try {
      const res = await DB.select().from(s.users)
      const decryptedUsers = await Promise.all(res.map((user) => decryptUser(user).catch(() => null)))

      return {
        users: decryptedUsers.filter((user) => user !== null),
        error: null,
      }
    } catch (error) {
      if (error instanceof DecryptError) {
        logger.error(error, "error while decrypting a telegram user from table tg.users")
        return { error: "DECRYPT_ERROR" }
      }

      return { error: "INTERNAL_SERVER_ERROR" }
    }
  }),

  /**
   * How many Telegram users were first stored on each day, from `created_at`, oldest day first. Days without new users
   * are omitted. Only dates and counts leave the database: the dashboard charts user growth without loading or
   * decrypting the users themselves.
   */
  getCreationHistory: policy(dashboard("tg:users:read"))
    .output(CreationHistorySchema)
    .query(async () => {
      try {
        const days = await DB.select({ date: creationDay, count: count() })
          .from(s.users)
          .groupBy(creationDay)
          .orderBy(creationDay)

        return { days, error: null }
      } catch (error) {
        logger.error(error, "error while counting telegram users by creation day")
        return { error: "INTERNAL_SERVER_ERROR" as const }
      }
    }),

  get: policy(botReadOrDashboard("tg:users:read"))
    .input(z.object({ userId: z.number() }))
    .output(
      z.union([
        z.object({
          user: TgUserSchema,
          error: z.null(),
        }),
        z.object({
          error: z.enum(["NOT_FOUND", "INTERNAL_SERVER_ERROR", "DECRYPT_ERROR"]),
          user: z.null().optional(),
        }),
      ])
    )
    .query(async ({ input }) => {
      try {
        const res = await DB.select().from(s.users).where(eq(s.users.userId, input.userId)).limit(1)
        if (res.length === 0) return { error: "NOT_FOUND" }

        const user = await decryptUser(res[0])

        return {
          user,
          error: null,
        }
      } catch (error) {
        if (error instanceof DecryptError) {
          logger.error(error, "error while decrypting a telegram user from table tg.users")
          return { error: "DECRYPT_ERROR" }
        }

        return { error: "INTERNAL_SERVER_ERROR" }
      }
    }),

  getByUsername: policy(botReadOrDashboard("tg:users:read"))
    .input(z.object({ username: z.string() }))
    .output(
      z.union([
        z.object({
          user: TgUserSchema,
          error: z.null(),
        }),
        z.object({
          error: z.enum(["NOT_FOUND", "INTERNAL_SERVER_ERROR", "DECRYPT_ERROR"]),
          user: z.null().optional(),
        }),
      ])
    )
    .query(async ({ input }) => {
      const username = normalizeTelegramUsername(input.username)
      if (!username) return { error: "NOT_FOUND" }

      try {
        // The newest holder of a username wins only among rows with an index: while an older release that writes none
        // runs next to this one (a rolling deploy or a rollback), an indexed former holder hides a newer unindexed one.
        let found = await findByUsername(username, eq(s.users.usernameIndex, usernameIndex(username)))
        if (!found.user) {
          // Rows written before the blind index existed have none until they are rewritten or re-encrypted
          // (backend#136): find them by their deterministic legacy ciphertext.
          const legacy = await findByUsername(username, eq(s.users.username, userCipher.legacyEncrypt(username)))
          found = { user: legacy.user, decryptFailed: found.decryptFailed || legacy.decryptFailed }
        }

        if (found.user) return { user: found.user, error: null }
        return { error: found.decryptFailed ? "DECRYPT_ERROR" : "NOT_FOUND" }
      } catch (error) {
        logger.error(error, "error while looking up a telegram user by username")
        return { error: "INTERNAL_SERVER_ERROR" }
      }
    }),

  add: policy({ service: { scope: SCOPE.tgIngest } })
    .meta(audit.none("The bot's ingestion of the users it sees, not changes made by someone"))
    .input(z.object({ users: z.array(TgUserSchema) }))
    .output(
      z.union([
        z.object({
          error: z.union([z.null(), z.enum(["INTERNAL_SERVER_ERROR", "ENCRYPT_ERROR"])]),
        }),
      ])
    )
    .mutation(async ({ input }) => {
      try {
        // Rows are locked in user_id order, the order the re-encryption job converts them in, so the two don't deadlock.
        // (Its deletion of undecryptable rows goes in another order: a rare deadlock there aborts one side, and the bot
        // retries.)
        const users = (await Promise.all(input.users.map(encryptUser))).sort((a, b) => a.userId - b.userId)

        const res = await DB.insert(s.users)
          .values(users)
          .onConflictDoUpdate({
            target: s.users.userId,
            set: upsertSet,
          })
          .returning()

        if (!res || res.length === 0) return { error: "INTERNAL_SERVER_ERROR" }

        return { error: null }
      } catch (error) {
        if (error instanceof DecryptError) {
          logger.error(error, "error while encrypting a telegram user from table tg.users")
          return { error: "ENCRYPT_ERROR" }
        }

        return { error: "INTERNAL_SERVER_ERROR" }
      }
    }),
})
