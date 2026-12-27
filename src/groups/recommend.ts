/**
 * Which groups to recommend for a course, next to a group, or for being popular: pure functions over what
 * `./recommend-store.ts` reads. README.md, "Recommendations", describes the rules. Relations between groups come from
 * public data only, the exam catalogue and the groups' own labels and links; never from who is in them
 * (docs/groups-privacy.md).
 */
import { SITE_LABEL } from "./matchers/course-titles"
import { campusName, parseCourseLabel } from "./matchers/courses"
import {
  collapseDuplicates,
  duplicateKey,
  type GroupBadge,
  type GroupFeatures,
  type GroupKey,
  type GroupPlatform,
  groupBadges,
  groupKey,
  isRecommendable,
  labelAcademicYear,
  type RankableGroup,
  type Ranked,
  rankGroups,
  type SearchContext,
  titleAcademicYears,
} from "./ranking"

/** The label of the groups about no course: hobbies, flats, books. */
const EXTRA_LABEL = "extra"
/** How many groups a popular list has unless the caller says. */
export const POPULAR_LIMIT = 10

/** What the caller says of the student: it is never stored, logged or counted. */
export type RecommendContext = {
  /** A course label, `didattica.<school>.<level>.<course>`, or a course code of Politecnico. */
  course: string | number
  /** A campus label, e.g. `leonardo`. */
  campus?: string
  lang?: "it" | "en"
  studyYear?: number
  /** The academic year the student enrolled in, by its first calendar year; the current one unless given. */
  cohort?: number
}

// --- What the store reads ---

/** A visible group, `no-reco` ones included. */
export type DirectoryGroup = RankableGroup & {
  /** Its short join URL; null while it has none. */
  joinUrl: string | null
  exams: { examCode: string; courseCode: number | null }[]
}

/** A course a label is about, with the newest loaded year that has it. */
export type LabelCourse = { label: string; courseCode: number; campus: string | null }
export type LoadedCourse = { courseCode: number; replaced: boolean; academicYear: number }

/** Where a course's catalogue lists an exam: in a study year, or in an elective group (`studyYear` null). */
export type Placement = {
  courseCode: number
  trackCode: string
  studyYear: number | null
  /** For electives: the study years that refer to the group; empty when none does. */
  electiveYears: number[]
  examCode: string
  nameIt: string
  nameEn: string
  campus: string | null
  optional: boolean
}
export type Track = { courseCode: number; trackCode: string; name: string; sameAs: string | null }
export type CourseCatalogue = { placements: Placement[]; tracks: Track[] }

/** That a course lists `examCode` in the same study year and track as `seed`, one of a group's exams. */
export type CoListed = {
  seed: string
  examCode: string
  nameIt: string
  nameEn: string
  courseCode: number
  /** The course whatever its regulation: Ingegneria Informatica is 531, and 358 until its last students finish. */
  course: string
  /** How many courses list `examCode`. */
  courses: number
}

// --- What clients get ---

export type RecommendedGroup = {
  platform: GroupPlatform
  groupId: number
  title: string
  labels: string[]
  joinUrl: string | null
  badges?: GroupBadge[]
}

export type RecommendedExam = {
  examCode: string
  nameIt: string
  nameEn: string
  /** One of several alternatives, in every track that lists it. */
  optional: boolean
  /** The tracks that list it, when others of the same year don't. */
  tracks: { code: string; name: string }[] | null
  /** Best first; empty when the exam has no group of its own. */
  groups: RecommendedGroup[]
  /** Where to ask about an exam without groups: the course's first group, listed in an earlier section. */
  courseGroup: { platform: GroupPlatform; groupId: number } | null
}

/** Why a section is there, for clients to write in their language. `course`, `level` and `school` are labels. */
export type GroupsReason =
  | { code: "course"; course: string }
  | { code: "school"; school: string }
  | { code: "level"; level: string }
  /** For every course of the university. */
  | { code: "everyCourse" }
  | { code: "cohort"; course: string; academicYear: number }
  | { code: "popular" }
export type ExamsReason = { code: "examsOfYear"; studyYear: number } | { code: "electives" }

