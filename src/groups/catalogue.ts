import { and, asc, eq, inArray, max, sql } from "drizzle-orm"
import type { DB } from "@/db"
import {
  courses as COURSES,
  examGroups as EXAM_GROUPS,
  exams as EXAMS,
  groupExams as GROUP_EXAMS,
  trackExams as TRACK_EXAMS,
  trackGroups as TRACK_GROUPS,
  tracks as TRACKS,
} from "@/db/schema/polimi"
import { groups as TG_GROUPS, tgGroupExamLinks as TG_LINKS } from "@/db/schema/tg/groups"
import { waGroups as WA_GROUPS, waGroupExamLinks as WA_LINKS } from "@/db/schema/wa/groups"
import type { CatalogueCourse } from "./matchers/courses"
import type { CatalogueExam } from "./matchers/exams"
import type { GroupPlatform } from "./ranking"
import type { LinkSource } from "./suggestion-kinds"

type Reader = Pick<typeof DB, "select" | "selectDistinct">

/**
 * The courses that list each exam, in any loaded year: in a study year or in an elective group of their own.
 * Cross-programme groups (TAB ENHANCE, SOFT SKILLS) are left out, or every course would list their exams.
 */
export const examCourses = (db: Reader) => {
  const inYears = db
    .select({ examCode: sql<string>`${TRACK_EXAMS.examCode}`.as("exam_code"), courseCode: TRACK_EXAMS.courseCode })
    .from(TRACK_EXAMS)
  const inGroups = db
    .select({ examCode: sql<string>`${GROUP_EXAMS.examCode}`.as("exam_code"), courseCode: TRACK_GROUPS.courseCode })
    .from(TRACK_GROUPS)
    .innerJoin(
      EXAM_GROUPS,
      and(eq(EXAM_GROUPS.academicYear, TRACK_GROUPS.academicYear), eq(EXAM_GROUPS.groupId, TRACK_GROUPS.groupId))
    )
    .innerJoin(
      GROUP_EXAMS,
      and(eq(GROUP_EXAMS.academicYear, TRACK_GROUPS.academicYear), eq(GROUP_EXAMS.groupId, TRACK_GROUPS.groupId))
    )
    .where(eq(EXAM_GROUPS.crossProgramme, false))
  return inYears.union(inGroups)
}

/** Everything the matchers compare titles and labels with: every loaded year, since old groups keep old names. */
export async function loadCatalogue(db: Reader): Promise<{ courses: CatalogueCourse[]; exams: CatalogueExam[] }> {
  const courses = await db.select().from(COURSES).orderBy(asc(COURSES.code))
  const tracks = await db.selectDistinct({ courseCode: TRACKS.courseCode, trackCode: TRACKS.trackCode }).from(TRACKS)
  const names = await db
    .selectDistinct({ examCode: EXAMS.examCode, nameIt: EXAMS.nameIt, nameEn: EXAMS.nameEn })
    .from(EXAMS)
    .orderBy(asc(EXAMS.examCode), asc(EXAMS.nameIt), asc(EXAMS.nameEn))
  const listed = await examCourses(db)

  const tracksOf = Map.groupBy(tracks, (track) => track.courseCode)
  const coursesOf = Map.groupBy(listed, (row) => row.examCode)
  return {
    courses: courses.map((course) => ({
      courseCode: course.code,
      name: course.name,
      level: course.level,
      campuses: course.campuses,
      regulation: course.regulation,
      languages: course.languages,
      tracks: tracksOf.get(course.code)?.map((track) => track.trackCode) ?? [],
    })),
    exams: names.map((exam) => ({
      ...exam,
      courseCodes: coursesOf.get(exam.examCode)?.map((row) => row.courseCode) ?? [],
    })),
  }
}

export type LinkedGroup = {
  platform: GroupPlatform
  groupId: number
  title: string
  link: string | null
  hide: boolean
  /** Set when the group is only for this course's edition of the exam. */
  courseCode: number | null
  source: LinkSource
}

