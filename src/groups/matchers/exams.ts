import type { SuggestionConfidence } from "@/groups/suggestion-kinds"
import type { CourseIndex } from "./courses"
import { canonicalWords, initials, isSameWord } from "./text"

/** An exam of the catalogue, once per name it has had, with the courses that list it in any loaded year. */
export type CatalogueExam = { examCode: string; nameIt: string; nameEn: string; courseCodes: readonly number[] }

export type ExamMatch = {
  examCode: string
  /** Set when the title says it is one course's edition of an exam other courses share. */
  courseCode: number | null
  confidence: SuggestionConfidence
  reason: string
}

/** One way to read a title: its words, and the parts left out of them. */
type Reading = {
  words: string[]
  /** The parts left out that name courses. */
  courseCodes: Set<number>
  /** The parts left out that can be an acronym of the exam: "ACSO", but also "VENDO". */
  acronyms: string[]
  /** Whether every other part left out is understood: a course, a section, a language. If not, a person checks. */
  explained: boolean
  /** Whether a course is written as an abbreviation of several: "Mat" is Matematica and Materiali. A person checks. */
  ambiguous: boolean
}

/** An exam under one of its names. `qualified`: the name has more: "MECCANICA (PER ING. INFORMATICA)", "INFORMATICA B". */
type Entry = { exam: CatalogueExam; name: string; words: string[]; qualified: boolean }

/** Years and the codes of partner universities' courses, in titles and in the catalogue's names. */
const YEARS = /(?<!\d)(?:a\.?\s?a\.?\s*)?(?:20\d{2}|\d{2})\s*[/-]\s*(?:20)?\d{2}(?!\d)|(?<![\d.])20[12]\d(?![\d.])/gi
const PARTNER_CODES = /\b(?:UIC|BIOE|ECE|MCS|CS|ME)\s*-?\s*\d{3}\b/g
/** "(C.I.)", "[I.C.]": an integrated course. It never tells two exams apart. */
const INTEGRATED = /[([]\s*(?:C\.?\s?I\.?|I\.?\s?C\.?)(?:\s+module)?\s*[)\]]/gi
const BRACKETS = /[([{]([^)\]}]*)[)\]}]/g

/** The part of a title that says which students of an exam it is for: "~ A-CM", "SAZ-ZZZ", "- ME~ROT", "Sez. B". */
export const LETTER_RANGE = /(?:^|[\s,:~-])\s*[A-Z][A-Za-z]{0,3}\s?[-–~]\s?[A-Z][A-Za-z]{0,3}\s*$/
const TILDE = /~.*$/
const SECTION = /\b(?:sez(?:ione|ioni)?|section|scaglione|squadra|prof(?:essor|essore|\.ssa)?|docente)\b.*$/i
/** A single letter at the end, except the numerals I and V: "INFORMATICA B". */
const SECTION_LETTER = /\s[A-HJ-UW-Z]\s*$/
/** Words that say nothing in a title, unless they are in the exam's name: "Group Theory". */
const NOISE = /\b(?:gruppo|group|esame|exam)\b/gi
/** Words that tell a course's group, or a track's. It can still be an exam's ("Analisi 1 Polimi"): a person checks. */
const COURSE_GROUP =
  /\b(?:polimi|polinetwork|politecnico di milano|track magistrale|magistrale|magistrali|triennale)\b/gi
/** A language or a campus in brackets: "[ENG]", "[Leonardo]". */
const PLACE =
  /[([]\s*(?:ita?|eng?|italiano|inglese|english|italian|leonardo|bovisa|cremona|lecco|mantova|piacenza|como)\s*[)\]]/gi
const ACRONYM = /^[A-Z][A-Z0-9&]{1,6}$/
/** Campuses and languages outside brackets: "Fisica Tecnica - BV". */
const PLACE_CODES = new Set(["BV", "CR", "LC", "MI", "MN", "PC", "IT", "ITA", "EN", "ENG"])

