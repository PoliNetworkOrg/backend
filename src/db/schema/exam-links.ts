import { sql } from "drizzle-orm"
import { check, integer, type PgColumn, text, varchar } from "drizzle-orm/pg-core"
import { timeColumns } from "@/db/columns"
import { LINK_SOURCE, type LinkSource } from "@/groups/suggestion-kinds"

/** What `tg_group_exam_links` and `wa_group_exam_links` say about a link, next to their group (README.md, "Exam links"). */
export const examLinkColumns = () => ({
  /** `polimi_exams.exam_code`, without a foreign key: each year's import replaces that year's exams. */
  examCode: text("exam_code").notNull(),
  /** Set when the group is one course's edition of an exam other courses share: "Fisica Tecnica [Gestionale]". */
  courseCode: integer("course_code"),
  source: varchar({ length: 16 }).$type<LinkSource>().notNull(),
  /** The account that made the link or accepted it; null when the matcher accepted it by itself. */
  createdBySub: text("created_by_sub"),
  modifiedBySub: text("modified_by_sub"),

  ...timeColumns,
})

export const examLinkChecks = (table: string, t: { examCode: PgColumn; source: PgColumn }) => [
  check(`${table}_exam_code_check`, sql`${t.examCode} ~ '^[0-9]{6}$'`),
  check(
    `${table}_source_check`,
    sql`${t.source} IN (${sql.raw(LINK_SOURCE.map((source) => `'${source}'`).join(", "))})`
  ),
]
