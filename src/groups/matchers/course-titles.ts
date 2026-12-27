import { titleAcademicYears, withoutYears } from "@/groups/ranking"
import type { SuggestionConfidence } from "@/groups/suggestion-kinds"
import {
  CAMPUSES,
  type CatalogueCourse,
  type CourseLabel,
  courseIndex,
  courseNames,
  isInflected,
  LEVELS,
  matchCourseLabels,
  parseCourseLabel,
  specific,
} from "./courses"
import { LETTER_RANGE } from "./exams"
import { canonicalWords, initials } from "./text"

/*
 * Which course, cohort, campus and language a group's title is about, and the labels that say so (README.md,
 * "Suggestions"): "Ingegneria Informatica 24/25 Cremona" is `didattica.….ingegneria-informatica-cremona.24-25`,
 * `cremona` and `ita`.
 */

type Level = CatalogueCourse["level"]

/** The label of the groups every course page shows. */
export const SITE_LABEL = "didattica"
/** How many years each level lasts. */
export const COURSE_YEARS: Record<Level, number> = { bachelor: 3, master: 2, "single-cycle": 5 }
/** The longest label, as `common_group_labels` and `common_group_suggestions` store it. */
const MAX_LABEL = 128
const LANGUAGES: Record<string, string> = { Italiano: "ita", Inglese: "eng" }
export const LANGUAGE_LABELS: readonly string[] = Object.values(LANGUAGES)
/** An online course has no campus: the website lists `online` among them. */
const ONLINE = "online"
export const CAMPUS_LABELS: readonly string[] = [...Object.keys(CAMPUSES), ONLINE]

/** `26-27`, as cohort labels end. */
export const cohortSegment = (year: number) =>
  [year, year + 1].map((value) => String(value % 100).padStart(2, "0")).join("-")

// --- Titles ---