export type Section =
  | { kind: "groups"; reason: GroupsReason; groups: RecommendedGroup[] }
  | { kind: "exams"; reason: ExamsReason; exams: RecommendedExam[] }

export type ExamName = { examCode: string; nameIt: string; nameEn: string }
export type RelatedReason =
  /** Another group of the same exam, such as another section. Without names if no loaded year has the exam any more. */
  | { code: "sameExam"; exam: ExamName | { examCode: string; nameIt: null; nameEn: null } }
  /** A group of an exam that a course lists in the same study year and track. */
  | { code: "sameYear"; exam: ExamName }
  /** The groups of a course that lists the exam. */
  | { code: "course"; course: string }
  | { code: "cohort"; course: string; academicYear: number }
export type RelatedGroup = RecommendedGroup & { reason: RelatedReason }

// --- The context's course ---

/** The course a context is about, in labels and in codes. */
export type ResolvedCourse = {
  labels: string[]
  /** Every code it goes by, for the groups that are one course's edition of an exam. */
  codes: number[]
  /** The ones whose catalogue is read, and in which year. */
  catalogue: { courseCodes: number[]; academicYear: number } | null
  /** As `polimi_courses` names it, when the context says one. */
  campus: string | null
  /** The academic year of the cohort groups, and whether the year before does until they exist. */
  cohort: number
  cohortFallback: boolean
}

/** A cohort's label can be linked to a course by itself: its groups are found through its course's label. */
const coursePath = (label: string) => parseCourseLabel(label)?.path ?? label

/**
 * Finds the labels of a course code, or the codes of a course label. A course has a code for each regulation (531, and
 * 358 for the students of the old one): the catalogue read is the newest one, and of the current regulation if it is there.
 */
export function resolveCourse(
  context: RecommendContext,
  labelCourses: readonly LabelCourse[],
  loaded: readonly LoadedCourse[],
  academicYear: number
): ResolvedCourse {
  const parsed = typeof context.course === "string" ? parseCourseLabel(context.course) : null
  const label = typeof context.course === "string" ? (parsed?.path ?? context.course) : null
  const asked = context.campus ? campusName(context.campus) : null
  const elsewhere = (row: LabelCourse) => asked !== null && row.campus !== null && row.campus !== asked

  const own = labelCourses.filter((row) =>
    label === null ? row.courseCode === context.course : coursePath(row.label) === label
  )
  const paths = new Set(own.map((row) => coursePath(row.label)))
  const labels = label === null ? own.filter((row) => !elsewhere(row)).map((row) => coursePath(row.label)) : [label]
  const codes = new Set(labelCourses.filter((row) => paths.has(coursePath(row.label))).map((row) => row.courseCode))
  if (typeof context.course === "number") codes.add(context.course)

  // A code is that regulation's catalogue; a label is whichever is current.
  const candidates = loaded.filter((course) =>
    label === null ? course.courseCode === context.course : codes.has(course.courseCode)
  )
  const newest = Math.max(...candidates.map((course) => course.academicYear))
  const recent = candidates.filter((course) => course.academicYear === newest)
  const current = recent.filter((course) => !course.replaced)
  const read = current.length > 0 ? current : recent

  const labelCampuses = new Set(own.map((row) => row.campus))
  const labelCampus = label !== null && labelCampuses.size === 1 ? own[0].campus : null
  const cohort = context.cohort ?? (parsed?.cohort ? labelAcademicYear(context.course as string) : null) ?? academicYear
  return {
    labels: [...new Set(labels)].sort(),
    codes: [...codes],
    catalogue:
      read.length > 0
        ? { courseCodes: read.map((course) => course.courseCode).sort((a, b) => a - b), academicYear: newest }
        : null,
    campus: asked ?? labelCampus,
    cohort,
    cohortFallback: cohort === academicYear,
  }
}

// --- Groups ---

export type Ranking = { academicYear: number; features: ReadonlyMap<GroupKey, GroupFeatures> }
type RankedGroup = Ranked<DirectoryGroup>

const toOutput = (group: DirectoryGroup, { features }: Ranking): RecommendedGroup => {
  const badges = groupBadges(group, features.get(groupKey(group)))
  return {
    platform: group.type,
    groupId: group.id,
    title: group.title,
    labels: group.labels,
    joinUrl: group.joinUrl,
    ...(badges && { badges }),
  }
}

