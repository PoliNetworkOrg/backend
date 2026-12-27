/** What the recommendations (`./recommend.ts`) read: the groups, the exam catalogue and how a course's exams overlap. */
import { type SQL, sql } from "drizzle-orm"
import { type DB, SCHEMA } from "@/db"
import {
  courses as COURSES,
  examGroups as EXAM_GROUPS,
  exams as EXAMS,
  groupExams as GROUP_EXAMS,
  trackExams as TRACK_EXAMS,
  trackGroups as TRACK_GROUPS,
  tracks as TRACKS,
} from "@/db/schema/polimi"
import type { GroupPlatform } from "./ranking"
import type {
  CoListed,
  CourseCatalogue,
  DirectoryGroup,
  ExamName,
  LabelCourse,
  LoadedCourse,
  Placement,
  Track,
} from "./recommend"
import { isSynced } from "./short-links"

export type Db = Pick<typeof DB, "execute">

const TG_GROUPS = SCHEMA.TG.groups
const TG_LABELS = SCHEMA.TG.tgGroupLabelRelations
const TG_EXAMS = SCHEMA.TG.tgGroupExamLinks
const WA_GROUPS = SCHEMA.WA.waGroups
const WA_LABELS = SCHEMA.WA.waGroupLabelRelations
const WA_EXAMS = SCHEMA.WA.waGroupExamLinks
const LABELS = SCHEMA.COMMON.groupLabels
const LABEL_COURSES = SCHEMA.COMMON.groupLabelCourses
const JOIN_LINKS = SCHEMA.COMMON.groupJoinLinks

const rows = async <Row>(db: Db, query: SQL) => (await db.execute(query)) as unknown as Row[]
/** Bun returns an `integer[]` as an `Int32Array`, which JSON writes as an object. */
const numbers = (values: ArrayLike<number> | null) => (values ? Array.from(values, Number) : [])
const listOf = (values: readonly (string | number)[]) =>
  sql.join(
    values.map((value) => sql`${value}`),
    sql`, `
  )

type DirectoryRow = {
  id: number | string
  type: GroupPlatform
  title: string
  tag: string | null
  code: string | null
  labels: string[] | null
  exams: string[] | null
}

/**
 * Every visible group with its labels, exam links and short join URL. The invite link is never selected, so it can't reach
 * a client. `joinUrl` makes the URL of a join code; null while the shortener is off.
 */
export async function loadDirectory(db: Db, joinUrl: ((code: string) => string) | null): Promise<DirectoryGroup[]> {
  // Until the sync has pushed a changed invite, the short URL may lead to the old one.
  const codeOf = (link: typeof TG_GROUPS.link | typeof WA_GROUPS.link) =>
    sql`CASE WHEN ${isSynced(link)} THEN ${JOIN_LINKS.code} END AS code`
  const labelsOf = (relations: typeof TG_LABELS | typeof WA_LABELS) =>
    sql`(SELECT ${relations.groupId} AS id, array_agg(${LABELS.label}::text ORDER BY ${LABELS.label}) AS labels
      FROM ${relations} JOIN ${LABELS} ON ${LABELS.id} = ${relations.labelId} GROUP BY 1)`
  const examsOf = (links: typeof TG_EXAMS | typeof WA_EXAMS) =>
    sql`(SELECT ${links.groupId} AS id,
        array_agg(${links.examCode} || ':' || coalesce(${links.courseCode}::text, '') ORDER BY ${links.examCode}) AS exams
      FROM ${links} GROUP BY 1)`
  const found = await rows<DirectoryRow>(
    db,
    sql`SELECT ${TG_GROUPS.telegramId} AS id, 'tg' AS type, ${TG_GROUPS.title} AS title, ${TG_GROUPS.tag} AS tag,
        ${codeOf(TG_GROUPS.link)},
        labelled.labels, linked.exams
      FROM ${TG_GROUPS}
      LEFT JOIN ${JOIN_LINKS} ON ${JOIN_LINKS.platform} = 'tg' AND ${JOIN_LINKS.groupId} = ${TG_GROUPS.telegramId}
      LEFT JOIN ${labelsOf(TG_LABELS)} labelled ON labelled.id = ${TG_GROUPS.telegramId}
      LEFT JOIN ${examsOf(TG_EXAMS)} linked ON linked.id = ${TG_GROUPS.telegramId}
      WHERE NOT ${TG_GROUPS.hide}
      UNION ALL
      SELECT ${WA_GROUPS.id}, 'wa', ${WA_GROUPS.title}, NULL, ${codeOf(WA_GROUPS.link)}, labelled.labels, linked.exams
      FROM ${WA_GROUPS}
      LEFT JOIN ${JOIN_LINKS} ON ${JOIN_LINKS.platform} = 'wa' AND ${JOIN_LINKS.groupId} = ${WA_GROUPS.id}
      LEFT JOIN ${labelsOf(WA_LABELS)} labelled ON labelled.id = ${WA_GROUPS.id}
      LEFT JOIN ${examsOf(WA_EXAMS)} linked ON linked.id = ${WA_GROUPS.id}
      WHERE NOT ${WA_GROUPS.hide}`
  )
  return found.map((row) => ({
    id: Number(row.id),
    type: row.type,
    title: row.title,
    tag: row.tag,
    labels: row.labels ?? [],
    similarity: 0,
    joinUrl: row.code && joinUrl ? joinUrl(row.code) : null,
    exams: (row.exams ?? []).map((link) => {
      const [examCode, courseCode] = link.split(":")
      return { examCode, courseCode: courseCode ? Number(courseCode) : null }
    }),
  }))
}

