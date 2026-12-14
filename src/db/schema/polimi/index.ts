import { sql } from "drizzle-orm"
import { boolean, check, foreignKey, index, integer, primaryKey, real, smallint, text } from "drizzle-orm/pg-core"
import { createTable } from "../create-table"

/**
 * Politecnico's degree courses, from the official manifesti. Loaded by hand once a year from a reviewed file
 * (`scripts/polimi-courses/`); never deleted, since People records point to them: a course no longer offered becomes
 * inactive.
 */
export const courses = createTable.polimi(
  "courses",
  {
    /** Polimi's own course code (`k_corso_la`). */
    code: integer().primaryKey(),
    name: text().notNull(),
    level: text().$type<"bachelor" | "master" | "single-cycle">().notNull(),
    school: text().$type<"auic" | "icat" | "3i" | "design">().notNull(),
    /** "96/23" or "270". */
    regulation: text().notNull(),
    campuses: text().array().notNull().default(sql`'{}'::text[]`),
    languages: text().array().notNull().default(sql`'{}'::text[]`),
    /** The years of the course still taught, in the last academic year that offered it. */
    activeYears: integer("active_years").array().notNull().default(sql`'{}'::integer[]`),
    degreeClass: text("degree_class").notNull().default(""),
    active: boolean().notNull(),
    /** The academic year (its first calendar year) of the file that last updated it. */
    academicYear: integer("academic_year").notNull(),
  },
  (t) => [
    check("polimi_courses_level_check", sql`${t.level} in ('bachelor', 'master', 'single-cycle')`),
    check("polimi_courses_school_check", sql`${t.school} in ('auic', 'icat', '3i', 'design')`),
  ]
)

/*
 * The exam catalogue, from the same manifesti: one track's page lists its exams by study year and in elective groups
 * (`src/polimi/exams.ts`). Loaded like the courses, from one reviewed file per academic year, by a data migration that
 * replaces that year's rows and leaves the other years alone.
 *
 * Every table is keyed by academic year, the exams too: a year's import replaces only its own rows, an exam renamed
 * ("Industry 4.0" → "5.0") keeps its old name in the earlier years for the group matchers, and the last 270 catalogue
 * (2024/25) sits next to the current one. A stable exam table would need each import to merge names across years.
 * Tables that point to an exam (the group links) store its `exam_code` without a foreign key, so a year can be
 * replaced. No table points to `polimi_courses`: an older catalogue can list a course that file doesn't.
 */

/** Exams by code, with their Italian and English names in that academic year. */
export const exams = createTable.polimi(
  "exams",
  {
    academicYear: integer("academic_year").notNull(),
    /** Six digits with a leading zero, so text. */
    examCode: text("exam_code").notNull(),
    nameIt: text("name_it").notNull(),
    nameEn: text("name_en").notNull(),
  },
  (t) => [
    primaryKey({ name: "polimi_exams_pk", columns: [t.academicYear, t.examCode] }),
    check("polimi_exams_exam_code_check", sql`${t.examCode} ~ '^[0-9]{6}$'`),
  ]
)

/**
 * A course's tracks (`k_indir`), with the undiversified track `***` where AUIC and Design list their later years and
 * electives. A track that lists the same rows as another (Design's class sections C1, C2…, each in its own order)
 * points to it with `same_as` and has no rows of its own: read the other track's.
 */
export const tracks = createTable.polimi(
  "tracks",
  {
    academicYear: integer("academic_year").notNull(),
    courseCode: integer("course_code").notNull(),
    trackCode: text("track_code").notNull(),
    name: text().notNull(),
    sameAs: text("same_as"),
  },
  (t) => [
    primaryKey({ name: "polimi_tracks_pk", columns: [t.academicYear, t.courseCode, t.trackCode] }),
    foreignKey({
      name: "polimi_tracks_same_as_fk",
      columns: [t.academicYear, t.courseCode, t.sameAs],
      foreignColumns: [t.academicYear, t.courseCode, t.trackCode],
    }).onDelete("cascade"),
    check("polimi_tracks_same_as_check", sql`${t.sameAs} <> ${t.trackCode}`),
  ]
)

/**
 * Elective groups, by Polimi's `idGruppo`: a course's own ("Insegnamenti del Gruppo TABA"), shared by the tracks that
 * list it, and the cross-programme tables many courses list (TAB ENHANCE, SOFT SKILLS, DOT, TABELLA SWT - …), stored
 * once. Recommendations leave cross-programme groups out of a course's electives, and leave out entirely those taught
 * by another university (`external_provider`, TAB ENHANCE).
 */
export const examGroups = createTable.polimi(
  "exam_groups",
  {
    academicYear: integer("academic_year").notNull(),
    groupId: integer("group_id").notNull(),
    /** As the page names it: "TABA", "TAB ENHANCE". Not translated. */
    groupCode: text("group_code").notNull(),
    crossProgramme: boolean("cross_programme").notNull(),
    externalProvider: boolean("external_provider").notNull(),
  },
  (t) => [
    primaryKey({ name: "polimi_exam_groups_pk", columns: [t.academicYear, t.groupId] }),
    check("polimi_exam_groups_external_check", sql`NOT ${t.externalProvider} OR ${t.crossProgramme}`),
  ]
)

