/**
 * The names of Politecnico's exams, so that search also finds a group by the exam it is linked to ("Calculus 1" finds
 * the group of "Analisi e Geometria 1"). README.md, "Exam names".
 */
import { sql } from "drizzle-orm"
import { DB } from "@/db"
import { exams as EXAMS } from "@/db/schema/polimi"
import { runCancellable } from "@/runtime/sql"
import { switches } from "@/switches"
import { kept } from "./kept"
import { examNameScore, type QueryToken, words } from "./ranking"

/** Only a yearly migration changes the names, so a process rarely needs to read them again. */
const REFRESH_MS = 60 * 60 * 1000
const RETRY_MS = 60 * 1000
const READ_LIMIT_MS = 2 * 1000
const READ_DEADLINES = { statementTimeoutMs: READ_LIMIT_MS, lockTimeoutMs: 1000 }

type ExamName = { examCode: string; nameIt: string; nameEn: string }

export interface ExamNames {
  /** The exams whose Italian or English name has the query's words, by code, with their best `examNameScore`. */
  find(tokens: readonly QueryToken[]): Promise<ReadonlyMap<string, number>>
}

export const noExamNames: ExamNames = { find: async () => new Map() }

/** Every loaded year's names, since old groups are linked to old exams. */
const loadExamNames = (signal: AbortSignal): Promise<ExamName[]> =>
  runCancellable<ExamName>(
    DB.$client,
    sql`SELECT DISTINCT ${EXAMS.examCode} AS "examCode", ${EXAMS.nameIt} AS "nameIt", ${EXAMS.nameEn} AS "nameEn"
      FROM ${EXAMS}`,
    { ...READ_DEADLINES, signal }
  )

export function createExamNames(
  options: { load?: (signal: AbortSignal) => Promise<ExamName[]>; now?: () => Date } = {}
): ExamNames {
  const { load = loadExamNames, now } = options
  const names = kept({
    load: async (_now, signal) =>
      (await load(signal)).flatMap(({ examCode, nameIt, nameEn }) =>
        [...new Set([nameIt, nameEn])].map((name) => ({ examCode, words: words(name) }))
      ),
    refreshMs: REFRESH_MS,
    retryMs: RETRY_MS,
    limitMs: READ_LIMIT_MS,
    warning: "[groups] could not read the exam names: searching without new ones",
    now,
  })
  return {
    async find(tokens) {
      const found = new Map<string, number>()
      if (tokens.length === 0) return found
      for (const name of (await names()) ?? []) {
        const score = examNameScore(name.words, tokens)
        if (score > (found.get(name.examCode) ?? 0)) found.set(name.examCode, score)
      }
      return found
    },
  }
}

const examNames = createExamNames()

/** What search looks exam names up in: nothing unless the switch `groups-exam-name-search` is on. */
export const groupExamNames = (): ExamNames => (switches.isOn("groups-exam-name-search") ? examNames : noExamNames)