const LEVEL_WORDS: [Level, RegExp][] = [
  ["single-cycle", /\bciclo[ -]unico\b|\blmcu\b/gi],
  ["bachelor", /\blt\b|\btriennal[ei]\b|\bbachelor(?:'?s)?\b|\bb\.?sc\b\.?/gi],
  ["master", /\b[12]?lm\b|\bmagistral[ei]\b|\bmaster(?:'?s)?\b|\bm\.?sc\b\.?/gi],
]
/** "Casa dello studente Leonardo da Vinci" is not a campus. */
const campusWord = (campus: string) => new RegExp(`\\b${campus}\\b(?!\\s+da\\s+vinci)`, "gi")
const ONLINE_WORD = /\bon[ -]?line\b/gi
/** Only as a mark, "[ENG]" or "ITA": "Corso di inglese" is not in English. */
const LANGUAGE_MARKS: [string, RegExp][] = [
  ["ita", /[([]\s*(?:ita?|italiano|italian)\s*[)\]]|\bITA\b/g],
  ["eng", /[([]\s*(?:eng?|inglese|english)\s*[)\]]|\bENG\b/g],
]
const FRESHERS = /\bmatricol[ae]\b|\bfreshm[ae]n\b|\bfreshers\b/gi
/** Words that tell a course's own group from an exam's. */
const COURSE_GROUP = /\bpolimi\b|\bpolitecnico(?: di milano)?\b|\[\s*generale\s*\]|\bcorso di laurea\b/gi
const NOISE =
  /\bpolinetwork\b|\bgruppo\b|\bgroup\b|\bstudenti\b|\bstudents\b|\blaure[ae]\b|\b(?:primo|1°) anno\b|\bfirst year\b|\ba\.?a\.?(?=\s|$)/gi
/** A track's code, or a course's acronym, next to the course's name: "T2I - Computer Science and Engineering". */
const CODE = /^[A-Z0-9]{2,5}$/
const SEPARATORS = /\s+[-–|/+]\s+|:\s+|[()[\]{}]/

export type CourseTitle = {
  /** The academic years it names, by their first calendar year. */
  years: number[]
  levels: Level[]
  /** Campus labels: `leonardo`, `online`. */
  campuses: string[]
  /** Language labels: `ita`, `eng`. */
  languages: string[]
  /** For first-year students, as in "Polimi Matricole 2026/27". */
  freshers: boolean
  /** Whether it says to be a course's group, with "Polimi", a level or the like. */
  marked: boolean
  /** Whether it is for some of the students only: "A-M". */
  section: boolean
  /** What is left, which should be the course's name, and its parts. */
  text: string
  parts: string[]
}

/** Reads what a title says next to its course's name. */
export function readCourseTitle(title: string): CourseTitle {
  // "2017 2018" is a year too.
  let text = title
    .normalize("NFKC")
    .replaceAll("’", "'")
    .replace(/(?<!\d)(20\d{2})\s+(20\d{2})(?!\d)/g, "$1/$2")
  const years = [...new Set(titleAcademicYears(text))]
  text = withoutYears(text)
  const take = (pattern: RegExp) => {
    const rest = text.replace(pattern, " ")
    const found = rest !== text
    text = rest
    return found
  }
  const languages = LANGUAGE_MARKS.filter(([, pattern]) => take(pattern)).map(([label]) => label)
  // The Italian flag is decoration: "Polimi Cremona 🇮🇹👈".
  const italian = take(/🇮🇹/gu)
  if (take(/🇬🇧/gu) && !italian && !languages.includes("eng")) languages.push("eng")
  const levels = LEVEL_WORDS.filter(([, pattern]) => take(pattern)).map(([level]) => level)
  const campuses = Object.keys(CAMPUSES).filter((campus) => take(campusWord(campus)))
  if (take(ONLINE_WORD)) campuses.push(ONLINE)
  const freshers = take(FRESHERS)
  const courseGroup = take(COURSE_GROUP)
  take(NOISE)
  text = text.replace(/\p{Extended_Pictographic}/gu, " ")
  const section = LETTER_RANGE.test(text.replace(/[()[\]]/g, " ").trimEnd())
  if (section)
    text = text
      .replace(/[()[\]]/g, " ")
      .trimEnd()
      .replace(LETTER_RANGE, " ")
  return {
    years,
    levels,
    campuses,
    languages,
    freshers,
    marked: courseGroup || freshers || levels.length > 0,
    section,
    text,
    parts: text
      .split(SEPARATORS)
      .map((part) => part.trim())
      .filter((part) => canonicalWords(part).length > 0),
  }
}

export type CourseTitleMatch = {
  /** Every course it can be, under every regulation. */
  courses: CatalogueCourse[]
  /**
   * `exact`: a course's whole name, or the name without "Ingegneria" in a title that says to be a course's group, such
   * as "Polimi Aerospaziale". `high`: that name alone, or one that an exam has too, such as "Polimi Chimica".
   * `medium`: part of a name, or a doubt.
   */
  confidence: Exclude<SuggestionConfidence, "low">
}
export type CourseTitleMatcher = (title: CourseTitle) => CourseTitleMatch | null

/**
 * Builds the matcher of titles that are a course's name and nothing else: an exam's group that names a course, such as
 * "Economia - Aerospaziale 19/20", is not the course's. `examNames` holds the exams' names as `canonicalWords`, since
 * a bare "Meccanica" can be an exam's group too.
 */
export function courseTitleMatcher(
  courses: readonly CatalogueCourse[],
  examNames: ReadonlySet<string>
): CourseTitleMatcher {
  const entries = courses.map((course) => {
    // Only a master's name is written in two languages: "Ingegneria Edile - Architettura" is one name.
    const names = course.level === "master" ? courseNames(course.name) : courseNames(course.name).slice(0, 1)
    const words = names.map(canonicalWords)
    return {
      course,
      keys: words.map((name) => name.join(" ")),
      names: words.map(specific),
      codes: new Set([
        ...words.map(initials).filter((acronym) => acronym.length >= 3),
        ...(course.tracks ?? []).filter((track) => /^[A-Z]{3}$/.test(track)).map((track) => track.toLowerCase()),
      ]),
    }
  })
  type Entry = (typeof entries)[number]
  type Found = { entries: Entry[]; how: "full" | "name" | "part"; translated: boolean }

  const equal = (a: readonly string[], b: readonly string[]) =>
    a.length === b.length && a.every((word, i) => isInflected(word, b[i]))

  /** The courses a text names, by its best reading; null when it says anything else. */
  const find = (text: string, pool: readonly Entry[]): Found | null => {
    const all = canonicalWords(text)
    const key = all.join(" ")
    const words = specific(all)
    if (words.length === 0) return null
    const within = (name: readonly string[], entry: Entry) =>
      words.every((word) => entry.codes.has(word) || name.some((other) => isInflected(word, other)))
    for (const how of ["full", "name", "part"] as const) {
      const fits = (entry: Entry, index: number) =>
        how === "full"
          ? entry.keys[index] === key
          : how === "name"
            ? equal(words, entry.names[index])
            : // The first name of several is all of them together.
              (index > 0 || entry.names.length === 1) && within(entry.names[index], entry)
      const found = pool.flatMap((entry) =>
        entry.names.flatMap((name, index) => (fits(entry, index) ? [{ entry, index, length: name.length }] : []))
      )
      if (found.length === 0) continue
      // Of the longer names, the ones it leaves the least out of: "Design del Prodotto" is Industriale, not Servizio.
      const shortest = Math.min(...found.map(({ length }) => length))
      const closest = how === "part" ? found.filter(({ length }) => length === shortest) : found
      // A course whose own name this is comes before one it only translates: the master's old "Ingegneria Informatica".
      const own = closest.filter(({ index }) => index <= 1)
      const best = own.length > 0 ? own : closest
      return { entries: [...new Set(best.map(({ entry }) => entry))], how, translated: own.length === 0 }
    }
    return null
  }

  /** A title with parts: each has to name the same course, or be a code. */
  const findInParts = (parts: readonly string[], pool: readonly Entry[]): Found | null => {
    const named = parts.filter((part) => !CODE.test(part)).map((part) => find(part, pool))
    if (parts.length < 2 || named.length === 0) return null
    let shared = named[0]?.entries ?? []
    for (const found of named) {
      if (!found || found.how === "part") return null
      shared = shared.filter((entry) => found.entries.includes(entry))
    }
    return shared.length > 0 ? { entries: shared, how: "part", translated: false } : null
  }

  return (title) => {
    const pool = title.levels.length > 0 ? entries.filter(({ course }) => title.levels.includes(course.level)) : entries
    const whole = find(title.text, pool)
    const found = whole && whole.how !== "part" ? whole : (findInParts(title.parts, pool) ?? whole)
    if (!found) return null
    const key = canonicalWords(title.text).join(" ")
    const isExam = examNames.has(key)
    // Without "Polimi", a level or a year, part of a course's name is more often an exam.
    if (!title.marked && (found.how === "part" || (found.how === "name" && isExam && title.years.length === 0)))
      return null

    // The same course under the other regulation, which may have another name in the other language.
    const same = (a: Entry, b: Entry) =>
      a.course.level === b.course.level &&
      a.keys.some((name) => b.keys.includes(name)) &&
      a.course.campuses.some((campus) => b.course.campuses.includes(campus))
    const all = entries.filter((entry) => found.entries.some((other) => same(entry, other)))
    const places = title.campuses.flatMap((campus) => CAMPUSES[campus] ?? [])
    const there = all.filter(({ course }) => course.campuses.some((campus) => places.includes(campus)))
    const elsewhere = places.length > 0 && there.length === 0

    const doubtful =
      found.how === "part" ||
      elsewhere ||
      // "Architettura" is a master, and what people call the bachelor. "Civil Engineering" too, the other way round.
      (title.levels.length === 0 && (found.translated || !key.includes(" ")) && !isOnlyLevel(all)) ||
      (!title.marked && (isExam || title.section))
    return {
      courses: (there.length > 0 ? there : all).map(({ course }) => course),
      confidence: doubtful ? "medium" : (found.how === "full" || title.marked) && !isExam ? "exact" : "high",
    }
  }

  /** Whether no course of another level has a name with the same words: then a title needn't say the level. */
  function isOnlyLevel(found: readonly Entry[]) {
    const words = new Set(found.flatMap((entry) => entry.names.flat()))
    const levels = new Set(found.map((entry) => entry.course.level))
    return !entries.some(
      (entry) =>
        !levels.has(entry.course.level) &&
        // Its own name, not its translation: "Chemical Engineering - Ingegneria Chimica" is not "Chimica" to anybody.
        entry.names[entry.names.length > 1 ? 1 : 0].some((word) => [...words].some((other) => isInflected(word, other)))
    )
  }
}

// --- Labels ---

/** A course's label, without cohort, with the courses it is about. */
export type CourseTarget = {
  path: string
  level: Level | null
  courseCodes: Set<number>
  /** As in `polimi_courses.campuses`; null for every campus of the course. */
  campus: string | null
  online: boolean
  /** Whether a person linked the label to its courses, or accepted it. */
  confirmed: boolean
}

export type LabelCourseLink = { labelId: number; courseCode: number; campus: string | null }

/**
 * The course labels with their courses: those in `links`, or, while a label has none, what the label matcher finds at
 * the label's level and campus, except what a person `refused` (`labelId:courseCode`). A label no course is found for
 * has no codes.
 */
export function courseTargets(
  labels: readonly CourseLabel[],
  courses: readonly CatalogueCourse[],
  links: readonly LabelCourseLink[],
  refused: ReadonlySet<string>
): CourseTarget[] {
  const linked = Map.groupBy(links, (link) => link.labelId)
  const known = new Set(labels.map(({ label }) => label))
  const guessed = Map.groupBy(
    matchCourseLabels(labels, courses).filter(
      // `high` is the right name at another level or campus.
      ({ labelId, courseCode, confidence }) =>
        (confidence === "exact" || confidence === "medium") && !refused.has(`${labelId}:${courseCode}`)
    ),
    (match) => match.labelId
  )
  const targets = new Map<string, CourseTarget>()
  for (const { labelId, label } of labels) {
    const parsed = parseCourseLabel(label)
    if (!parsed) continue
    const own = linked.get(labelId)
    const found = own ?? guessed.get(labelId) ?? []
    const target = targets.get(parsed.path) ?? {
      path: parsed.path,
      level: Object.hasOwn(LEVELS, parsed.level) ? LEVELS[parsed.level] : null,
      courseCodes: new Set<number>(),
      campus: null,
      online: parsed.course.split("-").includes(ONLINE),
      confirmed: false,
    }
    // A cohort label's own courses say nothing about the other cohorts, unless the course has no label itself: one that
    // has no courses stays without, since a person may have refused them.
    if (!parsed.cohort || (!known.has(parsed.path) && target.courseCodes.size === 0)) {
      for (const { courseCode } of found) target.courseCodes.add(courseCode)
      target.campus = found[0]?.campus ?? target.campus
      target.confirmed = own !== undefined
    }
    targets.set(parsed.path, target)
  }
  return [...targets.values()]
}

export type LabelMatch = {
  label: string
  /** The course the title names, under its newest regulation; null when it can be several. */
  courseCode: number | null
  confidence: SuggestionConfidence
  reason: string
}
export type LabelSuggestions = {
  labels: LabelMatch[]
  /** Set when every cohort the group is for has finished its course. */
  pastCohort: { confidence: SuggestionConfidence; reason: string } | null
}
export type LabelSuggester = (group: { title: string; labels: readonly string[] }) => LabelSuggestions

const LEVEL_ORDER: readonly SuggestionConfidence[] = ["exact", "high", "medium", "low"]
const atMost = (level: SuggestionConfidence, confidence: SuggestionConfidence) =>
  LEVEL_ORDER[Math.max(LEVEL_ORDER.indexOf(level), LEVEL_ORDER.indexOf(confidence))]
const yearsText = (year: number) => `${year}/${String((year + 1) % 100).padStart(2, "0")}`

/**
 * Builds the suggester of course, cohort, campus and language labels. It never proposes a label the group has, a course
 * for a group that has one, or a second campus or language. `known` holds the labels that exist: only a cohort's can be
 * new, since accepting it creates it.
 */
export function labelSuggester(options: {
  courses: readonly CatalogueCourse[]
  examNames: ReadonlySet<string>
  targets: readonly CourseTarget[]
  known: ReadonlySet<string>
  /** `currentAcademicYear()`. */
  academicYear: number
}): LabelSuggester {
  const { courses, targets, known, academicYear } = options
  const match = courseTitleMatcher(courses, options.examNames)
  const { single } = courseIndex(courses)

  /** The labels of the matched courses, and whether they leave a choice. */
  const targetsOf = (title: CourseTitle, found: CourseTitleMatch) => {
    const codes = new Set(found.courses.map((course) => course.courseCode))
    const places = title.campuses.flatMap((campus) => CAMPUSES[campus] ?? [])
    const about = targets.filter(
      (target) =>
        [...target.courseCodes].some((code) => codes.has(code)) && target.online === title.campuses.includes(ONLINE)
    )
    const there = about.filter(({ campus }) => campus === null || places.length === 0 || places.includes(campus))
    const chosen = there.length > 0 ? there : about
    // Also when each may be right, as for a course that two schools list: a person decides on more than one.
    return { chosen, several: chosen.length > 1 || there.length === 0 }
  }

  return ({ title: raw, labels }) => {
    const title = readCourseTitle(raw)
    const has = new Set(labels)
    const own = labels.flatMap((label) => parseCourseLabel(label) ?? [])
    const found = match(title)
    const suggestions: LabelMatch[] = []
    const add = (label: string, confidence: SuggestionConfidence, reason: string, courseCode: number | null) => {
      // A course's label may leave no room for the cohort.
      if (!has.has(label) && label.length <= MAX_LABEL) suggestions.push({ label, courseCode, confidence, reason })
    }
    // A cohort further ahead than the next one is a typo.
    const years = title.years.filter((year) => year <= academicYear + 1)
    const courseCode = found && single(found.courses.map((course) => course.courseCode))
    const name = found && [...new Set(found.courses.map((course) => course.name))].slice(0, 2).join(" or ")

    if (own.length > 0) {
      // A person chose the course: at most the cohort is missing.
      if (years.length === 1 && !own.some((label) => label.cohort))
        for (const { path } of own) {
          const ofLabel = targets.find((target) => target.path === path)?.courseCodes ?? []
          add(
            `${path}.${cohortSegment(years[0])}`,
            "high",
            `The title says ${yearsText(years[0])}`,
            single([...ofLabel])
          )
        }
    } else if (found) {
      const { chosen, several } = targetsOf(title, found)
      for (const { path, confirmed } of chosen) {
        const confidence =
          several || years.length > 1 ? "medium" : atMost(confirmed ? "exact" : "high", found.confidence)
        const why = `The title names ${name}${several ? ", which has several labels" : ""}`
        if (years.length === 0) add(path, confidence, why, courseCode)
        for (const year of years)
          add(`${path}.${cohortSegment(year)}`, confidence, `${why}, ${yearsText(year)}`, courseCode)
      }
    } else if (title.freshers && title.parts.length === 0 && years.some((year) => year >= academicYear)) {
      // Every freshman's group: no course's label, but one that puts it on every course page.
      if (known.has(SITE_LABEL) && !labels.some((label) => label === SITE_LABEL || label.startsWith(`${SITE_LABEL}.`)))
        add(SITE_LABEL, "medium", `A group for all the freshmen of ${yearsText(Math.max(...years))}`, null)
    }

    // The newest regulation says where a course is now.
    const current = found?.courses.filter((course) => course.regulation !== "270") ?? []
    const now = current.length > 0 ? current : (found?.courses ?? [])
    const tag = (all: readonly string[], ofCourse: readonly string[], ofTitle: readonly string[], what: string) => {
      if (labels.some((label) => all.includes(label))) return
      const inCourse = new Set(ofCourse)
      const fromCourse = inCourse.size === 1
      const [label, ...others] = fromCourse ? inCourse : ofTitle
      if (label === undefined || others.length > 0 || !known.has(label)) return
      if (fromCourse && found) add(label, atMost("high", found.confidence), `The only ${what} of ${name}`, courseCode)
      else add(label, "high", `The title says the ${what}`, courseCode)
    }
    const online = title.campuses.includes(ONLINE)
    const campusLabel = (campus: string) => Object.keys(CAMPUSES).find((label) => CAMPUSES[label] === campus) ?? campus
    tag(
      CAMPUS_LABELS,
      online ? [] : now.flatMap((course) => course.campuses.map(campusLabel)),
      // "Online Learning Applications" is an exam.
      found ? title.campuses : title.campuses.filter((campus) => campus !== ONLINE),
      "campus"
    )
    tag(
      LANGUAGE_LABELS,
      now.flatMap((course) => (course.languages ?? []).map((language) => LANGUAGES[language] ?? language)),
      title.languages,
      "language"
    )
    return { labels: suggestions, pastCohort: pastCohort(title, own, found) }
  }

  function pastCohort(
    title: CourseTitle,
    own: readonly NonNullable<ReturnType<typeof parseCourseLabel>>[],
    found: CourseTitleMatch | null
  ): LabelSuggestions["pastCohort"] {
    const cohorts = own.flatMap(({ level, year }) =>
      year === null ? [] : [{ year, level: Object.hasOwn(LEVELS, level) ? LEVELS[level] : null }]
    )
    // The course a person chose comes before the one in the title.
    const chosen = own.flatMap(({ level }) => (Object.hasOwn(LEVELS, level) ? [LEVELS[level]] : []))
    const levels =
      chosen.length > 0
        ? chosen
        : found
          ? found.courses.map((course) => course.level)
          : title.freshers && title.parts.length === 0
            ? // Without a level it is for all of them: the longest counts.
              title.levels.length > 0
              ? title.levels
              : (Object.keys(COURSE_YEARS) as Level[])
            : []
    const fromLabels = cohorts.length > 0 || chosen.length > 0
    if (cohorts.length === 0) for (const year of title.years) for (const level of levels) cohorts.push({ year, level })
    if (cohorts.length === 0) return null
    const lasts = ({ level }: { level: Level | null }) => (level ? COURSE_YEARS[level] : COURSE_YEARS["single-cycle"])
    if (cohorts.some((cohort) => academicYear - cohort.year < lasts(cohort))) return null
    return {
      confidence: fromLabels || !found ? "high" : atMost("high", found.confidence),
      reason: `The ${yearsText(Math.max(...cohorts.map(({ year }) => year)))} cohort has finished its ${Math.max(...cohorts.map(lasts))} years`,
    }
  }
}