/**
 * Words of activities that every course has. A name made only of them ("Tirocinio", "Final examination", "Thematic
 * design studio") is many unrelated exams, so a person checks. How many codes a name has doesn't tell: "Analisi 2" has 13.
 */
const ACTIVITIES = new Set(
  "architectural avviamento degree design erasmus esame exam examination experience external final finale graduation industrial internal internship interdisciplinare laboratorio laboratory laurea preparation preparazione professional progettazione project prova seminar seminario seminars stage studio tematico tesi test thematic thesis tirocinio training work workshop".split(
    " "
  )
)
const isActivity = (words: readonly string[]) => words.every((word) => ACTIVITIES.has(word) || /^\d+$/.test(word))

const withoutCodes = (text: string) =>
  text.replace(INTEGRATED, " ").replace(PARTNER_CODES, " ").replace(YEARS, " ").replaceAll("''", "'")

/** More exams than this with one name, found loosely, say nothing ("Workshop"). An exact name has no limit. */
const MAX_LOOSE_EXAMS = 12

/** `likely`: the courses the group is probably for, when the title doesn't name one (`learnSections`). */
export type ExamMatcher = (title: string, likely?: ReadonlySet<number>) => ExamMatch[]

/**
 * Builds the exam matcher over a catalogue. It links a title to every exam with the matched name, since equal names in
 * different courses are different codes ("Analisi matematica 1" is one group for many of them), and only to the named
 * courses' ones when the title names a course. When none of these has that name, the exam of the named course with every
 * word of the title is meant: "Elettronica [Informatica]" is its "Fondamenti di Elettronica". A person checks it.
 *
 * Levels, best first; a title stops at the first that finds something:
 * 1. `exact`: the title, without section, years and course, is an exam's Italian or English name.
 * 2. `high`: every word of the title is in the name, give or take a typo; or an exact name with a part of the title
 *    left over that says something else, such as capitals that are no acronym of the exam ("VENDO").
 * 3. `medium`: the title is an acronym of the name (API, ACSO), has less than two thirds of its words, or only names an
 *    activity ("Tirocinio").
 */
