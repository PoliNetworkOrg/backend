import { sql } from "drizzle-orm"
import { bigint, check, date, index, integer, primaryKey, varchar } from "drizzle-orm/pg-core"
import { createTable } from "../create-table"

/**
 * How many times each group's own short link was opened on each day (Europe/Rome): README.md, "Click signals". A total
 * only, and nothing about who clicked, so rows have no expiry (issue #205). Never add a column about visitors.
 */
export const groupSignalsDaily = createTable.common(
  "group_signals_daily",
  {
    platform: varchar({ length: 2 }).$type<"tg" | "wa">().notNull(),
    /** `tg_groups.telegram_id` or `wa_groups.group_id`. Not a foreign key: the totals outlive the group's row. */
    groupId: bigint("group_id", { mode: "number" }).notNull(),
    day: date({ mode: "string" }).notNull(),
    clicks: integer().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.platform, t.groupId, t.day] }),
    // The score reads the last weeks of every group.
    index("common_group_signals_daily_day_idx").on(t.day),
    check("common_group_signals_daily_platform_check", sql`${t.platform} IN ('tg', 'wa')`),
    check("common_group_signals_daily_clicks_check", sql`${t.clicks} >= 0`),
  ]
)
