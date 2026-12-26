import { count, eq, sql } from "drizzle-orm"
import { unionAll } from "drizzle-orm/pg-core"
import { z } from "zod"
import { audit } from "@/audit/option"
import { DB, SCHEMA } from "@/db"
import { botReadOrDashboard, dashboard, SCOPE } from "@/idp/policies"
import { logger } from "@/logger"
import { createTRPCRouter, policy } from "@/trpc"
import { DecryptError } from "@/utils/cipher"
import { CountSchema, countRows } from "@/utils/count"
import { upsertMultipleSetSql } from "@/utils/db"
import { decryptUser, encryptUser, normalizeTelegramUsername, TgUserSchema, usernameIndex } from "@/utils/users"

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
 * The most recently updated user whose stored username, once decrypted, is `username` (normalized). Rows are first found
 * by the blind index, then checked against the decrypted value, so a stale or copied index never returns someone else.
 * `decryptFailed` reports that a candidate could not be decrypted.
 */
async function findByUsername(username: string) {
  const rows = await DB.select()
    .from(s.users)
    .where(eq(s.users.usernameIndex, usernameIndex(username)))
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
   * How many Telegram users are stored, readable or not: `getAll` leaves out those it cannot decrypt, so its length can
   * be lower. Shown as "Stored Telegram users". Counts rows only, without reading or decrypting them.
   */
  storedCount: policy(dashboard("tg:users:read"))
    .output(CountSchema)
    .query(() => countRows(s.users)),

  /**
   * How many Telegram users were first stored on each day, from `created_at`, oldest day first. Days without new users
   * are omitted. Those deleted since for not being seen (`cleanTelegramUsers`) still count, from `tg_removed_user_days`,
   * so the days can add up to more than `storedCount`; someone who came back after that counts on both days. Only dates and counts leave the database: the dashboard charts user growth without loading or
   * decrypting the users themselves.
   */
  getCreationHistory: policy(dashboard("tg:users:read"))
    .output(CreationHistorySchema)
    .query(async () => {
      try {
        const added = unionAll(
          DB.select({ date: creationDay.as("date"), count: count().as("count") })
            .from(s.users)
            .groupBy(creationDay),
          DB.select({
            date: sql<string>`to_char(${s.removedUserDays.day}, 'YYYY-MM-DD')`.as("date"),
            count: s.removedUserDays.users,
          }).from(s.removedUserDays)
        ).as("added")
        const days = await DB.select({ date: added.date, count: sql<number>`sum(${added.count})::int` })
          .from(added)
          .groupBy(added.date)
          .orderBy(added.date)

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
        const found = await findByUsername(username)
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
        // Rows are locked in user_id order, so two concurrent upserts of overlapping users can't deadlock.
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