export function examMatcher(catalogue: readonly CatalogueExam[], courses: CourseIndex): ExamMatcher {
  const byKey = new Map<string, Entry[]>()
  const byWord = new Map<string, Set<Entry>>()
  const byAcronym = new Map<string, Entry[]>()
  /** The initials of each exam's names, short ones too, by code. */
  const acronymsOf = new Map<string, Set<string>>()
  const seen = new Set<string>()
  const add = (exam: CatalogueExam, name: string, text: string, qualified: boolean) => {
    const words = canonicalWords(text)
    const key = words.join(" ")
    if (!key || seen.has(`${exam.examCode} ${key}`)) return
    seen.add(`${exam.examCode} ${key}`)
    const entry = { exam, name, words, qualified }
    push(byKey, key, entry)
    for (const word of words) byWord.set(word, (byWord.get(word) ?? new Set()).add(entry))
    const acronym = initials(words)
    if (acronym.length >= 3) push(byAcronym, acronym, entry)
    acronymsOf.set(exam.examCode, (acronymsOf.get(exam.examCode) ?? new Set()).add(acronym))
  }
  for (const exam of catalogue)
    for (const name of new Set([exam.nameIt, exam.nameEn])) {
      const text = withoutCodes(name)
      add(exam, name, text, false)
      add(exam, name, text.replace(BRACKETS, " "), true)
      // Sections with a code each: "Analisi matematica III A" and "III B" are both Analisi 3.
      add(exam, name, text.replace(BRACKETS, " ").replace(SECTION_LETTER, " "), true)
    }
  const vocabulary = Map.groupBy(byWord.keys(), (word) => word[0])

  /** The entries with every word of the title, those with the fewest other words only. */
  const containing = (words: readonly string[]): Entry[] => {
    let found: Set<Entry> | null = null
    for (const word of words) {
      const alike = (vocabulary.get(word[0]) ?? []).filter((other) => isSameWord(word, other))
      const entries = new Set(alike.flatMap((other) => [...(byWord.get(other) ?? [])]))
      found = found === null ? entries : found.intersection(entries)
      if (found.size === 0) return []
    }
    return shortest([...(found ?? [])])
  }

  /** As `containing`, among the exams of the named courses. No typos: "Elettronica" is almost "Elettrotecnica". */
  const ownContaining = (words: readonly string[], named: ReadonlySet<number>): Entry[] =>
    shortest(
      [...(byWord.get(words[0]) ?? [])].filter(
        (entry) =>
          words.every((word) => entry.words.includes(word)) && entry.exam.courseCodes.some((code) => named.has(code))
      )
    )

  /** The exams of the named courses, or all of them without any; each with the course it is an edition for. */
  const editions = (entries: readonly Entry[], named: ReadonlySet<number>) => {
    if (named.size === 0) return entries.map((entry) => ({ entry, courseCode: null }))
    return entries.flatMap((entry) => {
      const listing = entry.exam.courseCodes.filter((code) => named.has(code))
      return listing.length === 0 ? [] : [{ entry, courseCode: courses.single(listing) }]
    })
  }

  const result = (
    entries: readonly Entry[],
    reading: Reading,
    confidence: SuggestionConfidence,
    why: (name: string) => string
  ): ExamMatch[] => {
    let level = confidence
    let editionsOf = editions(entries, reading.courseCodes)
    if (editionsOf.length === 0) {
      // The course the title names doesn't list the exam: it may be an old edition, or not this exam at all.
      editionsOf = editions(entries, new Set())
      level = worst(level, "high")
    }
    const isAcronym = (part: string) =>
      entries.some((entry) => acronymsOf.get(entry.exam.examCode)?.has(part.toLowerCase().replaceAll("&", "")))
    if (!reading.explained || reading.ambiguous || !reading.acronyms.every(isAcronym)) level = worst(level, "high")
    if (entries.every((entry) => isActivity(entry.words))) level = worst(level, "medium")
    const matches = new Map<string, ExamMatch>()
    for (const { entry, courseCode } of editionsOf)
      if (!matches.has(entry.exam.examCode))
        matches.set(entry.exam.examCode, {
          examCode: entry.exam.examCode,
          courseCode,
          confidence: level,
          reason: why(entry.name),
        })
    return [...matches.values()]
  }

  /** The named courses' exam with every word of the title, when one name fits best. */
  const ownExam = (reading: Reading): ExamMatch[] => {
    const own = ownContaining(reading.words, reading.courseCodes)
    if (new Set(own.map((entry) => entry.words.join(" "))).size !== 1) return []
    return result(own, reading, "high", (name) => `Every word is in ${name}, an exam of the same course`)
  }

  const exact = (reading: Reading): ExamMatch[] => {
    const entries = byKey.get(reading.words.join(" ")) ?? []
    const plain = entries.filter((entry) => !entry.qualified)
    // An exam whose name says more is surely this one only when the title names a course too.
    const usable = reading.courseCodes.size > 0 || plain.length === 0 ? entries : plain
    const confidence =
      reading.courseCodes.size > 0 || plain.length > 0 ? "exact" : reading.words.length > 1 ? "high" : "medium"
    if (usable.length > 0 && editions(usable, reading.courseCodes).length === 0) {
      const own = ownExam(reading)
      if (own.length > 0) return own
    }
    return result(usable, reading, confidence, (name) => `Same name as ${name}`)
  }

  /** As `exact`, with the likely courses as if the title named them; nothing when they have no such exam. */
  const exactForLikely = (reading: Reading, likely: ReadonlySet<number>): ExamMatch[] => {
    const codesOf = new Set(
      catalogue.filter((exam) => exam.courseCodes.some((code) => likely.has(code))).map((exam) => exam.examCode)
    )
    return atMost("high", exact({ ...reading, courseCodes: new Set(likely) }))
      .filter((match) => codesOf.has(match.examCode))
      .map((match) => ({ ...match, courseCode: null }))
  }

  return (title, likely = new Set()) => {
    const readings = readTitle(title, courses)
    const courseGroup = title.search(COURSE_GROUP) >= 0
    /** An exact match, unless the words are a course's name too: "Meccanica" can be either, so a person checks. */
    const exactly = (reading: Reading) => {
      if (likely.size > 0 && reading.courseCodes.size === 0 && !courseGroup) {
        const matches = exactForLikely(reading, likely)
        if (matches.length > 0) return matches
      }
      if (reading.courseCodes.size > 0 || !courses.isCourseName(reading.words.join(" ")))
        return courseGroup ? atMost("medium", exact(reading)) : exact(reading)
      return courseGroup ? [] : atMost("medium", exact(reading))
    }

    for (const reading of readings) {
      const matches = reading.explained ? exactly(reading) : []
      if (matches.length > 0) return matches
    }
    // One group for two exams: "Fondamenti di Chimica - Elettrotecnica".
    const parts = splitTitle(title).map((part) => readTitle(part, courses).flatMap(exactly))
    if (parts.length > 1 && parts.every((matches) => matches.length > 0)) return unique(parts.flat())
    for (const reading of readings) {
      const matches = reading.explained ? [] : exactly(reading)
      if (matches.length > 0) return matches
    }
    if (courseGroup || readings.some((reading) => courses.isCourseName(reading.words.join(" ")))) return []

    for (const reading of readings) {
      if (reading.words.length < 2 || !reading.explained) continue
      const entries = containing(reading.words)
      const names = new Set(entries.map((entry) => entry.words.join(" ")))
      if (entries.length === 0 || names.size > 2) continue
      const enough = reading.words.length / entries[0].words.length >= 2 / 3
      const matches = result(entries, reading, enough ? "high" : "medium", (name) => `Every word is in ${name}`)
      if (matches.length <= MAX_LOOSE_EXAMS) return matches
    }
    // No course has an exam of that name, but the named one can have a longer: "Reti [Informatica]". A bare "II" is none.
    for (const reading of readings) {
      if (!reading.explained || !reading.words.some((word) => /\D{3}/.test(word))) continue
      const matches = ownExam(reading)
      if (matches.length > 0 && matches.length <= MAX_LOOSE_EXAMS) return matches
    }

    for (const { acronym, others } of acronyms(title)) {
      // "PSM - Paesaggi e Strutture in Musica" is not Probabilità e Statistica Matematica: the name it gives must agree.
      const entries = (byAcronym.get(acronym.toLowerCase()) ?? []).filter(
        (entry) => others.length === 0 || others.some((word) => entry.words.some((other) => isSameWord(word, other)))
      )
      const names = new Set(entries.map((entry) => entry.words.join(" ")))
      if (entries.length === 0 || names.size > 3) continue
      const reading = { words: [], courseCodes: new Set<number>(), acronyms: [], explained: true, ambiguous: false }
      const matches = result(entries, reading, "medium", (name) => `${acronym} can stand for ${name}`)
      if (matches.length <= MAX_LOOSE_EXAMS) return matches
    }
    return []
  }
}

