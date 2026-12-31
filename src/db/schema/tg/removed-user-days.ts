import { date, integer } from "drizzle-orm/pg-core"
import { createTable } from "../create-table"

/**
 * For each day (Europe/Rome) on which users were first stored, how many of them the nightly retention job has deleted
 * since (`cleanTelegramUsers` in src/retention.ts), so that new users by day still count them. A count only: no ID or name.
 */
export const removedUserDays = createTable.tg("removed_user_days", {
  day: date("day", { mode: "string" }).primaryKey(),
  users: integer("users").notNull(),
})
