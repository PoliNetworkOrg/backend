import { bigint, boolean, index, integer, primaryKey, varchar } from "drizzle-orm/pg-core"
import { timeColumns } from "@/db/columns"
import { groupLabels } from "../common/group-labels"
import { createTable } from "../create-table"
import { examLinkChecks, examLinkColumns } from "../exam-links"

export const waGroups = createTable.wa("groups", {
  id: bigint("group_id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  title: varchar("title").notNull(),
  link: varchar("link", { length: 128 }).unique(),
  hide: boolean("hide").default(false).notNull(),

  ...timeColumns,
})

export const waGroupLabelRelations = createTable.wa(
  "group_label_relations",
  {
    groupId: bigint("group_id", { mode: "number" })
      .references(() => waGroups.id, { onDelete: "cascade" })
      .notNull(),
    labelId: integer("label_id")
      .references(() => groupLabels.id)
      .notNull(),

    ...timeColumns,
  },
  (t) => [primaryKey(t.groupId, t.labelId)]
)

/** The exams a group is for. A group can cover several, and an exam can have several groups ("Analisi 1 ~ A-CM"). */
export const waGroupExamLinks = createTable.wa(
  "group_exam_links",
  {
    groupId: bigint("group_id", { mode: "number" })
      .references(() => waGroups.id, { onDelete: "cascade" })
      .notNull(),
    ...examLinkColumns(),
  },
  (t) => [
    primaryKey({ name: "wa_group_exam_links_pk", columns: [t.groupId, t.examCode] }),
    index("wa_group_exam_links_exam_idx").on(t.examCode),
    ...examLinkChecks("wa_group_exam_links", t),
  ]
)