/** Best first by the shared score, without `no-reco` groups and duplicates. */
const rank = (groups: readonly DirectoryGroup[], ranking: Ranking, context?: SearchContext) =>
  collapseDuplicates(rankGroups(groups, undefined, { ...ranking, context }), { perPlatform: true })

const searchContext = (context: RecommendContext | undefined, labels: readonly string[]): SearchContext | undefined =>
  context && { course: labels[0], campus: context.campus, language: context.lang }

const isUnder = (label: string, path: string) => label === path || label.startsWith(`${path}.`)
/** A group of the course itself, or of one of its cohorts. */
const ofCourse = (group: DirectoryGroup, course: string) => group.labels.some((label) => isUnder(label, course))

/**
 * A course's groups, by its label: the main ones, which name no academic year, and the cohort's. Only while the current
 * cohort has no group yet the previous one's are given, since new groups open some time after the year changes.
 */
function courseGroups(groups: readonly DirectoryGroup[], course: string, cohort: number, fallback: boolean) {
  const own = groups.filter((group) => isRecommendable(group) && ofCourse(group, course))
  const years = new Map(
    own.map((group) => {
      const labelled = group.labels.flatMap((label) => (isUnder(label, course) ? (labelAcademicYear(label) ?? []) : []))
      return [group, labelled.length > 0 ? labelled : titleAcademicYears(group.title)]
    })
  )
  const of = (year: number) => own.filter((group) => years.get(group)?.includes(year))
  const current = of(cohort)
  const academicYear = current.length === 0 && fallback ? cohort - 1 : cohort
  return {
    main: own.filter((group) => years.get(group)?.length === 0),
    cohort: academicYear === cohort ? current : of(academicYear),
    academicYear,
  }
}

type ExamGroups = ReadonlyMap<string, { group: DirectoryGroup; courseCode: number | null }[]>
const groupsByExam = (groups: readonly DirectoryGroup[]): ExamGroups =>
  Map.groupBy(
    groups.flatMap((group) => group.exams.map((link) => ({ ...link, group }))),
    (link) => link.examCode
  )
/** An exam's groups, without the ones that are the edition of a course other than these. Every group without courses. */
const editionsOf = (byExam: ExamGroups, examCode: string, courseCodes?: readonly number[]) =>
  (byExam.get(examCode) ?? [])
    .filter(({ courseCode }) => courseCode === null || !courseCodes || courseCodes.includes(courseCode))
    .map(({ group }) => group)

// --- For a course ---

/** The campus codes of a page's exams, by the campus of a course. */
const CAMPUS_CODES: Record<string, string> = {
  "Milano Leonardo": "MI",
  "Milano Bovisa": "BV",
  Cremona: "CR",
  Lecco: "LC",
  Mantova: "MN",
  Piacenza: "PC",
}
const KNOWN_CAMPUSES = new Set(Object.values(CAMPUS_CODES))
/** The track of what a course's tracks have in common. */
const UNDIVERSIFIED = "***"
const trackKey = (row: { courseCode: number; trackCode: string }) => `${row.courseCode}:${row.trackCode}`

/** Without the tracks taught only at other campuses, unless that would leave none. */
function atCampus(placements: readonly Placement[], campus: string | null): Placement[] {
  const code = campus === null ? null : CAMPUS_CODES[campus]
  if (!code) return [...placements]
  const byTrack = [...Map.groupBy(placements, trackKey).values()]
  const here = byTrack.filter((rows) => {
    const campuses = new Set(rows.flatMap((row) => (row.campus && KNOWN_CAMPUSES.has(row.campus) ? row.campus : [])))
    return rows[0].trackCode === UNDIVERSIFIED || campuses.size === 0 || campuses.has(code)
  })
  return here.some((rows) => rows[0].trackCode !== UNDIVERSIFIED) ? here.flat() : [...placements]
}

type ListedExam = Omit<RecommendedExam, "groups" | "courseGroup">

