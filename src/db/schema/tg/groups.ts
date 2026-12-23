import { bigint, boolean, integer, primaryKey, timestamp, varchar } from "drizzle-orm/pg-core"
import { timeColumns } from "@/db/columns"
import { groupLabels } from "../common/group-labels"
import { createTable } from "../create-table"

export const groups = createTable.tg("groups", {
  telegramId: bigint("telegram_id", { mode: "number" }).primaryKey(),
  title: varchar("title").notNull(),
  tag: varchar("tag"),
  link: varchar("link", { length: 128 }).unique(),
  hide: boolean("hide").notNull().default(false),

  ...timeColumns,
})

/**
 * When each deleted group was added and removed, so that the number of groups over time counts it too. The
 * `tg_groups_removed` trigger (drizzle/0082_dashboard_history.sql) writes a row for every group deleted, whoever deletes
 * it. A chat that migrated to a supergroup leaves here and comes back in `tg_groups` with its new id.
 */
export const removedGroups = createTable.tg("removed_groups", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  telegramId: bigint("telegram_id", { mode: "number" }).notNull(),
  addedAt: timestamp("added_at", { precision: 0, withTimezone: true }).notNull(),
  removedAt: timestamp("removed_at", { precision: 0, withTimezone: true }).notNull(),
})

export const tgGroupLabelRelations = createTable.tg(
  "group_label_relations",
  {
    groupId: bigint("group_id", { mode: "number" })
      .references(() => groups.telegramId, { onDelete: "cascade" })
      .notNull(),
    labelId: integer("label_id")
      .references(() => groupLabels.id)
      .notNull(),

    ...timeColumns,
  },
  (t) => [primaryKey(t.groupId, t.labelId)]
)