/** The courses each course label is about. */
export const loadLabelCourses = (db: Db) =>
  rows<LabelCourse>(
    db,
    sql`SELECT ${LABELS.label} AS label, ${LABEL_COURSES.courseCode} AS "courseCode", ${LABEL_COURSES.campus} AS campus
      FROM ${LABEL_COURSES} JOIN ${LABELS} ON ${LABELS.id} = ${LABEL_COURSES.labelId}
      ORDER BY ${LABELS.label}, ${LABEL_COURSES.courseCode}`
  )

/** Every course of the exam catalogue, with its newest loaded year and whether a newer regulation replaces it. */
export const loadCourses = (db: Db) =>
  rows<LoadedCourse>(
    db,
    sql`SELECT ${TRACKS.courseCode} AS "courseCode", max(${TRACKS.academicYear}) AS "academicYear",
        coalesce(bool_or(${COURSES.regulation} = '270'), false) AS replaced
      FROM ${TRACKS} LEFT JOIN ${COURSES} ON ${COURSES.code} = ${TRACKS.courseCode}
      GROUP BY 1`
  )

/** These courses' exams and tracks in a year. Tables shared by many courses (SOFT SKILLS, TAB ENHANCE) are left out. */
export async function loadCatalogue(
  db: Db,
  { courseCodes, academicYear }: { courseCodes: readonly number[]; academicYear: number }
): Promise<CourseCatalogue> {
  const codes = listOf(courseCodes)
  const [placements, tracks] = await Promise.all([
    rows<Omit<Placement, "electiveYears"> & { electiveYears: ArrayLike<number> | null }>(
      db,
      sql`SELECT listed.*, ${EXAMS.nameIt} AS "nameIt", ${EXAMS.nameEn} AS "nameEn" FROM (
          SELECT ${TRACK_EXAMS.courseCode} AS "courseCode", ${TRACK_EXAMS.trackCode} AS "trackCode",
            ${TRACK_EXAMS.studyYear}::int AS "studyYear", NULL::integer[] AS "electiveYears", '' AS "groupCode",
            ${TRACK_EXAMS.examCode} AS "examCode", ${TRACK_EXAMS.campus} AS campus, ${TRACK_EXAMS.optional} AS optional,
            ${TRACK_EXAMS.position} AS position
          FROM ${TRACK_EXAMS} WHERE ${TRACK_EXAMS.academicYear} = ${academicYear} AND ${TRACK_EXAMS.courseCode} IN (${codes})
          UNION ALL
          SELECT ${TRACK_GROUPS.courseCode}, ${TRACK_GROUPS.trackCode}, NULL, ${TRACK_GROUPS.studyYears},
            ${EXAM_GROUPS.groupCode}, ${GROUP_EXAMS.examCode}, ${GROUP_EXAMS.campus}, true, ${GROUP_EXAMS.position}
          FROM ${TRACK_GROUPS}
          JOIN ${EXAM_GROUPS} ON ${EXAM_GROUPS.academicYear} = ${TRACK_GROUPS.academicYear}
            AND ${EXAM_GROUPS.groupId} = ${TRACK_GROUPS.groupId} AND NOT ${EXAM_GROUPS.crossProgramme}
          JOIN ${GROUP_EXAMS} ON ${GROUP_EXAMS.academicYear} = ${TRACK_GROUPS.academicYear}
            AND ${GROUP_EXAMS.groupId} = ${TRACK_GROUPS.groupId}
          WHERE ${TRACK_GROUPS.academicYear} = ${academicYear} AND ${TRACK_GROUPS.courseCode} IN (${codes})
        ) listed
        JOIN ${EXAMS} ON ${EXAMS.academicYear} = ${academicYear} AND ${EXAMS.examCode} = listed."examCode"
        ORDER BY listed."courseCode", listed."trackCode", listed."studyYear", listed."groupCode", listed.position`
    ),
    rows<Track>(
      db,
      sql`SELECT ${TRACKS.courseCode} AS "courseCode", ${TRACKS.trackCode} AS "trackCode", ${TRACKS.name} AS name,
          ${TRACKS.sameAs} AS "sameAs"
        FROM ${TRACKS} WHERE ${TRACKS.academicYear} = ${academicYear} AND ${TRACKS.courseCode} IN (${codes})
        ORDER BY ${TRACKS.courseCode}, ${TRACKS.trackCode}`
    ),
  ])
  return { placements: placements.map((row) => ({ ...row, electiveYears: numbers(row.electiveYears) })), tracks }
}