const LEVEL_ORDER: readonly SuggestionConfidence[] = ["exact", "high", "medium", "low"]
const worst = (a: SuggestionConfidence, b: SuggestionConfidence) =>
  LEVEL_ORDER.indexOf(a) >= LEVEL_ORDER.indexOf(b) ? a : b

const atMost = (level: SuggestionConfidence, matches: readonly ExamMatch[]) =>
  matches.map((match) => ({ ...match, confidence: worst(match.confidence, level) }))

const unique = (matches: readonly ExamMatch[]) => [
  ...new Map(matches.map((match) => [match.examCode, match] as const)).values(),
]

function push<K, V>(map: Map<K, V[]>, key: K, value: V) {
  const list = map.get(key)
  if (list) list.push(value)
  else map.set(key, [value])
}

/** The entries whose name has the fewest words. */
function shortest(entries: readonly Entry[]): Entry[] {
  const fewest = Math.min(...entries.map((entry) => entry.words.length))
  return entries.filter((entry) => entry.words.length === fewest)
}

/** A title's parts, split at " - " and ": ". */
const splitTitle = (title: string) => splitParts(cleanTitle(title))
const splitParts = (text: string) =>
  withoutSection(text)
    .split(/\s+[-–|]\s+|:\s+/)
    .map((part) => part.trim())
    .filter(Boolean)

