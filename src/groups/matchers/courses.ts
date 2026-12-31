import { labelAcademicYear, normalizeText } from "@/groups/ranking"
import type { SuggestionConfidence } from "@/groups/suggestion-kinds"
import { canonicalWords, initials, isSameWord } from "./text"

/** A degree course of `polimi_courses`, with its track codes (`k_indir`) from the exam catalogue. */
export type CatalogueCourse = {
  courseCode: number
  name: string
  level: "bachelor" | "master" | "single-cycle"
  campuses: readonly string[]
  /** "96/23", or "270" for the regulation it replaces. */
  regulation: string
  tracks?: readonly string[]
  /** As the catalogue writes them: "Italiano", "Inglese". */
  languages?: readonly string[]
}

/** Words of a course's name, or of a label, that every course can have. */
const GENERIC = new Set(["ingegneria", "engineering", "corso", "laurea", "course", "polimi", "studenti", "students"])
/** The campuses at the end of a name: "Ingegneria Gestionale - BV", "Mechanical Engineering - BV,PC". */
const NAME_CAMPUSES = /\s+-\s+(?:BV|CR|LC|MI|MN|PC)(?:\s*,\s*(?:BV|CR|LC|MI|MN|PC))*$/

/** The names a course goes by: the catalogue writes a master's English and Italian ones together, "A - B". */
export function courseNames(name: string): string[] {
  const bare = name.replace(NAME_CAMPUSES, "")
  const parts = bare.split(/\s+-\s+/)
  return parts.length > 1 ? [bare, ...parts] : [bare]
}

/** "Informatici" and "Aerospaziali" for Informatica and Aerospaziale, but not Elettrotecnica for Elettronica. */
export const isInflected = (a: string, b: string) =>
  a === b || (a.length > 5 && b.length > 5 && a.slice(0, -1) === b.slice(0, -1))

export const specific = (words: readonly string[]) => words.filter((word) => !GENERIC.has(word))

export type CourseIndex = {
  /** The courses a part of a title names: "[Gestionale]", "per ing. informatica", "INGMTM", "MAE", "[Aut – Info]". */
  named: (text: string) => Set<number>
  /** Whether a list has an abbreviation of several courses: "Mat" is Matematica and Materiali. */
  isAmbiguous: (text: string) => boolean
  /** Whether a whole text is just a course's name, as in "Polimi Gestionale": a course's group, not an exam's. */
  isCourseName: (text: string) => boolean
  /** The one course these codes are, under its newest regulation (531, not 358); null when they are several courses. */
  single: (courseCodes: readonly number[]) => number | null
}