/** The groups linked to each of these exams, hidden ones included. */
export async function groupsOfExams(db: Reader, examCodes: string[]): Promise<Map<string, LinkedGroup[]>> {
  if (examCodes.length === 0) return new Map()
  const tg = await db
    .select({
      examCode: TG_LINKS.examCode,
      groupId: TG_LINKS.groupId,
      title: TG_GROUPS.title,
      link: TG_GROUPS.link,
      hide: TG_GROUPS.hide,
      courseCode: TG_LINKS.courseCode,
      source: TG_LINKS.source,
    })
    .from(TG_LINKS)
    .innerJoin(TG_GROUPS, eq(TG_GROUPS.telegramId, TG_LINKS.groupId))
    .where(inArray(TG_LINKS.examCode, examCodes))
    .orderBy(asc(TG_GROUPS.title), asc(TG_LINKS.groupId))
  const wa = await db
    .select({
      examCode: WA_LINKS.examCode,
      groupId: WA_LINKS.groupId,
      title: WA_GROUPS.title,
      link: WA_GROUPS.link,
      hide: WA_GROUPS.hide,
      courseCode: WA_LINKS.courseCode,
      source: WA_LINKS.source,
    })
    .from(WA_LINKS)
    .innerJoin(WA_GROUPS, eq(WA_GROUPS.id, WA_LINKS.groupId))
    .where(inArray(WA_LINKS.examCode, examCodes))
    .orderBy(asc(WA_GROUPS.title), asc(WA_LINKS.groupId))
  const byExam = new Map<string, LinkedGroup[]>()
  const add = (platform: GroupPlatform, rows: typeof tg) => {
    for (const { examCode, ...group } of rows)
      byExam.set(examCode, [...(byExam.get(examCode) ?? []), { platform, ...group }])
  }
  add("tg", tg)
  add("wa", wa)
  return byExam
}

/**
 * A course's exams in the newest loaded year that has the course (or in `academicYear`): each track's study years, the
 * elective groups they refer to, and every exam once with its linked groups. A track that lists the same rows as
 * another says so in `sameAs`, and has none of its own. Null when no loaded year has the course.
 */