const withoutSection = (text: string) => text.replace(SECTION, " ").replace(LETTER_RANGE, " ").replace(TILDE, " ")

const literalTitle = (title: string) => withoutCodes(title).replace(PLACE, " ").replace(COURSE_GROUP, " ")
const cleanTitle = (title: string) => literalTitle(title).replace(NOISE, " ")

/**
 * The acronyms a title is or contains between brackets or dashes ("API", "AXO (ACSO)", "ACSO ~ IM-PJ"), with the words
 * of its longer parts, which must be about the same exam.
 */
function acronyms(title: string): { acronym: string; others: string[] }[] {
  const inBrackets = [...title.matchAll(BRACKETS)].map((match) => match[1].trim())
  const parts = [...new Set([...inBrackets, ...splitTitle(title.replace(BRACKETS, " "))])]
  const others = parts.map(canonicalWords).filter((words) => words.length > 1)
  return parts
    .filter((part) => ACRONYM.test(part) && part.length >= 3)
    .map((acronym) => ({ acronym, others: others.flat() }))
}

/**
 * The ways to read a title, the most literal first: whole, without what is in brackets, without its section, then
 * without the parts before or after a dash. What each leaves out is a hint of the course, or has to be explained.
 */
export function readTitle(title: string, courses: CourseIndex): Reading[] {
  const readings: Reading[] = []
  const seen = new Set<string>()
  const add = (text: string, leftOut: readonly string[]) => {
    const words = canonicalWords(text)
    const key = words.join(" ")
    if (!key || seen.has(key)) return
    seen.add(key)
    const courseCodes = new Set<number>()
    const acronyms: string[] = []
    let explained = true
    let ambiguous = false
    for (const leftover of leftOut) {
      const part = leftover.replace(NOISE, " ").trim()
      // Before the sections: "Aut – Info" has the shape of a range of surnames.
      const named = courses.named(part)
      if (named.size === 0 && canonicalWords(withoutSection(` ${part}`)).length === 0) continue
      for (const code of named) courseCodes.add(code)
      if (named.size > 0 && courses.isAmbiguous(part)) ambiguous = true
      if (named.size > 0 || PLACE_CODES.has(part)) continue
      if (ACRONYM.test(part)) acronyms.push(part)
      else explained = false
    }
    readings.push({ words, courseCodes, acronyms, explained, ambiguous })
  }

  // With every word first: "Group Theory" is an exam's name, "Gruppo Elettrotecnica" is not.
  for (const whole of [literalTitle(title), cleanTitle(title)]) addReadings(whole, add)
  return readings
}

function addReadings(whole: string, add: (text: string, leftOut: readonly string[]) => void) {
  add(whole, [])
  const bracketed = [...whole.matchAll(BRACKETS)].map((match) => match[1].trim()).filter(Boolean)
  const bare = whole.replace(BRACKETS, " ")
  add(bare, bracketed)
  const unsectioned = withoutSection(bare)
  add(unsectioned, bracketed)
  add(unsectioned.replace(SECTION_LETTER, " "), bracketed)
  const parts = splitParts(bare)
  for (let length = parts.length - 1; length > 0; length--)
    for (let start = 0; start + length <= parts.length; start++) {
      const kept = parts.slice(start, start + length)
      // An acronym on its own is a hint, not the exam.
      if (length === 1 && ACRONYM.test(kept[0])) continue
      add(kept.join(" "), [...bracketed, ...parts.slice(0, start), ...parts.slice(start + length)])
    }
}
