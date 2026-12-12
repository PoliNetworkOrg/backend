import { inArray } from "drizzle-orm"
import type { DB } from "@/db"
import { users } from "@/db/schema/tg/users"
import { logger } from "@/logger"
import { userCipher, userFieldContext } from "@/utils/users"

/**
 * The current username of each of these Telegram users in `tg_users`, which the bot keeps up to date, by Telegram ID:
 * `null` for a user without one. Users the bot never saw are left out, and so is one whose username can't be decrypted.
 */
export function telegramUsernames(db: Pick<typeof DB, "select">) {
  return async (ids: string[]) => {
    const numeric = ids
      .filter((id) => /^\d{1,16}$/.test(id))
      .map(Number)
      .filter(Number.isSafeInteger)
    if (!numeric.length) return new Map<string, string | null>()
    const rows = await db
      .select({ id: users.userId, username: users.username })
      .from(users)
      .where(inArray(users.userId, numeric))
    const found = await Promise.all(
      rows.map(async (row) => {
        if (row.username === null) return [String(row.id), null] as const
        try {
          return [String(row.id), await userCipher.decrypt(row.username, userFieldContext(row.id, "username"))] as const
        } catch (error) {
          logger.warn({ error, telegramId: row.id }, "[PEOPLE] cannot decrypt a Telegram username")
          return null
        }
      })
    )
    return new Map(found.filter((entry) => entry !== null))
  }
}
