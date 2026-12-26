import { sql } from "drizzle-orm"
import { bigint, check, index, timestamp, unique, varchar } from "drizzle-orm/pg-core"
import { timeColumns } from "@/db/columns"
import { createTable } from "../create-table"

/**
 * The permanent join code of every Telegram and WhatsApp group, the last part of its public URL (README.md, "Join
 * codes"). Triggers on `tg_groups` and `wa_groups` (drizzle/0087_group_join_links.sql) assign the code when a group is
 * added and mark it when the group is deleted, whoever writes. Never delete a row: that would free its code for another
 * group.
 */
export const groupJoinLinks = createTable.common(
  "group_join_links",
  {
    /** Six letters or digits, upper case, without the look-alikes 0, O, 1, I and L. */
    code: varchar({ length: 6 }).primaryKey(),
    platform: varchar({ length: 2 }).$type<"tg" | "wa">().notNull(),
    /** `tg_groups.telegram_id` or `wa_groups.group_id`. Not a foreign key: the code outlives the group's row. */
    groupId: bigint("group_id", { mode: "number" }).notNull(),
    /**
     * The invite link last pushed to the URL shortener; null while the code has no short URL there, empty while a write
     * to it is under way or its result was lost.
     */
    syncedTarget: varchar("synced_target", { length: 128 }),
    /** When the shortener last took this link or its removal, in the nightly full sync too. */
    syncedAt: timestamp("synced_at", { withTimezone: true }),
    /** When the group was deleted; null while it exists. */
    removedAt: timestamp("removed_at", { withTimezone: true }),
    /**
     * The invite the group had when it was deleted, without the scheme, query and trailing slash: a group added with it
     * is the same one, under another id.
     */
    removedLink: varchar("removed_link", { length: 128 }),

    ...timeColumns,
  },
  (t) => [
    unique("common_group_join_links_group_unique").on(t.platform, t.groupId),
    index("common_group_join_links_removed_link_idx")
      .on(t.platform, t.removedLink)
      .where(sql`${t.removedLink} IS NOT NULL`),
    check("common_group_join_links_code_check", sql`${t.code} ~ '^[2-9A-HJKMNP-Z]{6}$'`),
    check("common_group_join_links_platform_check", sql`${t.platform} IN ('tg', 'wa')`),
  ]
)