/** What a page says about an exam where it lists it; the same in a year table and in a group. */
const placementColumns = () => ({
  examCode: text("exam_code").notNull(),
  /** "Num Sez": how many sections the exam is split into, when the page says (AUIC's labs). */
  sections: smallint(),
  /** ISO 639-1 codes from the page's flags (`it`, `en`, `es`, `de`, `no`); empty when it says "--". */
  languages: text().array().notNull().default(sql`'{}'::text[]`),
  /** "MI", "BV", "CR", "LC", "PC"…; null when the page says "--". */
  campus: text(),
  /** The page's "Tipo": M (single subject), I (integrated), L (lab), T (internship), V (final exam)… */
  type: text(),
  /** `S1`, `S2` (semesters) or `T1`–`T3` (trimesters); null for a whole-year exam ("Annuale"). */
  period: text(),
  cfu: real().notNull(),
  /** The row's place in its table, which keeps the page's order and lets a table list a code twice. */
  position: smallint().notNull(),
})

/**
 * A track's year tables: the exams of each study year. The same code can be listed twice (once per period), and
 * also in a group.
 */
export const trackExams = createTable.polimi(
  "track_exams",
  {
    academicYear: integer("academic_year").notNull(),
    courseCode: integer("course_code").notNull(),
    trackCode: text("track_code").notNull(),
    /** 1–3 for a bachelor, 1–2 for a master, up to 5 for a single-cycle course. */
    studyYear: smallint("study_year").notNull(),
    ...placementColumns(),
    /** One of several alternatives that share a "CFU Gruppo" total, e.g. the page's "(Grp. Opz.)" blocks. */
    optional: boolean().notNull(),
  },
  (t) => [
    primaryKey({
      name: "polimi_track_exams_pk",
      columns: [t.academicYear, t.courseCode, t.trackCode, t.studyYear, t.position],
    }),
    foreignKey({
      name: "polimi_track_exams_track_fk",
      columns: [t.academicYear, t.courseCode, t.trackCode],
      foreignColumns: [tracks.academicYear, tracks.courseCode, tracks.trackCode],
    }).onDelete("cascade"),
    foreignKey({
      name: "polimi_track_exams_exam_fk",
      columns: [t.academicYear, t.examCode],
      foreignColumns: [exams.academicYear, exams.examCode],
    }).onDelete("cascade"),
    check("polimi_track_exams_study_year_check", sql`${t.studyYear} BETWEEN 1 AND 6`),
    // Which tracks or groups list an exam.
    index("polimi_track_exams_exam_idx").on(t.academicYear, t.examCode),
    check("polimi_track_exams_period_check", sql`${t.period} IN ('S1', 'S2', 'T1', 'T2', 'T3')`),
    check("polimi_track_exams_cfu_check", sql`${t.cfu} >= 0`),
  ]
)

/** A group's exams, once per group whichever tracks list it. */
export const groupExams = createTable.polimi(
  "group_exams",
  {
    academicYear: integer("academic_year").notNull(),
    groupId: integer("group_id").notNull(),
    ...placementColumns(),
  },
  (t) => [
    primaryKey({ name: "polimi_group_exams_pk", columns: [t.academicYear, t.groupId, t.position] }),
    foreignKey({
      name: "polimi_group_exams_group_fk",
      columns: [t.academicYear, t.groupId],
      foreignColumns: [examGroups.academicYear, examGroups.groupId],
    }).onDelete("cascade"),
    foreignKey({
      name: "polimi_group_exams_exam_fk",
      columns: [t.academicYear, t.examCode],
      foreignColumns: [exams.academicYear, exams.examCode],
    }).onDelete("cascade"),
    // Which tracks or groups list an exam.
    index("polimi_group_exams_exam_idx").on(t.academicYear, t.examCode),
    check("polimi_group_exams_period_check", sql`${t.period} IN ('S1', 'S2', 'T1', 'T2', 'T3')`),
    check("polimi_group_exams_cfu_check", sql`${t.cfu} >= 0`),
  ]
)

/**
 * The groups a track lists, and the study years whose tables say "Insegnamenti a scelta dal Gruppo X" (empty when no
 * year table refers to it).
 */
export const trackGroups = createTable.polimi(
  "track_groups",
  {
    academicYear: integer("academic_year").notNull(),
    courseCode: integer("course_code").notNull(),
    trackCode: text("track_code").notNull(),
    groupId: integer("group_id").notNull(),
    studyYears: integer("study_years").array().notNull().default(sql`'{}'::integer[]`),
  },
  (t) => [
    primaryKey({ name: "polimi_track_groups_pk", columns: [t.academicYear, t.courseCode, t.trackCode, t.groupId] }),
    foreignKey({
      name: "polimi_track_groups_track_fk",
      columns: [t.academicYear, t.courseCode, t.trackCode],
      foreignColumns: [tracks.academicYear, tracks.courseCode, tracks.trackCode],
    }).onDelete("cascade"),
    foreignKey({
      name: "polimi_track_groups_group_fk",
      columns: [t.academicYear, t.groupId],
      foreignColumns: [examGroups.academicYear, examGroups.groupId],
    }).onDelete("cascade"),
    index("polimi_track_groups_group_idx").on(t.academicYear, t.groupId),
  ]
)

export const schema = {
  polimiCourses: courses,
  polimiExams: exams,
  polimiTracks: tracks,
  polimiExamGroups: examGroups,
  polimiTrackExams: trackExams,
  polimiGroupExams: groupExams,
  polimiTrackGroups: trackGroups,
}
