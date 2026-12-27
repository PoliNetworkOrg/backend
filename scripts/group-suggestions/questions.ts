import { type CourseTarget, cohortSegment } from "@/groups/matchers/course-titles"
import { type CatalogueCourse, type CourseIndex, courseNames } from "@/groups/matchers/courses"
import { type CatalogueExam, LETTER_RANGE, readTitle } from "@/groups/matchers/exams"
import { canonicalWords, initials, isSameWord } from "@/groups/matchers/text"
import { type GroupPlatform, titleAcademicYears, withoutYears } from "@/groups/ranking"
import type { Answer } from "./model"

/*
 * What the model is asked about a group, and what its answers become. It chooses among candidates of the catalogue and
 * of our own labels, so an answer that isn't one of them is dropped.
 */

export type Group = { platform: GroupPlatform; groupId: number; title: string; labels: readonly string[] }

/** The exams with one Italian name: courses that share an exam's name have a code each. */
export type ExamCandidate = {
  /** What the model answers with: the first of `codes`, numbered when another candidate of the question has it too. */
  value: string
  nameIt: string
  nameEn: string
  /** Some of the courses that list it, for the titles that name one. */
  courses: string[]
  codes: { examCode: string; courseCodes: readonly number[] }[]
}
export type LabelCandidate = { value: string; course: string; courseCode: number | null }
export type Question = { group: Group; exams: ExamCandidate[]; labels: LabelCandidate[] }

/** A name with more codes than this is an activity of every course ("Tirocinio", "Workshop"), not an exam. */
const MAX_CODES = 15
/** Enough to tell two exams apart. */
const MAX_COURSES = 5

/** What the shortlist compares titles with: a candidate under one of its names. */
export type Name = { key: string; kind: "exam" | "label"; text: string }

export type CandidateIndex = {
  names: Name[]
  /** The words of a title to compare the names with; null when it has none. */
  textOf: (title: string) => string | null
  /** The candidates that an acronym of the title stands for: "ACSO", "API". */
  byAcronym: (title: string) => string[]
  question: (group: Group, keys: readonly string[], refused: ReadonlySet<string>) => Question
}

/** `refused` keys, as `exam|100001` or `label|didattica.…`. */
export const valueKey = (kind: "exam" | "label", value: string) => `${kind}|${value}`

const newest = (a: CatalogueCourse, b: CatalogueCourse) =>
  Number(a.regulation === "270") - Number(b.regulation === "270")

export function candidateIndex(options: {
  exams: readonly CatalogueExam[]
  courses: readonly CatalogueCourse[]
  targets: readonly CourseTarget[]
  /** The labels that exist. */
  known: ReadonlySet<string>
  index: CourseIndex
}): CandidateIndex {
  const courseOf = new Map(options.courses.map((course) => [course.courseCode, course]))
  const names = new Map<string, Name>()
  const acronyms = new Map<string, Set<string>>()
  const addName = (kind: Name["kind"], key: string, name: string) => {
    const words = canonicalWords(name)
    if (words.length === 0) return
    const text = words.join(" ")
    names.set(`${key} ${text}`, { key, kind, text })
    const acronym = initials(words)
    if (acronym.length >= 3) acronyms.set(acronym, (acronyms.get(acronym) ?? new Set()).add(key))
  }

  const exams = new Map<string, Omit<ExamCandidate, "value">>()
  for (const [name, all] of Map.groupBy(options.exams, (exam) => canonicalWords(exam.nameIt).join(" "))) {
    const codes = [...new Map(all.map(({ examCode, courseCodes }) => [examCode, { examCode, courseCodes }])).values()]
    if (!name || codes.length > MAX_CODES) continue
    const key = `exam:${name}`
    const listing = [...new Set(codes.flatMap(({ courseCodes }) => courseCodes))].flatMap(
      (code) => courseOf.get(code) ?? []
    )
    exams.set(key, {
      nameIt: all[0].nameIt,
      nameEn: all[0].nameEn,
      courses: [...new Set(listing.toSorted(newest).map((course) => course.name))].slice(0, MAX_COURSES),
      codes,
    })
    for (const { nameIt, nameEn } of all) for (const text of [nameIt, nameEn]) addName("exam", key, text)
  }

  const targets = new Map<string, CourseTarget & { course: string; courseCode: number | null }>()
  for (const target of options.targets) {
    const key = `label:${target.path}`
    const courses = [...target.courseCodes].flatMap((code) => courseOf.get(code) ?? []).toSorted(newest)
    // Anybody who can edit labels can write one, and its path is sent: only a course of the catalogue vouches for it.
    if (courses.length === 0) continue
    const course = [...new Set(courses.map(({ name }) => name))].slice(0, 2).join(" or ")
    targets.set(key, { ...target, course, courseCode: options.index.single([...target.courseCodes]) })
    addName("label", key, target.path.split(".").at(-1)?.replaceAll("-", " ") ?? "")
    for (const { name } of courses) for (const text of courseNames(name)) addName("label", key, text)
  }

  return {
    names: [...names.values()],
    textOf: (title) => canonicalWords(withoutYears(title).replace(LETTER_RANGE, " ")).join(" ") || null,
    byAcronym: (title) =>
      [
        ...withoutYears(title)
          .replace(LETTER_RANGE, " ")
          .matchAll(/\b[A-Z]{3,7}\b/g),
      ].flatMap(([acronym]) => [...(acronyms.get(acronym.toLowerCase()) ?? [])]),
    question(group, keys, refused) {
      const years = titleAcademicYears(group.title)
      const question: Question = { group, exams: [], labels: [] }
      for (const key of new Set(keys)) {
        const exam = exams.get(key)
        if (exam) {
          // Without the codes a person already refused for the group.
          const codes = exam.codes.filter(({ examCode }) => !refused.has(valueKey("exam", examCode)))
          if (codes.length > 0) question.exams.push({ ...exam, codes, value: unusedValue(question, codes[0].examCode) })
        }
        const target = targets.get(key)
        if (!target) continue
        for (const value of [target.path, ...years.map((year) => `${target.path}.${cohortSegment(year)}`)])
          if (options.known.has(value) && !refused.has(valueKey("label", value)))
            question.labels.push({ value, course: target.course, courseCode: target.courseCode })
      }
      return question
    },
  }
}