/** Indexes the courses for the hints of the exam matcher. */
export function courseIndex(courses: readonly CatalogueCourse[]): CourseIndex {
  const entries = courses.map((course) => {
    const names = courseNames(course.name).map(canonicalWords)
    return {
      courseCode: course.courseCode,
      level: course.level,
      identity: [course.level, names.at(1)?.join(" ") ?? names[0].join(" "), ...course.campuses].join("|"),
      old: course.regulation === "270",
      words: names.map(specific).filter((words) => words.length > 0),
      acronyms: new Set(names.map(initials).filter((acronym) => acronym.length >= 3)),
      tracks: new Set(course.tracks?.filter((track) => /^[A-Z]{3}$/.test(track)).map((track) => track.toLowerCase())),
    }
  })
  const namedAlone = (text: string): Set<number> => {
    const words = specific(canonicalWords(text))
    if (words.length === 0) return new Set()
    const byName = entries.filter((entry) =>
      entry.words.some((name) => words.every((word) => name.some((other) => isInflected(word, other))))
    )
    if (byName.length > 0) return new Set(byName.map((entry) => entry.courseCode))
    if (words.length > 1) return new Set()
    const acronym = words[0].replace(/^ing(?=.{3})/, "")
    const byAcronym = entries.filter((entry) => entry.acronyms.has(acronym))
    const found = byAcronym.length > 0 ? byAcronym : entries.filter((entry) => entry.tracks.has(acronym))
    return new Set(found.map((entry) => entry.courseCode))
  }
  /** The courses whose name has a word that starts like this one: "Aut", "Elettro". Never "AUT", which can be a surname. */
  const abbreviated = (text: string): typeof entries => {
    // The word as it is written: "Autom" stands for Automatica in an exam's name, but here for Automazione.
    const start = normalizeText(text).split(" ").at(-1) ?? ""
    if (specific(canonicalWords(text)).length !== 1 || start.length < 3 || text === text.toUpperCase()) return []
    return entries.filter((entry) => entry.words.some((name) => name.some((word) => word.startsWith(start))))
  }
  /** Whether courses of one level have no word in common that starts like the abbreviation. */
  const isShared = (text: string): boolean => {
    const start = normalizeText(text).split(" ").at(-1) ?? ""
    // By level: a bachelor's name is in Italian, and a master's can be only in English.
    return [...Map.groupBy(abbreviated(text), (entry) => entry.level).values()].some((found) => {
      const words = found.map((entry) => new Set(entry.words.flat().filter((word) => word.startsWith(start))))
      return words.reduce((common, own) => common.intersection(own)).size === 0
    })
  }
  const listParts = (text: string) => text.split(/\s*[-–/,+&]\s*/).map((part) => part.trim())
  const partAlone = (part: string) => (part.length < 3 ? new Set<number>() : namedAlone(part))
  return {
    named(text) {
      const whole = namedAlone(text)
      if (whole.size > 0) return whole
      // A list counts only when every part of it is a course: "Aut – Info", "Elettro - Aut".
      const parts = listParts(text)
      if (parts.length < 2) return whole
      const named = parts.map((part) => {
        const alone = partAlone(part)
        return alone.size > 0 ? alone : new Set(abbreviated(part).map((entry) => entry.courseCode))
      })
      return named.every((codes) => codes.size > 0) ? new Set(named.flatMap((codes) => [...codes])) : new Set()
    },
    isAmbiguous(text) {
      if (namedAlone(text).size > 0) return false
      return listParts(text).some((part) => partAlone(part).size === 0 && isShared(part))
    },
    single(courseCodes) {
      const found = entries.filter((entry) => courseCodes.includes(entry.courseCode))
      if (new Set(found.map((entry) => entry.identity)).size !== 1) return null
      return (found.find((entry) => !entry.old) ?? found[0]).courseCode
    },
    isCourseName(text) {
      const words = specific(canonicalWords(text))
      return (
        words.length > 0 &&
        entries.some((entry) =>
          entry.words.some((name) => name.length === words.length && name.every((word, i) => word === words[i]))
        )
      )
    },
  }
}

// --- Course labels ↔ courses ---

/** The level segments labels use, with the level as `polimi_courses` names it. */
export const LEVELS: Record<string, CatalogueCourse["level"]> = {
  lt: "bachelor",
  triennale: "bachelor",
  bachelor: "bachelor",
  lm: "master",
  magistrale: "master",
  master: "master",
  "ciclo-unico": "single-cycle",
  lmcu: "single-cycle",
}

/** The campus words of a slug, with the campus as `polimi_courses` names it. */
export const CAMPUSES: Record<string, string> = {
  leonardo: "Milano Leonardo",
  bovisa: "Milano Bovisa",
  cremona: "Cremona",
  lecco: "Lecco",
  mantova: "Mantova",
  piacenza: "Piacenza",
}
/** A campus as `polimi_courses` names it, from its label (`leonardo`); null for any other word. */
export const campusName = (label: string): string | null => {
  const word = label.toLowerCase()
  return Object.hasOwn(CAMPUSES, word) ? CAMPUSES[word] : null
}
/** Slug words that name no course and no campus: "ingegneria-informatica-online", "design-comunicazione-magistrale". */
const SLUG_NOISE = new Set(["milano", "online", "triennale", "magistrale"])

export type CourseLabel = { labelId: number; label: string }
export type CourseLabelMatch = {
  labelId: number
  courseCode: number
  /** The campus the label is about, when its slug names one: Informatica Leonardo and Cremona are both 531. */
  campus: string | null
  confidence: SuggestionConfidence
  reason: string
}

