import z from "zod"
import type { SCHEMA } from "@/db"
import { BlindIndex, type CipherContext, FieldCipher } from "./cipher"

export const userCipher = new FieldCipher("tg.users")
const usernameBlindIndex = new BlindIndex("tg.users.username")

type UserColumn = "first_name" | "last_name" | "username"

/** The cipher context of one encrypted `tg_users` column, for the row with this Telegram ID. */
export function userFieldContext(userId: number | bigint | string, column: UserColumn): CipherContext {
  return ["tg_users", userId, column]
}

/**
 * A Telegram username as `tg_users` stores and looks it up: trimmed, without a leading `@`, lowercased. `null` if it
 * isn't a valid username (5 to 32 letters, digits and underscores for regular ones, shorter for collectible ones).
 * Validation comes before lowercasing, so non-ASCII letters that lowercase to ASCII (the Kelvin sign) are rejected.
 */
export function normalizeTelegramUsername(raw: string): string | null {
  const username = raw.trim().replace(/^@/, "")
  return /^[A-Za-z0-9_]{1,32}$/.test(username) ? username.toLowerCase() : null
}

/** The blind index of a normalized username, stored in `tg_users.username_index` to find users by username. */
export function usernameIndex(normalized: string): string {
  return usernameBlindIndex.digest(normalized)
}

export const TgUserSchema = z.object({
  id: z.number(),
  firstName: z.string().max(64),
  lastName: z.string().max(64).optional(),
  username: z.string().max(32).optional(),
  isBot: z.boolean(),
  langCode: z.string().max(35).optional(),
})

/**
 * Decrypts a stored user. A missing last name or username is NULL; any other value, `""` included, must be a v2 payload
 * (the legacy format stored `""` as itself, and backend#136 part 2's job turned those into NULL).
 *
 * @throws DecryptError if a value can't be decrypted.
 */
export async function decryptUser(dbUser: typeof SCHEMA.TG.users.$inferSelect): Promise<z.infer<typeof TgUserSchema>> {
  const [firstName, lastName, username] = await Promise.all([
    userCipher.decrypt(dbUser.firstName, userFieldContext(dbUser.userId, "first_name")),
    dbUser.lastName === null
      ? undefined
      : userCipher.decrypt(dbUser.lastName, userFieldContext(dbUser.userId, "last_name")),
    dbUser.username === null
      ? undefined
      : userCipher.decrypt(dbUser.username, userFieldContext(dbUser.userId, "username")),
  ])

  return {
    id: dbUser.userId,
    firstName,
    lastName,
    username,
    isBot: dbUser.isBot,
    langCode: dbUser.langCode ?? undefined,
  }
}

export async function encryptUser(tgUser: z.infer<typeof TgUserSchema>): Promise<typeof SCHEMA.TG.users.$inferInsert> {
  // A value that isn't a valid username is not stored: it could never be looked up, and it could overflow the column.
  const username = tgUser.username ? normalizeTelegramUsername(tgUser.username) : null
  const [firstName, lastName, encryptedUsername] = await Promise.all([
    userCipher.encrypt(tgUser.firstName, userFieldContext(tgUser.id, "first_name")),
    tgUser.lastName ? userCipher.encrypt(tgUser.lastName, userFieldContext(tgUser.id, "last_name")) : undefined,
    username ? userCipher.encrypt(username, userFieldContext(tgUser.id, "username")) : null,
  ])

  return {
    firstName,
    lastName,
    username: encryptedUsername,
    usernameIndex: username ? usernameIndex(username) : null,
    userId: tgUser.id,
    langCode: tgUser.langCode ?? null,
    isBot: tgUser.isBot,
  }
}
