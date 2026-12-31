import { eq, inArray } from "drizzle-orm"
import type { DB } from "@/db"
import { groupLabels } from "@/db/schema/common/group-labels"
import { groupLabelCourses } from "@/db/schema/common/group-suggestions"
import { tgGroupExamLinks, tgGroupLabelRelations, groups as tgGroups } from "@/db/schema/tg/groups"
import { waGroupExamLinks, waGroupLabelRelations, waGroups } from "@/db/schema/wa/groups"
import { LEVELS, parseCourseLabel } from "@/groups/matchers/courses"
import {
  type CatalogueCourse,
  PROMOTION_GROUP_TITLE_MAX,
  type PromotionPlatform,
  type PromotionTarget,
  promotionPlatform,
} from "./contract"
import { degreeCodes } from "./courses"

// The groups a promotion names, of both platforms: Telegram's by chat ID, WhatsApp's by their ID in the directory.

export type GroupRef = { platform: PromotionPlatform; id: number }
export const groupKey = ({ platform, id }: GroupRef) => `${platform}:${id}`
/** Telegram's first, then WhatsApp's, each ascending: the order their locks are taken in. */
export const byGroup = (a: GroupRef, b: GroupRef) => a.platform.localeCompare(b.platform) || a.id - b.id
export const uniqueGroups = <T extends GroupRef>(groups: readonly T[]) => [
  ...new Map(groups.map((group) => [groupKey(group), group])).values(),
]

/** What the directory says about a group. */
export type DirectoryGroup = GroupRef & {
  title: string
  hide: boolean
  /** The courses its labels are about. */
  courses: number[]
  /** The levels whose general groups it is one of, from its labels: none when one of them names a course. */
  levels: CatalogueCourse["level"][]
  /** The exams it is linked to; with a course, that course's edition only. */
  exams: { examCode: string; courseCode: number | null }[]
}

/** The groups chosen for a target: none for the kinds without groups, and in a request saved before the choice existed. */
export const chosenGroups = (target: PromotionTarget) => ("groups" in target ? (target.groups ?? []) : [])

/** A title as a request keeps it, and as a reviewer can confirm it. */
export const groupTitle = (title: string) => title.trim().slice(0, PROMOTION_GROUP_TITLE_MAX).trim().toWellFormed()

/** Whether a link or a label ties a group to its target's exam, course or level. */
export function isLinkedToTarget(
  group: DirectoryGroup,
  target: PromotionTarget,
  catalogue: readonly CatalogueCourse[],
  /** The courses whose tracks list each exam. */
  examCourses: ReadonlyMap<string, readonly number[]>
) {
  switch (target.kind) {
    case "levelGeneral":
      // A course's group, whatever else its labels say, is not one of the level's general groups, which cost less.
      return (
        !group.courses.length &&
        group.levels.some((level) =>
          target.level === "bachelor-master" ? level !== "single-cycle" : level === target.level
        )
      )
    case "courseAll": {
      const degree = degreeCodes([target.courseCode], catalogue)
      return (
        group.courses.some((code) => degree.has(code)) ||
        group.exams.some(({ examCode, courseCode }) =>
          courseCode === null
            ? (examCourses.get(examCode) ?? []).some((code) => degree.has(code))
            : degree.has(courseCode)
        )
      )
    }
    case "examGroup": {
      const degree = target.courseCode === null ? null : degreeCodes([target.courseCode], catalogue)
      return group.exams.some(
        ({ examCode, courseCode }) =>
          examCode === target.examCode && (!degree || courseCode === null || degree.has(courseCode))
      )
    }
    default:
      return true
  }
}

const TABLES = {
  tg: { groups: tgGroups, id: tgGroups.telegramId, labels: tgGroupLabelRelations, exams: tgGroupExamLinks },
  wa: { groups: waGroups, id: waGroups.id, labels: waGroupLabelRelations, exams: waGroupExamLinks },
}
type Reader = Pick<typeof DB, "select">
const idsOf = (refs: readonly GroupRef[], platform: PromotionPlatform) =>
  refs.filter((ref) => ref.platform === platform).map(({ id }) => id)

/** Which of these are Telegram groups the bot is in, or WhatsApp groups of the directory, by `groupKey`. */
export async function knownGroups(reader: Reader, refs: readonly GroupRef[]): Promise<Set<string>> {
  const known = new Set<string>()
  for (const platform of promotionPlatform.options) {
    const { groups, id } = TABLES[platform]
    const ids = idsOf(refs, platform)
    if (!ids.length) continue
    for (const row of await reader.select({ id }).from(groups).where(inArray(id, ids)))
      known.add(groupKey({ platform, id: row.id }))
  }
  return known
}

/** What the directory knows of these groups, by `groupKey`: a group that does not exist is missing. */
export async function readDirectoryGroups(
  reader: Reader,
  refs: readonly GroupRef[]
): Promise<Map<string, DirectoryGroup>> {
  const found = new Map<string, DirectoryGroup>()
  const labelled: { key: string; label: string }[] = []
  for (const platform of promotionPlatform.options) {
    const { groups, id, labels, exams } = TABLES[platform]
    const ids = idsOf(refs, platform)
    if (!ids.length) continue
    const [rows, labelRows, examRows] = await Promise.all([
      reader.select({ id, title: groups.title, hide: groups.hide }).from(groups).where(inArray(id, ids)),
      reader
        .select({ id: labels.groupId, label: groupLabels.label })
        .from(labels)
        .innerJoin(groupLabels, eq(groupLabels.id, labels.labelId))
        .where(inArray(labels.groupId, ids)),
      reader
        .select({ id: exams.groupId, examCode: exams.examCode, courseCode: exams.courseCode })
        .from(exams)
        .where(inArray(exams.groupId, ids)),
    ])
    for (const row of rows)
      found.set(groupKey({ platform, id: row.id }), {
        ...row,
        platform,
        title: groupTitle(row.title),
        courses: [],
        levels: [],
        exams: examRows
          .filter((link) => link.id === row.id)
          .map(({ examCode, courseCode }) => ({ examCode, courseCode })),
      })
    labelled.push(...labelRows.map((row) => ({ key: groupKey({ platform, id: row.id }), label: row.label })))
  }
  // A cohort's label is about the courses of its course's label, unless it has its own.
  const pathOf = (label: string) => parseCourseLabel(label)?.path ?? label
  const paths = [...new Set(labelled.flatMap(({ label }) => [label, pathOf(label)]))]
  const courses = paths.length
    ? await reader
        .select({ label: groupLabels.label, courseCode: groupLabelCourses.courseCode })
        .from(groupLabelCourses)
        .innerJoin(groupLabels, eq(groupLabels.id, groupLabelCourses.labelId))
        .where(inArray(groupLabels.label, paths))
    : []
  const ofCourse = new Set<string>()
  for (const { key, label } of labelled) {
    const group = found.get(key)
    if (!group) continue
    const own = courses.filter((row) => row.label === label)
    const about = own.length ? own : courses.filter((row) => row.label === pathOf(label))
    group.courses.push(...about.map((row) => row.courseCode))
    // Only `didattica.<school>.<level>`: a label under it names a course, even before it is linked to one.
    const [root, , level, course] = label.split(".")
    if (root !== "didattica" || !level) continue
    if (course) ofCourse.add(key)
    else if (Object.hasOwn(LEVELS, level)) group.levels.push(LEVELS[level])
  }
  for (const [key, group] of found) if (ofCourse.has(key)) group.levels = []
  return found
}