/** One entry an exam, whichever tracks and periods list it, in the catalogue's order. */
function mergeTracks(rows: readonly Placement[], tracks: readonly Track[]): ListedExam[] {
  const everyTrack = new Set(rows.map(trackKey).filter((key) => !key.endsWith(`:${UNDIVERSIFIED}`)))
  return [...Map.groupBy(rows, (row) => row.examCode).values()].map((listed) => {
    const listing = new Set(listed.map(trackKey))
    const shared = listed.some((row) => row.trackCode === UNDIVERSIFIED) || listing.size >= everyTrack.size
    const { examCode, nameIt, nameEn } = listed[0]
    return {
      examCode,
      nameIt,
      nameEn,
      optional: listed.every((row) => row.optional),
      tracks: shared
        ? null
        : tracks
            // A track with another's exams has no rows of its own.
            .filter((track) => listing.has(trackKey({ ...track, trackCode: track.sameAs ?? track.trackCode })))
            .map((track) => ({ code: track.trackCode, name: track.name })),
    }
  })
}

type RankedSection =
  | { kind: "groups"; reason: GroupsReason; groups: RankedGroup[] }
  | { kind: "exams"; reason: ExamsReason; exams: (ListedExam & { groups: RankedGroup[] })[] }

/**
 * The sections of a course before they are cut to a limit, without the popular one, and every group that was a candidate
 * for them: of groups with one title the sections have the best-scoring one, which may not be the most clicked.
 */
function rankedSections(
  context: RecommendContext,
  course: ResolvedCourse,
  groups: readonly DirectoryGroup[],
  catalogue: CourseCatalogue,
  ranking: Ranking
): { sections: RankedSection[]; candidates: DirectoryGroup[] } {
  const candidates = new Set<DirectoryGroup>()
  const ranked = (list: readonly DirectoryGroup[]) => {
    for (const group of list) candidates.add(group)
    return rank(list, ranking, searchContext(context, course.labels))
  }
  const sections: RankedSection[] = []
  const add = (reason: GroupsReason, list: readonly DirectoryGroup[]) => {
    const found = ranked(list)
    if (found.length > 0) sections.push({ kind: "groups", reason, groups: found })
  }
  const labelled = (label: string) => groups.filter((group) => group.labels.includes(label))

  const byCourse = course.labels.map((label) => ({
    label,
    ...courseGroups(groups, label, course.cohort, course.cohortFallback),
  }))
  for (const { label, main } of byCourse) add({ code: "course", course: label }, main)
  const parents = (depth: number) => [
    ...new Set(course.labels.map((label) => label.split(".").slice(0, depth).join("."))),
  ]
  for (const school of parents(2)) add({ code: "school", school }, labelled(school))
  for (const level of parents(3)) add({ code: "level", level }, labelled(level))
  // Alone it would make an unknown course look like one.
  if (sections.length > 0 || course.catalogue) add({ code: "everyCourse" }, labelled(SITE_LABEL))
  for (const { label, cohort, academicYear } of byCourse) add({ code: "cohort", course: label, academicYear }, cohort)

  const byExam = groupsByExam(groups)
  const addExams = (reason: ExamsReason, rows: readonly Placement[]) => {
    const exams = mergeTracks(rows, catalogue.tracks).map((exam) => ({
      ...exam,
      groups: ranked(editionsOf(byExam, exam.examCode, course.codes)),
    }))
    if (exams.length > 0) sections.push({ kind: "exams", reason, exams })
  }
  const { studyYear: only } = context
  const placements = atCampus(catalogue.placements, course.campus)
  const inYears = Map.groupBy(placements, (row) => row.studyYear)
  const listed = new Set<string>()
  for (const studyYear of [...inYears.keys()].filter((year) => year !== null).sort((a, b) => a - b)) {
    const rows = inYears.get(studyYear) ?? []
    for (const row of rows) listed.add(row.examCode)
    if (only !== undefined && studyYear !== only) continue
    addExams({ code: "examsOfYear", studyYear }, rows)
  }
  addExams(
    { code: "electives" },
    (inYears.get(null) ?? []).filter(
      ({ examCode, electiveYears }) =>
        !listed.has(examCode) && (only === undefined || electiveYears.length === 0 || electiveYears.includes(only))
    )
  )
  return { sections, candidates: [...candidates] }
}