/**
 * The exams each course lists in the same study year and track as one of `examCodes`, itself included, in the newest
 * year that has that exam. An elective is in the years that refer to its group.
 */
export async function loadCoListed(db: Db, examCodes: readonly string[]): Promise<CoListed[]> {
  if (examCodes.length === 0) return []
  return rows<CoListed>(
    db,
    // Step by step from the group's exams, through the indexes: the whole year's catalogue is 14,000 rows.
    sql`WITH seeds AS MATERIALIZED (
        SELECT ${EXAMS.examCode} AS seed, max(${EXAMS.academicYear}) AS year FROM ${EXAMS}
        WHERE ${EXAMS.examCode} IN (${listOf(examCodes)}) GROUP BY 1
      ),
      places AS MATERIALIZED (
        SELECT seeds.seed, seeds.year, ${TRACK_EXAMS.courseCode} AS code, ${TRACK_EXAMS.trackCode} AS track,
          ${TRACK_EXAMS.studyYear}::int AS study_year
        FROM seeds JOIN ${TRACK_EXAMS} ON ${TRACK_EXAMS.academicYear} = seeds.year AND ${TRACK_EXAMS.examCode} = seeds.seed
        UNION
        SELECT seeds.seed, seeds.year, ${TRACK_GROUPS.courseCode}, ${TRACK_GROUPS.trackCode}, referring.study_year
        FROM seeds
        JOIN ${GROUP_EXAMS} ON ${GROUP_EXAMS.academicYear} = seeds.year AND ${GROUP_EXAMS.examCode} = seeds.seed
        ${electivesOf(sql`${GROUP_EXAMS.academicYear}`, sql`${GROUP_EXAMS.groupId}`)}
        CROSS JOIN LATERAL unnest(${electiveYears}) AS referring(study_year)
      ),
      beside AS MATERIALIZED (
        SELECT places.seed, places.year, places.code, ${TRACK_EXAMS.examCode} AS exam
        FROM places JOIN ${TRACK_EXAMS} ON ${TRACK_EXAMS.academicYear} = places.year
          AND ${TRACK_EXAMS.courseCode} = places.code AND ${TRACK_EXAMS.trackCode} = places.track
          AND ${TRACK_EXAMS.studyYear} = places.study_year
        UNION
        SELECT places.seed, places.year, places.code, ${GROUP_EXAMS.examCode}
        FROM places
        JOIN ${TRACK_GROUPS} ON ${TRACK_GROUPS.academicYear} = places.year AND ${TRACK_GROUPS.courseCode} = places.code
          AND ${TRACK_GROUPS.trackCode} = places.track AND places.study_year = ANY(${electiveYears})
        JOIN ${EXAM_GROUPS} ON ${EXAM_GROUPS.academicYear} = places.year
          AND ${EXAM_GROUPS.groupId} = ${TRACK_GROUPS.groupId} AND NOT ${EXAM_GROUPS.crossProgramme}
        JOIN ${GROUP_EXAMS} ON ${GROUP_EXAMS.academicYear} = places.year
          AND ${GROUP_EXAMS.groupId} = ${TRACK_GROUPS.groupId}
      ),
      found AS MATERIALIZED (SELECT DISTINCT year, exam FROM beside),
      listings AS MATERIALIZED (
        SELECT listed.year, listed.exam, count(DISTINCT ${courseName(sql`listed.code`)})::int AS courses
        FROM (
          SELECT found.year, found.exam, ${TRACK_EXAMS.courseCode} AS code
          FROM found JOIN ${TRACK_EXAMS} ON ${TRACK_EXAMS.academicYear} = found.year AND ${TRACK_EXAMS.examCode} = found.exam
          UNION
          SELECT found.year, found.exam, ${TRACK_GROUPS.courseCode}
          FROM found
          JOIN ${GROUP_EXAMS} ON ${GROUP_EXAMS.academicYear} = found.year AND ${GROUP_EXAMS.examCode} = found.exam
          ${electivesOf(sql`${GROUP_EXAMS.academicYear}`, sql`${GROUP_EXAMS.groupId}`)}
        ) listed
        LEFT JOIN ${COURSES} ON ${COURSES.code} = listed.code
        GROUP BY 1, 2
      )
      SELECT beside.seed, beside.exam AS "examCode", ${EXAMS.nameIt} AS "nameIt", ${EXAMS.nameEn} AS "nameEn",
        beside.code AS "courseCode", ${courseName(sql`beside.code`)} AS course, listings.courses
      FROM beside
      JOIN listings ON listings.year = beside.year AND listings.exam = beside.exam
      JOIN ${EXAMS} ON ${EXAMS.academicYear} = beside.year AND ${EXAMS.examCode} = beside.exam
      LEFT JOIN ${COURSES} ON ${COURSES.code} = beside.code
      ORDER BY 1, 2, 5`
  )
}