/** `didattica.<school>.<level>.<course>`, and the cohort's year when there is one; null for any other label. */
export function parseCourseLabel(
  label: string
): { level: string; course: string; path: string; cohort: boolean; year: number | null } | null {
  const [root, school, level, course, ...rest] = label.split(".")
  if (root !== "didattica" || !school || !level || !course || rest.length > 1) return null
  const cohort = rest.length === 1
  const year = cohort ? labelAcademicYear(label) : null
  if (cohort && year === null) return null
  return { level, course, path: [root, school, level, course].join("."), cohort, year }
}

/**
 * The courses each course label is about, from the words of its slug, its level and its campus. A course has one code
 * per regulation (531 and 358 are both Ingegneria Informatica), so a label usually gets two. A cohort label follows its
 * course's label and is matched on its own only when that label does not exist.
 *
 * `exact`: the same words, and one name only. `high`: the same words, but for other campuses or another level than the
 * label's. `medium` and `low`: the courses that share most of its words, for a slug that is not a course's name.
 */
export function matchCourseLabels(
  labels: readonly CourseLabel[],
  courses: readonly CatalogueCourse[]
): CourseLabelMatch[] {
  const known = new Set(labels.map(({ label }) => label))
  const named = courses.map((course) => ({ course, names: courseNames(course.name).map(canonicalWords) }))
  return labels.flatMap(({ labelId, label }) => {
    const parsed = parseCourseLabel(label)
    if (!parsed || (parsed.cohort && known.has(parsed.path))) return []
    const slug = parsed.course.split("-")
    const campusWord = slug.find((word) => Object.hasOwn(CAMPUSES, word))
    const campus = campusWord ? campusName(campusWord) : null
    const words = canonicalWords(
      slug.filter((word) => !Object.hasOwn(CAMPUSES, word) && !SLUG_NOISE.has(word)).join(" ")
    )
    if (words.length === 0) return []
    const level = Object.hasOwn(LEVELS, parsed.level) ? LEVELS[parsed.level] : null

    const scored = named
      .map(({ course, names }) => ({
        course,
        score: Math.max(...names.map((name) => (isAcronym(words, name) ? 0.6 : overlap(words, name)))),
        fits: (!level || course.level === level) && (!campus || course.campuses.includes(campus)),
      }))
      .filter(({ score }) => score > 0)
    // A course of the label's own level and campus comes before a better-looking one elsewhere.
    const fitting = scored.filter(({ fits }) => fits)
    const pool = fitting.length > 0 ? fitting : scored
    const best = Math.max(...pool.map(({ score }) => score))
    return pool
      .filter(({ score }) => score === best)
      .map(({ course, fits }) => {
        const confidence: SuggestionConfidence =
          best === 1 ? (fits ? "exact" : "high") : best >= 0.6 && fits ? "medium" : "low"
        const elsewhere = fits ? "" : ", at another level or campus"
        return {
          labelId,
          courseCode: course.courseCode,
          campus,
          confidence,
          reason: `${best === 1 ? "Same name as" : "Closest name:"} ${course.name}${elsewhere}`,
        }
      })
  })
}

/** "pssd" for Product Service System Design. */
const isAcronym = (words: readonly string[], name: readonly string[]) =>
  words.length === 1 && words[0].length >= 3 && words[0] === initials(name)

/** What a word counts when it is only alike: "elettrica" is not quite "elettronica", which has a course of its own. */
const ALIKE = 0.9

/** How much two names share, 0 to 1: the words in both over the words in either, without the generic ones. */
function overlap(a: readonly string[], b: readonly string[]): number {
  const [left, right] = [specific(a), specific(b)]
  // "Engineering Science" and "Industrial Engineering" keep a word of their own; a bare "ingegneria" has none.
  if (left.length === 0 || right.length === 0) return 0
  let shared = 0
  let score = 0
  for (const word of left) {
    const same = right.includes(word)
    if (!same && !right.some((other) => isSameWord(word, other))) continue
    shared++
    score += same ? 1 : ALIKE
  }
  return score / (left.length + right.length - shared)
}