/** The groups that earned the badge, the most clicked first, one per title whatever its platform. */
function mostClicked(groups: readonly DirectoryGroup[], ranking: Ranking, limit = POPULAR_LIMIT): RecommendedGroup[] {
  const clicks = (group: DirectoryGroup) => ranking.features.get(groupKey(group))?.clicks ?? 0
  const titles = new Set<string>()
  return (
    groups
      // Without the badge's threshold, being in the list would say more than "popular" (docs/groups-privacy.md).
      .filter((group) => isRecommendable(group) && ranking.features.get(groupKey(group))?.popular)
      .sort((a, b) => clicks(b) - clicks(a) || a.title.localeCompare(b.title, "it") || a.id - b.id)
      .filter(({ title }) => {
        const key = duplicateKey(title)
        return !titles.has(key) && titles.add(key)
      })
      .slice(0, limit)
      .map((group) => toOutput(group, ranking))
  )
}

/** Everything for a course, in order: its groups, its cohort's, its exams by study year, electives, the popular groups. */
export function sectionsFor(
  context: RecommendContext,
  course: ResolvedCourse,
  groups: readonly DirectoryGroup[],
  catalogue: CourseCatalogue,
  ranking: Ranking,
  limit?: number
): Section[] {
  const { sections: ranked, candidates } = rankedSections(context, course, groups, catalogue, ranking)
  const [first] = ranked.flatMap((section) =>
    section.kind === "groups" && (section.reason.code === "course" || section.reason.code === "cohort")
      ? section.groups
      : []
  )
  const courseGroup = first ? { platform: first.type, groupId: first.id } : null

  const sections = ranked.map((section): Section => {
    const output = (list: readonly RankedGroup[]) => list.map((group) => toOutput(group, ranking))
    if (section.kind === "groups") return { ...section, groups: output(section.groups.slice(0, limit)) }
    return {
      ...section,
      exams: section.exams.slice(0, limit).map((exam) => ({
        ...exam,
        groups: output(exam.groups),
        courseGroup: exam.groups.length === 0 ? courseGroup : null,
      })),
    }
  })
  const popular = mostClicked(candidates, ranking, limit)
  if (popular.length > 0) sections.push({ kind: "groups", reason: { code: "popular" }, groups: popular })
  return sections
}

// --- Popular ---

/** The popular groups of a course's context, or of the `extra` ones without a context. */
export function popularGroups(
  groups: readonly DirectoryGroup[],
  ranking: Ranking,
  options: {
    context?: { context: RecommendContext; course: ResolvedCourse; catalogue: CourseCatalogue }
    platform?: GroupPlatform
    limit?: number
  }
): RecommendedGroup[] {
  const { context: within, platform } = options
  const candidates = within
    ? rankedSections(within.context, within.course, groups, within.catalogue, ranking).candidates
    : groups.filter((group) => group.labels.some((label) => isUnder(label, EXTRA_LABEL)))
  return mostClicked(
    candidates.filter((group) => !platform || group.type === platform),
    ranking,
    options.limit
  )
}

// --- Related to a group ---

/** Groups of the same exam come before any other relation, whose specificity is at most 1. */
const SAME_EXAM = 2

/**
 * The groups related to one: of the same exam, of the exams next to it in a course's catalogue, and of those courses. The
 * more specific the relation the higher: an exam that nine courses list says little about any of them. With a context
 * whose course lists the exam, only that course counts.
 */
