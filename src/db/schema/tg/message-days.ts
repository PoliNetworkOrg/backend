import { date, integer } from "drizzle-orm/pg-core"
import { createTable } from "../create-table"

/**
 * How many messages were sent on each day (Europe/Rome). `tg_messages` keeps a week, so the nightly retention job counts
 * its days here before deleting them (`countMessageDays` in src/retention.ts). A count only: no chat, author or text.
 */
export const messageDays = createTable.tg("message_days", {
  day: date("day", { mode: "string" }).primaryKey(),
  messages: integer("messages").notNull(),
})