/** An exam renamed over the years is a candidate under each name, with the same code. */
function unusedValue({ exams }: Question, examCode: string): string {
  const used = new Set(exams.map(({ value }) => value))
  let value = examCode
  for (let n = 2; used.has(value); n++) value = `${examCode}#${n}`
  return value
}

export type Proposal = {
  group: Group
  kind: "exam" | "label"
  /** An exam code or a label. */
  value: string
  courseCode: number | null
  /** The exam's name, or the label. */
  name: string
  confidence: "high" | "medium" | "low"
  reason: string
}
export type Outcome =
  | { status: "proposed"; proposals: Proposal[] }
  | { status: "none"; group: Group; reason: string }
  /** The model answered with something that wasn't a candidate, or not at all. */
  | { status: "invalid" | "unanswered"; group: Group }

const MAX_REASON = 300

/** Turns the answers to `questions`, numbered from 1, into proposals. Everything that isn't a candidate is dropped. */
export function readAnswers(questions: readonly Question[], answers: readonly Answer[], index: CourseIndex): Outcome[] {
  return questions.map((question, position): Outcome => {
    const { group } = question
    const answer = answers.find(({ id }) => id === position + 1)
    if (!answer) return { status: "unanswered", group }
    const reason = answer.reason.replace(/\s+/g, " ").trim().slice(0, MAX_REASON)
    if (answer.kind === "none") return { status: "none", group, reason }
    const common = { group, kind: answer.kind, confidence: answer.confidence, reason: reason || "Chosen by the model" }
    if (answer.kind === "label") {
      const label = question.labels.find(({ value }) => value === answer.value)
      if (!label) return { status: "invalid", group }
      return {
        status: "proposed",
        proposals: [{ ...common, value: label.value, courseCode: label.courseCode, name: label.value }],
      }
    }
    const exam = question.exams.find(({ value }) => value === answer.value)
    if (!exam) return { status: "invalid", group }
    return {
      status: "proposed",
      proposals: editions(group.title, exam, index).map((edition) => ({ ...common, ...edition, name: exam.nameIt })),
    }
  })
}

/** Every code of the exam, as the matchers link it, or only those of the course that the title names. */
function editions(title: string, exam: ExamCandidate, index: CourseIndex) {
  const words = canonicalWords(exam.nameIt)
  const named = new Set(
    readTitle(title, index)
      // What is left out of the exam's own words is what can name a course.
      .filter((reading) => reading.words.some((word) => words.some((other) => isSameWord(word, other))))
      .flatMap((reading) => [...reading.courseCodes])
  )
  const ofCourse = exam.codes.flatMap(({ examCode, courseCodes }) => {
    const listing = courseCodes.filter((code) => named.has(code))
    return listing.length > 0 ? [{ value: examCode, courseCode: index.single(listing) }] : []
  })
  return ofCourse.length > 0 ? ofCourse : exam.codes.map(({ examCode }) => ({ value: examCode, courseCode: null }))
}
