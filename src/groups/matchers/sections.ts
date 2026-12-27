import { type CatalogueExam, LETTER_RANGE } from "./exams"

/*
 * What a range of surnames says about a group's course. A course splits its exams by the same ranges ("ACSO ~ IM-PJ",
 * "ELETTRONICA ~ IM-PJ"), and the ranges change with the course and the year, so they are learned from the groups that
 * a person has linked to exams rather than listed here.
 */

/** The range a title ends with, written one way: `A-CM` for "~ A-CM" and "A – CM". Null without one. */
export function letterRange(title: string): string | null {
  const range = title.match(LETTER_RANGE)?.[0].match(/([A-Za-z]+)\s?[-–~]\s?([A-Za-z]+)\s*$/)
  return range ? `${range[1]}-${range[2]}`.toUpperCase() : null
}

/**
 * The courses each range is for: those that list an exam of every group with that range. A range that groups of
 * different courses share says nothing, and is left out.
 */
export function learnSections(
  groups: readonly { title: string; examCodes: readonly string[] }[],
  catalogue: readonly CatalogueExam[]
): Map<string, ReadonlySet<number>> {
  const coursesOf = new Map<string, Set<number>>()
  for (const { examCode, courseCodes } of catalogue)
    coursesOf.set(examCode, new Set([...(coursesOf.get(examCode) ?? []), ...courseCodes]))
  const sections = new Map<string, Set<number>>()
  for (const { title, examCodes } of groups) {
    const range = letterRange(title)
    const courses = new Set(examCodes.flatMap((code) => [...(coursesOf.get(code) ?? [])]))
    if (!range || courses.size === 0) continue
    sections.set(range, sections.get(range)?.intersection(courses) ?? courses)
  }
  return new Map([...sections].filter(([, courses]) => courses.size > 0))
}
