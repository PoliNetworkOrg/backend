import { and, eq, inArray } from "drizzle-orm"
import type { DB } from "@/db"
import {
  courses as COURSES,
  examGroups as EXAM_GROUPS,
  groupExams as GROUP_EXAMS,
  trackExams as TRACK_EXAMS,
  trackGroups as TRACK_GROUPS,
} from "@/db/schema/polimi"

/* What tells apart the exams with one name (README.md, "Suggestions"): the courses that list each, and where. */

type Reader = Pick<typeof DB, "select" | "selectDistinct">

/** A course that lists an exam. Its old and its new regulation are one, under the new one's code. */
export type ExamCourse = {
  courseCode: number
  /** Null for a course that `polimi_courses` doesn't have. */
  name: string | null
  level: "bachelor" | "master" | "single-cycle" | null
  /** The study years whose tables list it; empty for an exam that is only in the course's elective groups. */
  studyYears: number[]
  cfu: number[]
  /** As the manifesti write them: "MI", "BV", "CR". */
  campuses: string[]
  /** ISO 639-1. */
  languages: string[]
}
export type ExamProgrammes = {
  /** Those that have it in a study year first, then by name. */
  courses: ExamCourse[]
  /** The tables open to many courses that list it: "SOFT SKILLS", "TAB ENHANCE". */
  sharedTables: string[]
}

type Place = {
  academicYear: number
  examCode: string
  cfu: number
  campus: string | null
  languages: string[]
}
type CoursePlace = Place & { courseCode: number; studyYear: number | null }

/** Where each exam is taught, in the newest loaded year that lists it. An exam no year lists is left out. */
export async function examProgrammes(db: Reader, examCodes: readonly string[]): Promise<Map<string, ExamProgrammes>> {
  const codes = [...new Set(examCodes)]
  if (codes.length === 0) return new Map()
  const inYears = await db
    .selectDistinct({
      academicYear: TRACK_EXAMS.academicYear,
      examCode: TRACK_EXAMS.examCode,
      cfu: TRACK_EXAMS.cfu,
      campus: TRACK_EXAMS.campus,
      languages: TRACK_EXAMS.languages,
      courseCode: TRACK_EXAMS.courseCode,
      studyYear: TRACK_EXAMS.studyYear,
    })
    .from(TRACK_EXAMS)
    .where(inArray(TRACK_EXAMS.examCode, codes))
  const inGroups = await db
    .selectDistinct({
      academicYear: GROUP_EXAMS.academicYear,
      examCode: GROUP_EXAMS.examCode,
      cfu: GROUP_EXAMS.cfu,
      campus: GROUP_EXAMS.campus,
      languages: GROUP_EXAMS.languages,
      groupId: GROUP_EXAMS.groupId,
      groupCode: EXAM_GROUPS.groupCode,
      crossProgramme: EXAM_GROUPS.crossProgramme,
    })
    .from(GROUP_EXAMS)
    .innerJoin(
      EXAM_GROUPS,
      and(eq(EXAM_GROUPS.academicYear, GROUP_EXAMS.academicYear), eq(EXAM_GROUPS.groupId, GROUP_EXAMS.groupId))
    )
    .where(inArray(GROUP_EXAMS.examCode, codes))
  const own = inGroups.filter((group) => !group.crossProgramme)
  const owners = own.length
    ? await db
        .selectDistinct({
          academicYear: TRACK_GROUPS.academicYear,
          groupId: TRACK_GROUPS.groupId,
          courseCode: TRACK_GROUPS.courseCode,
        })
        .from(TRACK_GROUPS)
        .where(inArray(TRACK_GROUPS.groupId, [...new Set(own.map((group) => group.groupId))]))
    : []
  const places: CoursePlace[] = [
    ...inYears,
    ...own.flatMap((group) =>
      owners
        .filter((owner) => owner.academicYear === group.academicYear && owner.groupId === group.groupId)
        .map(({ courseCode }) => ({ ...group, courseCode, studyYear: null }))
    ),
  ]
  const courseCodes = [...new Set(places.map((place) => place.courseCode))]
  const courses = courseCodes.length
    ? await db
        .select({ code: COURSES.code, name: COURSES.name, level: COURSES.level, regulation: COURSES.regulation })
        .from(COURSES)
        .where(inArray(COURSES.code, courseCodes))
    : []
  const courseOf = new Map(courses.map((course) => [course.code, course]))
  /** The same for a course's two regulations. */
  const identity = (courseCode: number) => {
    const course = courseOf.get(courseCode)
    return course ? `${course.level}|${course.name}` : String(courseCode)
  }
  const isOld = (courseCode: number) => Number(courseOf.get(courseCode)?.regulation === "270")

  return new Map(
    codes.flatMap((examCode) => {
      const listed = [...places, ...inGroups].filter((place) => place.examCode === examCode)
      if (listed.length === 0) return []
      const newest = Math.max(...listed.map((place) => place.academicYear))
      const isCurrent = (place: Place) => place.examCode === examCode && place.academicYear === newest
      const byCourse = Map.groupBy(places.filter(isCurrent), (place) => identity(place.courseCode))
      const taughtIn = [...byCourse.values()].map((rows): ExamCourse => {
        const [courseCode] = rows.map((row) => row.courseCode).sort((a, b) => isOld(a) - isOld(b) || b - a)
        const course = courseOf.get(courseCode)
        return {
          courseCode,
          name: course?.name ?? null,
          level: course?.level ?? null,
          studyYears: sorted(rows.flatMap((row) => row.studyYear ?? [])),
          cfu: sorted(rows.map((row) => row.cfu)),
          campuses: sorted(rows.flatMap((row) => row.campus ?? [])),
          languages: sorted(rows.flatMap((row) => row.languages)),
        }
      })
      taughtIn.sort(
        (a, b) =>
          Number(a.studyYears.length === 0) - Number(b.studyYears.length === 0) ||
          (a.name ?? "").localeCompare(b.name ?? "") ||
          a.courseCode - b.courseCode
      )
      const shared = inGroups.filter((group) => isCurrent(group) && group.crossProgramme)
      return [[examCode, { courses: taughtIn, sharedTables: sorted(shared.map((group) => group.groupCode)) }] as const]
    })
  )
}

/** Each value once, in order. */
const sorted = <T extends string | number>(values: readonly T[]): T[] =>
  [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
