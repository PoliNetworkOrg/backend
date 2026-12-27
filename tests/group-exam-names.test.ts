import { beforeEach, describe, expect, it, vi } from "vitest"

vi.hoisted(() => {
  Object.assign(process.env, {
    NODE_ENV: "test",
    LOG_LEVEL: "silent",
    ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    DB_HOST: "localhost",
    DB_USER: "postgres",
    DB_PASS: "postgres",
  })
})
const log = vi.hoisted(() => ({ error: vi.fn(), warn: vi.fn(), debug: vi.fn(), info: vi.fn() }))
vi.mock("@/logger", () => ({ logger: log }))
const isOn = vi.hoisted(() => vi.fn((_: string) => false))
vi.mock("@/switches", () => ({ switches: { isOn } }))
vi.mock("@/db", async () => ({
  DB: {},
  SCHEMA: {
    COMMON: (await import("@/db/schema/common")).schema,
    TG: (await import("@/db/schema/tg")).schema,
    WA: (await import("@/db/schema/wa")).schema,
  },
}))

const { createExamNames, groupExamNames, noExamNames } = await import("@/groups/exam-names")
const { queryTokens, textScore, WEIGHTS } = await import("@/groups/ranking")

const NAMES = [
  { examCode: "100001", nameIt: "ANALISI E GEOMETRIA 1", nameEn: "CALCULUS 1" },
  { examCode: "100002", nameIt: "ANALISI E GEOMETRIA 2", nameEn: "CALCULUS 2" },
  { examCode: "100003", nameIt: "ANALISI MATEMATICA 1 + ALGEBRA", nameEn: "CALCULUS 1 + ALGEBRA" },
]
const find = async (query: string) =>
  Object.fromEntries(await createExamNames({ load: async () => NAMES }).find(queryTokens(query)))

beforeEach(() => vi.clearAllMocks())

describe("finding exams by name", () => {
  it("reads both names, with numerals written either way", async () => {
    const both = { "100001": WEIGHTS.exactExam, "100003": WEIGHTS.examWords + WEIGHTS.wholeWords }
    expect(await find("calculus 1")).toEqual(both)
    expect(await find("Calculus I")).toEqual(both)
    expect(await find("geometria analisi 2")).toEqual({ "100002": WEIGHTS.examWords + WEIGHTS.wholeWords })
  })

  it("needs every word, the start of one at least", async () => {
    expect(await find("calculus fisica")).toEqual({})
    expect(Object.keys(await find("calc 2"))).toEqual(["100002"])
    expect(await find("???")).toEqual({})
  })

  it("scores an exam's name below the same words in a title, and above a typo", () => {
    const tokens = queryTokens("calculus 1")
    const group = { id: 1, type: "tg" as const, title: "Analisi", tag: null, labels: [], similarity: 0.4 }
    const byExam = textScore({ ...group, examText: WEIGHTS.exactExam }, tokens)
    expect(byExam).toBe(WEIGHTS.exactExam)
    expect(textScore({ ...group, title: "Gruppo Calculus 1" }, tokens)).toBeGreaterThan(byExam)
    expect(textScore({ ...group, title: "Calculus 1", examText: 60 }, tokens)).toBe(WEIGHTS.exactTitle)
    expect(textScore(group, tokens)).toBeLessThan(WEIGHTS.examWords)
    expect(textScore({ ...group, examText: 60 }, [])).toBe(0)
  })
})

describe("keeping the names", () => {
  it("reads them once an hour, keeps the last ones after a failure and tries again a minute later", async () => {
    let now = Date.parse("2026-12-11T12:00:00Z")
    const load = vi.fn(async () => NAMES)
    const names = createExamNames({ load, now: () => new Date(now) })
    const tokens = queryTokens("calculus 2")
    await Promise.all([names.find(tokens), names.find(tokens)])
    expect(load).toHaveBeenCalledTimes(1)
    now += 60 * 60 * 1000
    load.mockRejectedValueOnce(new Error("Failed query: params"))
    expect((await names.find(tokens)).size).toBe(1)
    await vi.waitFor(() => expect(log.warn).toHaveBeenCalledTimes(1))
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain("params")
    expect((await names.find(tokens)).size).toBe(1)
    expect(load).toHaveBeenCalledTimes(2)
    now += 60 * 1000
    await names.find(tokens)
    expect(load).toHaveBeenCalledTimes(3)
  })

  it("finds nothing while they can't be read, and never throws", async () => {
    const names = createExamNames({ load: () => Promise.reject(new Error("down")) })
    expect(await names.find(queryTokens("calculus"))).toEqual(new Map())
  })

  it("is off unless the switch is on", () => {
    expect(groupExamNames()).toBe(noExamNames)
    isOn.mockImplementation((name) => name === "groups-exam-name-search")
    expect(groupExamNames()).not.toBe(noExamNames)
  })
})