export function relatedGroups(
  source: DirectoryGroup,
  groups: readonly DirectoryGroup[],
  coListed: readonly CoListed[],
  examNames: readonly ExamName[],
  labelCourses: readonly LabelCourse[],
  ranking: Ranking,
  options: { context?: { context: RecommendContext; course: ResolvedCourse }; limit: number }
): RelatedGroup[] {
  const { context: within } = options
  type Relation = { weight: number; reason: RelatedReason }
  const related = new Map<GroupKey, Relation>()
  const relate = (group: DirectoryGroup, relation: Relation) => {
    const known = related.get(groupKey(group))
    if (!known || relation.weight > known.weight) related.set(groupKey(group), relation)
  }
  const byExam = groupsByExam(groups)
  const cohort = within?.course.cohort ?? ranking.academicYear
  const fallback = within?.course.cohortFallback ?? true

  for (const seed of source.exams) {
    const rows = coListed.filter((row) => row.seed === seed.examCode)
    // A student's context relates only to its course if that lists the exam, and one course's edition always does.
    const inside = within?.course.codes.some((code) => rows.some((row) => row.courseCode === code))
    const own = seed.courseCode === null ? undefined : sameCourse(seed.courseCode, rows, labelCourses)
    const chosen = inside ? within?.course.codes : own
    const listing = chosen ? rows.filter((row) => chosen.includes(row.courseCode)) : rows
    const codes = chosen ?? [...new Set(rows.map((row) => row.courseCode))]

    // An exam that nine courses list says little about any of them.
    const seedCourses = rows.find((row) => row.examCode === seed.examCode)?.courses ?? 1
    const exam = examNames.find((name) => name.examCode === seed.examCode) ?? {
      examCode: seed.examCode,
      nameIt: null,
      nameEn: null,
    }
    for (const group of editionsOf(byExam, seed.examCode, chosen))
      relate(group, { weight: SAME_EXAM, reason: { code: "sameExam", exam } })

    for (const next of Map.groupBy(listing, (row) => row.examCode).values()) {
      const [{ examCode, nameIt, nameEn, courses }] = next
      if (examCode === seed.examCode) continue
      const shared = new Set(next.map((row) => row.course)).size
      const nextCodes = next.map((row) => row.courseCode)
      for (const group of editionsOf(byExam, examCode, nextCodes))
        relate(group, {
          weight: shared / (seedCourses * courses),
          reason: { code: "sameYear", exam: { examCode, nameIt, nameEn } },
        })
    }

    const weight = 1 / seedCourses
    const labels = within && inside ? within.course.labels : labelsOf(labelCourses, codes)
    for (const course of labels) {
      const { main, cohort: enrolled, academicYear } = courseGroups(groups, course, cohort, fallback)
      for (const group of main) relate(group, { weight, reason: { code: "course", course } })
      for (const group of enrolled) relate(group, { weight, reason: { code: "cohort", course, academicYear } })
    }
  }
  related.delete(groupKey(source))

  const ranked = rankGroups(
    groups.filter((group) => related.has(groupKey(group)) && isRecommendable(group) && !isCopy(group, source)),
    undefined,
    { ...ranking, context: searchContext(within?.context, within?.course.labels ?? []) }
  )
  // The relation orders the groups before their score does, also among the ones with one title: the first of them stays.
  const titles = new Set<string>()
  return ranked
    .map((group) => ({ group, ...(related.get(groupKey(group)) as Relation) }))
    .sort((a, b) => b.weight - a.weight)
    .filter(({ group }) => {
      const key = `${group.type}:${duplicateKey(group.title)}`
      return !titles.has(key) && titles.add(key)
    })
    .slice(0, options.limit)
    .map(({ group, reason }) => ({ ...toOutput(group, ranking), reason }))
}

/** A course's codes under every regulation: the ones with its name in the catalogue's rows, or with a label of its own. */
const sameCourse = (courseCode: number, rows: readonly CoListed[], labelCourses: readonly LabelCourse[]) => {
  const names = new Set(rows.filter((row) => row.courseCode === courseCode).map((row) => row.course))
  const labels = new Set(labelsOf(labelCourses, [courseCode]))
  return [
    ...new Set([
      courseCode,
      ...rows.filter((row) => names.has(row.course)).map((row) => row.courseCode),
      ...labelCourses.filter((row) => labels.has(coursePath(row.label))).map((row) => row.courseCode),
    ]),
  ]
}

const labelsOf = (labelCourses: readonly LabelCourse[], codes: readonly number[]) => [
  ...new Set(labelCourses.filter((row) => codes.includes(row.courseCode)).map((row) => coursePath(row.label))),
]

/** The group itself again: one title on the same platform. */
const isCopy = (group: DirectoryGroup, source: DirectoryGroup) =>
  group.type === source.type && duplicateKey(group.title) === duplicateKey(source.title)