/** These exams' names in the newest year that has them, whether or not a course lists them. */
export async function loadExamNames(db: Db, examCodes: readonly string[]): Promise<ExamName[]> {
  if (examCodes.length === 0) return []
  return rows<ExamName>(
    db,
    sql`SELECT DISTINCT ON (${EXAMS.examCode}) ${EXAMS.examCode} AS "examCode", ${EXAMS.nameIt} AS "nameIt",
        ${EXAMS.nameEn} AS "nameEn"
      FROM ${EXAMS} WHERE ${EXAMS.examCode} IN (${listOf(examCodes)})
      ORDER BY ${EXAMS.examCode}, ${EXAMS.academicYear} DESC`
  )
}

/** The tracks that list an elective group, unless every course does. */
const electivesOf = (year: SQL, groupId: SQL) => sql`
  JOIN ${EXAM_GROUPS} ON ${EXAM_GROUPS.academicYear} = ${year} AND ${EXAM_GROUPS.groupId} = ${groupId}
    AND NOT ${EXAM_GROUPS.crossProgramme}
  JOIN ${TRACK_GROUPS} ON ${TRACK_GROUPS.academicYear} = ${year} AND ${TRACK_GROUPS.groupId} = ${groupId}`
/** The study years that refer to a track's elective group; 0 for none. */
const electiveYears = sql`(CASE WHEN ${TRACK_GROUPS.studyYears} = '{}' THEN ARRAY[0] ELSE ${TRACK_GROUPS.studyYears} END)`
/** A course whatever its regulation, whose name stays the same. */
const courseName = (code: SQL) => sql`coalesce(${COURSES.level} || ' ' || ${COURSES.name}, ${code}::text)`
