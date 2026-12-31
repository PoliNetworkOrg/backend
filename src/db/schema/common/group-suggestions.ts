import { sql } from "drizzle-orm"
import {
  bigint,
  check,
  foreignKey,
  index,
  integer,
  primaryKey,
  text,
  timestamp,
  unique,
  varchar,
} from "drizzle-orm/pg-core"
import { timeColumns } from "@/db/columns"
import {
  type LinkSource,
  SUGGESTION_CONFIDENCE,
  SUGGESTION_KIND,
  SUGGESTION_SOURCE,
  SUGGESTION_STATUS,
  type SuggestionConfidence,
  type SuggestionKind,
  type SuggestionSource,
  type SuggestionStatus,
} from "@/groups/suggestion-kinds"
import { createTable } from "../create-table"
import { groups } from "../tg/groups"
import { waGroups } from "../wa/groups"
import { groupLabels } from "./group-labels"

const oneOf = (values: readonly string[]) => sql.raw(values.map((value) => `'${value}'`).join(", "))

/**
 * Which Politecnico courses a course label is about (README.md, "Suggestions"): `didattica.….ingegneria-informatica-leonardo`
 * is 531 (and 358, the same course under the old regulation) at Milano Leonardo. A cohort label follows its course's
 * label unless it has rows of its own. `course_code` has no foreign key, like the catalogue's own.
 */
export const groupLabelCourses = createTable.common(
  "group_label_courses",
  {
    labelId: integer("label_id")
      .references(() => groupLabels.id, { onDelete: "cascade" })
      .notNull(),
    courseCode: integer("course_code").notNull(),
    /** As in `polimi_courses.campuses`; null when the label is about every campus of the course. */
    campus: text(),
    source: varchar({ length: 16 }).$type<LinkSource>().notNull(),
    createdBySub: text("created_by_sub"),

    ...timeColumns,
  },
  (t) => [
    primaryKey({ name: "common_group_label_courses_pk", columns: [t.labelId, t.courseCode] }),
    index("common_group_label_courses_course_idx").on(t.courseCode),
    check("common_group_label_courses_source_check", sql`${t.source} IN ('manual', ${oneOf(SUGGESTION_SOURCE)})`),
  ]
)

/**
 * Changes proposed for groups and labels, for a person to accept or reject (README.md, "Suggestions"). A row stays
 * after the decision: the unique key keeps its source from proposing the same thing again.
 */
export const groupSuggestions = createTable.common(
  "group_suggestions",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    kind: varchar({ length: 16 }).$type<SuggestionKind>().notNull(),
    /** The group, for every kind but `label_course`: `tg_groups.telegram_id` or `wa_groups.group_id`. */
    platform: varchar({ length: 2 }).$type<"tg" | "wa">(),
    groupId: bigint("group_id", { mode: "number" }),
    /** The label, for `label_course` only. */
    labelId: integer("label_id").references(() => groupLabels.id, { onDelete: "cascade" }),
    /** An exam code, a label, or a course code; `hide` for that kind, `no-reco` or `DUPLICATE_VALUE` for `no_reco`. */
    value: varchar({ length: 128 }).notNull(),
    /** The course whose edition of the exam the group is, or that a `label` is about; null for the other kinds. */
    courseCode: integer("course_code"),
    /** `label_course` only. */
    campus: text(),
    confidence: varchar({ length: 16 }).$type<SuggestionConfidence>().notNull(),
    source: varchar({ length: 16 }).$type<SuggestionSource>().notNull(),
    /** Why it was proposed, in English, for whoever decides. */
    reason: text().notNull(),
    status: varchar({ length: 16 }).$type<SuggestionStatus>().notNull().default("pending"),
    /** The account that decided; null while pending and when the matcher accepted it by itself. */
    decidedBy: text("decided_by"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    /**
     * `group_id` again, in one column per platform, only for the foreign keys: a group can't have suggestions unless it
     * exists, and they go when it is deleted, whoever deletes it.
     */
    tgGroupId: bigint("tg_group_id", { mode: "number" }).generatedAlwaysAs(
      sql`CASE WHEN platform = 'tg' THEN group_id END`
    ),
    waGroupId: bigint("wa_group_id", { mode: "number" }).generatedAlwaysAs(
      sql`CASE WHEN platform = 'wa' THEN group_id END`
    ),

    ...timeColumns,
  },
  (t) => [
    unique("common_group_suggestions_once")
      .on(t.platform, t.groupId, t.labelId, t.kind, t.value, t.source)
      .nullsNotDistinct(),
    foreignKey({
      name: "common_group_suggestions_tg_group_fk",
      columns: [t.tgGroupId],
      foreignColumns: [groups.telegramId],
    }).onDelete("cascade"),
    foreignKey({
      name: "common_group_suggestions_wa_group_fk",
      columns: [t.waGroupId],
      foreignColumns: [waGroups.id],
    }).onDelete("cascade"),
    index("common_group_suggestions_status_idx").on(t.status, t.id),
    check("common_group_suggestions_kind_check", sql`${t.kind} IN (${oneOf(SUGGESTION_KIND)})`),
    check("common_group_suggestions_platform_check", sql`${t.platform} IN ('tg', 'wa')`),
    check("common_group_suggestions_confidence_check", sql`${t.confidence} IN (${oneOf(SUGGESTION_CONFIDENCE)})`),
    check("common_group_suggestions_source_check", sql`${t.source} IN (${oneOf(SUGGESTION_SOURCE)})`),
    check("common_group_suggestions_status_check", sql`${t.status} IN (${oneOf(SUGGESTION_STATUS)})`),
    // A label's suggestion names the label, any other one a group.
    check(
      "common_group_suggestions_subject_check",
      sql`CASE WHEN ${t.kind} = 'label_course'
        THEN ${t.labelId} IS NOT NULL AND ${t.platform} IS NULL AND ${t.groupId} IS NULL
        ELSE ${t.labelId} IS NULL AND ${t.platform} IS NOT NULL AND ${t.groupId} IS NOT NULL END`
    ),
    check(
      "common_group_suggestions_decided_check",
      sql`(${t.status} = 'pending') = (${t.decidedAt} IS NULL) AND (${t.decidedBy} IS NULL OR ${t.decidedAt} IS NOT NULL)`
    ),
  ]
)
