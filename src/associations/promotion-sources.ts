import { and, asc, eq, exists, ilike, inArray, lte, max, or } from "drizzle-orm"
import type { DB } from "@/db"
import { exams, trackExams } from "@/db/schema/polimi"
import { groups } from "@/db/schema/tg/groups"
import type { PromotionDependencies } from "./promotions"

const LIMIT = 20
const escapeLike = (value: string) => value.replace(/[\\%_]/g, (char) => `\\${char}`)

/**
 * Politecnico's exams, by code or by Italian or English name: those of `year()`, the current academic year, or of the
 * last one loaded before it, as each year's exams arrive with a migration some time after the year has begun.
 */
export function pgPromotionExams(db: typeof DB, year: () => number): PromotionDependencies["exams"] {
  const loadedYear = () =>
    db
      .select({ year: max(exams.academicYear) })
      .from(exams)
      .where(lte(exams.academicYear, year()))
  return {
    async known(codes) {
      if (!codes.length) return new Set()
      const rows = await db
        .select({ code: exams.examCode })
        .from(exams)
        .where(and(eq(exams.academicYear, loadedYear()), inArray(exams.examCode, codes)))
      return new Set(rows.map(({ code }) => code))
    },
    async courses(codes) {
      const byExam = new Map<string, number[]>()
      if (!codes.length) return byExam
      const rows = await db
        .selectDistinct({ code: trackExams.examCode, course: trackExams.courseCode })
        .from(trackExams)
        .where(and(eq(trackExams.academicYear, year()), inArray(trackExams.examCode, codes)))
        .orderBy(asc(trackExams.examCode), asc(trackExams.courseCode))
      for (const { code, course } of rows) byExam.set(code, [...(byExam.get(code) ?? []), course])
      return byExam
    },
    async search(query, courseCode) {
      const text = escapeLike(query)
      const found = await db
        .select({ examCode: exams.examCode, nameIt: exams.nameIt, nameEn: exams.nameEn })
        .from(exams)
        .where(
          and(
            eq(exams.academicYear, loadedYear()),
            or(ilike(exams.examCode, `${text}%`), ilike(exams.nameIt, `%${text}%`), ilike(exams.nameEn, `%${text}%`)),
            courseCode === undefined
              ? undefined
              : exists(
                  db
                    .select({ code: trackExams.examCode })
                    .from(trackExams)
                    .where(
                      and(
                        eq(trackExams.academicYear, exams.academicYear),
                        eq(trackExams.examCode, exams.examCode),
                        eq(trackExams.courseCode, courseCode)
                      )
                    )
                )
          )
        )
        .orderBy(asc(exams.nameIt), asc(exams.examCode))
        .limit(LIMIT)
      const courses = await this.courses(found.map(({ examCode }) => examCode))
      return found.map((exam) => ({ ...exam, courses: courses.get(exam.examCode) ?? [] }))
    },
  }
}

/** The Telegram groups the bot is in. */
export function pgPromotionGroups(
  db: typeof DB,
  search: PromotionDependencies["groups"]["search"]
): PromotionDependencies["groups"] {
  return {
    async known(telegramIds) {
      if (!telegramIds.length) return new Set()
      const rows = await db
        .select({ telegramId: groups.telegramId })
        .from(groups)
        .where(inArray(groups.telegramId, telegramIds))
      return new Set(rows.map(({ telegramId }) => telegramId))
    },
    search,
  }
}
