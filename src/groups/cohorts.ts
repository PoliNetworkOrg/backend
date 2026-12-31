import { asc, eq } from "drizzle-orm"
import { type DB, SCHEMA } from "@/db"
import { courses as COURSES } from "@/db/schema/polimi"
import { type CourseTarget, cohortSegment, courseTargets } from "./matchers/course-titles"

/* The yearly rollover (README.md, "Rollover"): which courses still need a group for the new cohort. */

const LABELS = SCHEMA.COMMON.groupLabels
const LABEL_COURSES = SCHEMA.COMMON.groupLabelCourses
const SUGGESTIONS = SCHEMA.COMMON.groupSuggestions

export type MissingCohorts = {
  academicYear: number
  /** The label segment of the cohort, `26-27`. */
  cohort: string
  /** The course labels without a visible group for the cohort. A label no course is known for has no `courses`. */
  labels: { label: string; courses: CohortCourse[] }[]
  /** The courses that take first-year students and have no label at all. */
  unlabelled: CohortCourse[]
  /**
   * The labels whose courses are the matcher's guess, whether or not they have a group. A wrong guess can keep a course
   * out of the lists above, so a person decides on these first.
   */
  unconfirmed: { label: string; courses: CohortCourse[] }[]
}
type CohortCourse = Pick<typeof COURSES.$inferSelect, "name" | "level" | "campuses"> & { courseCode: number }

/** The courses with no visible group for the cohort that starts in `academicYear`, without those that have ended. */
export async function missingCohorts(
  db: Pick<typeof DB, "select" | "selectDistinct">,
  academicYear: number
): Promise<MissingCohorts> {
  const { groups: TG_GROUPS, tgGroupLabelRelations: TG_LABELS } = SCHEMA.TG
  const { waGroups: WA_GROUPS, waGroupLabelRelations: WA_LABELS } = SCHEMA.WA
  const [courses, labels, links, refused, tg, wa] = await Promise.all([
    db.select().from(COURSES).orderBy(asc(COURSES.code)),
    db.select({ labelId: LABELS.id, label: LABELS.label }).from(LABELS).orderBy(asc(LABELS.label)),
    db.select().from(LABEL_COURSES),
    db
      .select({ kind: SUGGESTIONS.kind, labelId: SUGGESTIONS.labelId, value: SUGGESTIONS.value })
      .from(SUGGESTIONS)
      .where(eq(SUGGESTIONS.status, "rejected")),
    db
      .selectDistinct({ labelId: TG_LABELS.labelId })
      .from(TG_LABELS)
      .innerJoin(TG_GROUPS, eq(TG_GROUPS.telegramId, TG_LABELS.groupId))
      .where(eq(TG_GROUPS.hide, false)),
    db
      .selectDistinct({ labelId: WA_LABELS.labelId })
      .from(WA_LABELS)
      .innerJoin(WA_GROUPS, eq(WA_GROUPS.id, WA_LABELS.groupId))
      .where(eq(WA_GROUPS.hide, false)),
  ])
  const cohort = cohortSegment(academicYear)
  const inUse = new Set([...tg, ...wa].map((row) => row.labelId))
  const withGroup = new Set(labels.filter(({ labelId }) => inUse.has(labelId)).map(({ label }) => label))
  const targets = courseTargets(
    labels,
    courses.map((course) => ({ ...course, courseCode: course.code })),
    links,
    new Set(refused.flatMap((row) => (row.kind === "label_course" ? [`${row.labelId}:${row.value}`] : [])))
  )

  // Bun returns an `integer[]` as an `Int32Array`, which has no trouble with `includes`.
  const open = courses.filter((course) => course.active && course.activeYears.includes(1))
  const shown = ({ code, name, level, campuses }: (typeof open)[number]) => ({
    courseCode: code,
    name,
    level,
    campuses,
  })
  const coursesOf = (target: CourseTarget) => open.filter((course) => target.courseCodes.has(course.code))
  return {
    academicYear,
    cohort,
    labels: targets
      .map((target) => ({ target, courses: coursesOf(target) }))
      .filter(
        ({ target, courses: taught }) =>
          (taught.length > 0 || target.courseCodes.size === 0) && !withGroup.has(`${target.path}.${cohort}`)
      )
      .map(({ target, courses: taught }) => ({ label: target.path, courses: taught.map(shown) })),
    unlabelled: open.filter((course) => !targets.some((target) => target.courseCodes.has(course.code))).map(shown),
    unconfirmed: targets
      .filter((target) => !target.confirmed && target.courseCodes.size > 0)
      .map((target) => ({
        label: target.path,
        courses: courses.filter((course) => target.courseCodes.has(course.code)).map(shown),
      })),
  }
}
