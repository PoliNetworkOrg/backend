import { TRPCError } from "@trpc/server"
import type { DB } from "@/db"
import { courses } from "@/db/schema/polimi"
import { COURSE_LEVELS, SCHOOL_IDS } from "@/people/contract"
import type { CatalogueCourse, Profile } from "./contract"

/** Politecnico's courses (`polimi_courses`), every one: active or no longer offered. */
export type CourseCatalogue = () => Promise<CatalogueCourse[]>

/** By school, level and name, in People's order (`people.courses.list`). */
export function sortCatalogue(list: CatalogueCourse[]) {
  return [...list].sort(
    (a, b) =>
      SCHOOL_IDS.indexOf(a.school) - SCHOOL_IDS.indexOf(b.school) ||
      COURSE_LEVELS.indexOf(a.level) - COURSE_LEVELS.indexOf(b.level) ||
      a.name.localeCompare(b.name, "it") ||
      a.code - b.code
  )
}

/** Polimi lists a degree once per regulation, with different codes: same name, level and school are one degree. */
const degreeKey = (course: CatalogueCourse) => JSON.stringify([course.school, course.level, course.name])
/** These course codes with the other codes of the same degrees. */
export function degreeCodes(codes: readonly number[], catalogue: readonly CatalogueCourse[]) {
  const listed = new Set(codes)
  const degrees = new Set(catalogue.filter((course) => listed.has(course.code)).map(degreeKey))
  return new Set([...codes, ...catalogue.filter((c) => degrees.has(degreeKey(c))).map((c) => c.code)])
}

/** The campuses a profile may name: those of the courses still offered. */
export function campusesOf(list: CatalogueCourse[]) {
  return [...new Set(list.filter((c) => c.active).flatMap((c) => c.campuses))].sort((a, b) => a.localeCompare(b, "it"))
}

/** Reads the courses from PostgreSQL, the same table People reads them from. */
export function pgCourseCatalogue(db: Pick<typeof DB, "select">): CourseCatalogue {
  return async () =>
    (
      await db
        .select({
          code: courses.code,
          name: courses.name,
          level: courses.level,
          school: courses.school,
          regulation: courses.regulation,
          campuses: courses.campuses,
          active: courses.active,
        })
        .from(courses)
    ).map((c) => ({ ...c, campuses: [...c.campuses] }))
}

/** The catalogue changes once a year: a load is kept for `ttlMs`, and concurrent callers share one read. */
export function cachedCatalogue(load: CourseCatalogue, ttlMs = 5 * 60_000): CourseCatalogue {
  let value: CatalogueCourse[] | undefined
  let expiresAt = 0
  let loading: Promise<CatalogueCourse[]> | undefined
  return async () => {
    if (value && Date.now() < expiresAt) return value
    loading ??= load()
      .then((list) => {
        value = list
        expiresAt = Date.now() + ttlMs
        return list
      })
      .finally(() => {
        loading = undefined
      })
    return loading
  }
}

/** `read`, given up on after `ms`: for callers that can do without the courses, while the read itself goes on. */
export async function catalogueWithin(read: Promise<CatalogueCourse[]>, ms = 2_000): Promise<CatalogueCourse[]> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`The course catalogue did not answer within ${ms} ms`)), ms)
  })
  try {
    return await Promise.race([read, late])
  } finally {
    clearTimeout(timer)
  }
}

const refuse = (message: string): never => {
  throw new TRPCError({ code: "BAD_REQUEST", message })
}

/** Whether a profile names courses or campuses, which only the catalogue can check. */
export const namesCourses = (p: Profile) => p.courses.length > 0 || p.campuses.length > 0

/**
 * A profile's courses and campuses, against the catalogue. A course no longer offered, or a campus none of the courses
 * still offered lists, stays only on a profile whose published version already lists it; it cannot be chosen again.
 */
export function checkProfileCourses(p: Profile, catalogue: CatalogueCourse[], published: Profile | null) {
  if (p.crossProgramme && p.courses.length) refuse("A cross-programme association lists no courses")
  const byCode = new Map(catalogue.map((c) => [c.code, c]))
  for (const code of p.courses) {
    const course = byCode.get(code)
    if (!course) refuse(`Unknown course ${code}`)
    else if (!course.active && !published?.courses.includes(code)) refuse(`Course ${code} is no longer offered`)
  }
  const campuses = new Set(campusesOf(catalogue))
  for (const campus of p.campuses)
    if (!campuses.has(campus) && !published?.campuses.includes(campus)) refuse(`Unknown campus ${campus}`)
}