export async function examsByCourse(db: Reader, input: { courseCode: number; academicYear?: number }) {
  const [{ year } = { year: null }] = await db
    .select({ year: max(TRACKS.academicYear) })
    .from(TRACKS)
    .where(
      and(
        eq(TRACKS.courseCode, input.courseCode),
        input.academicYear === undefined ? undefined : eq(TRACKS.academicYear, input.academicYear)
      )
    )
  if (year === null) return null

  const tracks = await db
    .select({ trackCode: TRACKS.trackCode, name: TRACKS.name, sameAs: TRACKS.sameAs })
    .from(TRACKS)
    .where(and(eq(TRACKS.academicYear, year), eq(TRACKS.courseCode, input.courseCode)))
    .orderBy(asc(TRACKS.trackCode))
  const inYears = await db
    .select()
    .from(TRACK_EXAMS)
    .where(and(eq(TRACK_EXAMS.academicYear, year), eq(TRACK_EXAMS.courseCode, input.courseCode)))
    .orderBy(asc(TRACK_EXAMS.trackCode), asc(TRACK_EXAMS.studyYear), asc(TRACK_EXAMS.position))
  const electives = await db
    .select({
      trackCode: TRACK_GROUPS.trackCode,
      studyYears: TRACK_GROUPS.studyYears,
      groupId: EXAM_GROUPS.groupId,
      groupCode: EXAM_GROUPS.groupCode,
      crossProgramme: EXAM_GROUPS.crossProgramme,
      externalProvider: EXAM_GROUPS.externalProvider,
    })
    .from(TRACK_GROUPS)
    .innerJoin(
      EXAM_GROUPS,
      and(eq(EXAM_GROUPS.academicYear, TRACK_GROUPS.academicYear), eq(EXAM_GROUPS.groupId, TRACK_GROUPS.groupId))
    )
    .where(and(eq(TRACK_GROUPS.academicYear, year), eq(TRACK_GROUPS.courseCode, input.courseCode)))
    .orderBy(asc(EXAM_GROUPS.groupCode), asc(EXAM_GROUPS.groupId), asc(TRACK_GROUPS.trackCode))
  const groupIds = [...new Set(electives.map((group) => group.groupId))]
  const inGroups = groupIds.length
    ? await db
        .select()
        .from(GROUP_EXAMS)
        .where(and(eq(GROUP_EXAMS.academicYear, year), inArray(GROUP_EXAMS.groupId, groupIds)))
        .orderBy(asc(GROUP_EXAMS.groupId), asc(GROUP_EXAMS.position))
    : []

  const examCodes = [...new Set([...inYears, ...inGroups].map((row) => row.examCode))]
  const names = examCodes.length
    ? await db
        .select({ examCode: EXAMS.examCode, nameIt: EXAMS.nameIt, nameEn: EXAMS.nameEn })
        .from(EXAMS)
        .where(and(eq(EXAMS.academicYear, year), inArray(EXAMS.examCode, examCodes)))
        .orderBy(asc(EXAMS.nameIt), asc(EXAMS.examCode))
    : []
  const groups = await groupsOfExams(db, examCodes)

  const placement = ({
    examCode,
    cfu,
    period,
    campus,
    languages,
    type,
  }: Omit<(typeof inGroups)[number], "groupId">) => ({
    examCode,
    cfu,
    period,
    campus,
    languages,
    type,
  })
  return {
    academicYear: year,
    courseCode: input.courseCode,
    tracks: tracks.map((track) => {
      const rows = inYears.filter((row) => row.trackCode === track.trackCode)
      return {
        ...track,
        years: [...Map.groupBy(rows, (row) => row.studyYear)].map(([studyYear, placed]) => ({
          studyYear,
          exams: placed.map((row) => ({ ...placement(row), optional: row.optional })),
        })),
        electives: electives
          .filter((group) => group.trackCode === track.trackCode)
          // Bun returns an `integer[]` as an `Int32Array`, which JSON writes as an object.
          .map(({ groupId, studyYears }) => ({ groupId, studyYears: Array.from(studyYears) })),
      }
    }),
    electiveGroups: groupIds.map((id) => {
      const { groupId, groupCode, crossProgramme, externalProvider } = electives.find(
        (group) => group.groupId === id
      ) as (typeof electives)[number]
      return {
        groupId,
        groupCode,
        crossProgramme,
        externalProvider,
        exams: inGroups.filter((row) => row.groupId === id).map(placement),
      }
    }),
    exams: names.map((exam) => ({ ...exam, groups: groups.get(exam.examCode) ?? [] })),
  }
}

/** An exam's names in the newest year that has it, for each of these codes. */
export async function examNames(db: Reader, examCodes: string[]) {
  if (examCodes.length === 0) return new Map<string, { nameIt: string; nameEn: string }>()
  const rows = await db
    .select({ examCode: EXAMS.examCode, nameIt: EXAMS.nameIt, nameEn: EXAMS.nameEn })
    .from(EXAMS)
    .where(inArray(EXAMS.examCode, examCodes))
    .orderBy(asc(EXAMS.academicYear))
  return new Map(rows.map(({ examCode, nameIt, nameEn }) => [examCode, { nameIt, nameEn }]))
}

/** A group's exam links, by exam code. */
export async function examsOfGroup(db: Reader, { platform, groupId }: { platform: GroupPlatform; groupId: number }) {
  const LINKS = platform === "tg" ? TG_LINKS : WA_LINKS
  const links = await db
    .select({
      examCode: LINKS.examCode,
      courseCode: LINKS.courseCode,
      source: LINKS.source,
      createdBySub: LINKS.createdBySub,
      createdAt: LINKS.createdAt,
    })
    .from(LINKS)
    .where(eq(LINKS.groupId, groupId))
    .orderBy(asc(LINKS.examCode))
  const names = await examNames(
    db,
    links.map((link) => link.examCode)
  )
  // An exam no loaded year has any more keeps its link, without names.
  return links.map((link) => ({ ...link, ...(names.get(link.examCode) ?? { nameIt: null, nameEn: null }) }))
}
