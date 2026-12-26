import { bigint, boolean, index, integer, primaryKey, timestamp, varchar } from "drizzle-orm/pg-core"
import { timeColumns } from "@/db/columns"
import { groupLabels } from "../common/group-labels"
import { createTable } from "../create-table"
import { examLinkChecks, examLinkColumns } from "../exam-links"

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
 * it. A chat that migrated to a supergroup isn't here: `tg.groups.create` keeps its first date on the new id. Those that
 * migrated before it did are, and came back in `tg_groups` as new.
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

/** The exams a group is for. A group can cover several, and an exam can have several groups ("Analisi 1 ~ A-CM"). */
export const tgGroupExamLinks = createTable.tg(
  "group_exam_links",
  {
    groupId: bigint("group_id", { mode: "number" })
      .references(() => groups.telegramId, { onDelete: "cascade" })
      .notNull(),
    ...examLinkColumns(),
  },
  (t) => [
    primaryKey({ name: "tg_group_exam_links_pk", columns: [t.groupId, t.examCode] }),
    index("tg_group_exam_links_exam_idx").on(t.examCode),
    ...examLinkChecks("tg_group_exam_links", t),
  ]
)
