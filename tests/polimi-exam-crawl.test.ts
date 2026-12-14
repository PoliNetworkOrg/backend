import { execFile } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { afterEach, describe, expect, it } from "vitest"
import { buildExamFile, type ExamFile, examFileSchema, examsMigrationSql, manifestoUrl } from "@/polimi/exams"
import { type CourseEntry, type CourseFile, MANIFESTI_URL } from "@/polimi/manifesti"
import {
  type CrawlCourse,
  CrawlProgress,
  courseFileFor,
  coursePageUrl,
  crawlExams,
  EXAMS_USAGE,
  examFilePath,
  examFileToCompare,
  formatDuration,
  outputFor,
  parseExamsArgs,
  readCourseList,
  selectCourses,
  selectionLabel,
  UsageError,
  writeExamFile,
} from "../scripts/polimi-courses/exam-crawl"
import {
  BrowserClosedError,
  createFetcher,
  FatalFetchError,
  type PageRequest,
  type Transport,
} from "../scripts/polimi-courses/fetcher"

const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/polimi/manifesto-${name}.html`, import.meta.url), "utf8")
/** The same page in English: its language, and each exam's name with " EN" after it. */
const english = (html: string) =>
  html
    .replace(/jaf_js_LANG\s*=\s*'IT'/g, "jaf_js_LANG = 'EN'")
    .replace(/(<a [^>]*EVN_DETTAGLIO_RIGA_MANIFESTO[^>]*>)(\s*[^<\s][^<]*?)(\s*<\/a>)/g, "$1$2 EN$3")

const SCHOOL_NAMES = {
  "19": "Scuola del Design",
  "1": "Scuola di Ingegneria Civile, Ambientale e Territoriale",
  "225": "Scuola di Ingegneria Industriale e dell'Informazione",
}
/** A course page (`MostraIndirizziPublic.do`): its "Informazioni generali" card and its track list. */
function coursePage(code: number, school: keyof typeof SCHOOL_NAMES, tracks: [string, string][], year = 2026) {
  const field = (label: string, value: string) =>
    `<tr><td class="ElementInfoCard1 jaf-card-element">${label}</td><td class="ElementInfoCard2">${value}</td></tr>`
  const track = ([trackCode, name]: [string, string]) =>
    `<tr><td><a href="/manifesti/manifesti/controller/ManifestoPublic.do?&aa=${year}&k_cf=${school}&k_corso_la=${code}` +
    `&ac_ins=0&k_indir=${trackCode}&lang=IT">${trackCode}</a></td><td>${name}</td></tr>`
  return [
    `<html><body><form><select name="aa"><option value="${year}" selected>${year}/${year + 1}</option></select></form>`,
    "<table>",
    field("Corso di Studio", `Corso ${code} (${code})`),
    field("Scuola", SCHOOL_NAMES[school]),
    field("Livello", "Laurea di Primo Livello"),
    "</table><table>",
    ...tracks.map(track),
    "</table></body></html>",
  ].join("\n")
}

const course = (code: number, school: CourseEntry["school"], regulation: string, active = true): CourseEntry => ({
  code,
  name: `Corso ${code}`,
  level: "bachelor",
  school,
  regulation,
  campuses: ["Milano Leonardo"],
  languages: ["Italiano"],
  activeYears: [1, 2, 3],
  degreeClass: "",
  active,
})
const COURSES: CourseFile = {
  academicYear: 2026,
  courses: [
    course(1021, "design", "96/23"),
    course(507, "icat", "96/23"),
    course(358, "3i", "270"),
    course(999, "auic", "270", false),
  ],
}
/** A course to crawl, expected to be offered when the course file says it's active. */
const toCrawl = ({ code, name, school, regulation, active }: CourseEntry): CrawlCourse => ({
  code,
  name,
  school,
  regulation,
  expectOffered: active,
})
const design = toCrawl(COURSES.courses[0] as CourseEntry)
const icat = toCrawl(COURSES.courses[1] as CourseEntry)
const old = toCrawl(COURSES.courses[3] as CourseEntry)

/** A school's course select for a year (`MostraIndirizziPublic.do`, the search form's answer). */
function schoolList(year: number, courses: [number, string, string][]) {
  const groups = [...new Set(courses.map(([, , regulation]) => regulation))].map(
    (regulation) =>
      `<optgroup label="Laurea di Primo Livello - ord. ${regulation}">` +
      courses
        .filter((course) => course[2] === regulation)
        .map(([code, name]) => `<option value="${code}">${name} (${code})</option>`)
        .join("") +
      "</optgroup>"
  )
  return [
    "<html><body>",
    `<select name="aa"><option value="${year}" selected>${year}/${year + 1}</option></select>`,
    `<select name="k_corso_la">${groups.join("")}</select>`,
    "</body></html>",
  ].join("\n")
}
/** Where the fake site keeps a school's course select: the URL and the school and year of the form. */
const schoolListKey = (year: number, schoolId: string) => `${MANIFESTI_URL} k_cf=${schoolId} aa=${year}`

/** 2024/25 on the site: 3I offers 358 and 422 (which the course file lacks), AUIC 999; Design and ICAT nothing. */
function site2024(pages = new Map<string, string>()) {
  pages.set(schoolListKey(2024, "1"), schoolList(2024, []))
  pages.set(schoolListKey(2024, "19"), schoolList(2024, []))
  pages.set(schoolListKey(2024, "222"), schoolList(2024, [[999, "Corso 999", "270"]]))
  pages.set(
    schoolListKey(2024, "225"),
    schoolList(2024, [
      [358, "Ingegneria Informatica", "270"],
      [422, "Ingegneria della Prevenzione e della Sicurezza nell'Industria di Processo", "270"],
    ])
  )
  pages.set(coursePageUrl(358, 2024), coursePage(358, "225", [["I3I", "Ingegneria Informatica"]], 2024))
  const i3i = (lang: "IT" | "EN") =>
    manifestoUrl({ academicYear: 2024, school: "225", courseCode: 358, trackCode: "I3I", lang })
  pages.set(i3i("IT"), fixture("2024-358-I3I-IT"))
  pages.set(i3i("EN"), english(fixture("2024-358-I3I-IT")))
  return pages
}

const manifesto = (school: string, courseCode: number, trackCode: string, lang: "IT" | "EN") =>
  manifestoUrl({ academicYear: 2026, school, courseCode, trackCode, lang })

/** What the site would answer for 2026: Design's 1021 (two class sections and `***`) and ICAT's 507. */
function site(): Map<string, string> {
  const pages = new Map<string, string>()
  const add = (url: string, html: string) => pages.set(url, html)
  add(
    coursePageUrl(1021, 2026),
    coursePage(1021, "19", [
      ["C1", "Sezione C1"],
      ["C2", "Sezione C2"],
    ])
  )
  for (const [track, name] of [
    ["C1", "2026-1021-C1-IT"],
    ["C2", "2026-1021-C2-IT"],
    ["***", "2026-1021-star-IT"],
  ] as const) {
    add(manifesto("19", 1021, track, "IT"), fixture(name))
    add(manifesto("19", 1021, track, "EN"), english(fixture(name)))
  }
  add(coursePageUrl(507, 2026), coursePage(507, "1", [["OAI", "Percorso in italiano"]]))
  add(manifesto("1", 507, "OAI", "IT"), fixture("2026-507-OAI-IT"))
  add(manifesto("1", 507, "OAI", "EN"), english(fixture("2026-507-OAI-IT")))
  // The site shows another course for one the year doesn't offer.
  add(coursePageUrl(999, 2026), coursePage(1021, "19", []))
  return pages
}

/** Answers from `pages` (404 for anything else), and records what it was asked. */
function fakeSite(pages = site(), options: { failAfter?: number } = {}) {
  const requests: string[] = []
  const transport: Transport = {
    async request(request: PageRequest) {
      if (options.failAfter !== undefined && requests.length >= options.failAfter)
        throw new BrowserClosedError("The headless browser closed")
      const key = request.form ? schoolListKey(Number(request.form.aa), request.form.k_cf as string) : request.url
      requests.push(key)
      const body = pages.get(key)
      return body ? { status: 200, headers: {}, body } : { status: 404, headers: {}, body: "" }
    },
    close: async () => {},
  }
  return { transport, requests }
}
const noWait = { delayMs: 0, sleep: async () => {} }

let dir: string | undefined
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true })
  dir = undefined
})

describe("Polimi exam crawl", () => {
  describe("course selection", () => {
    const codes = (selection: { courses: CrawlCourse[] }) => selection.courses.map((c) => c.code)

    it("takes the courses the year's own file offers, and tells a part of the year from the whole", () => {
      const whole = selectCourses(COURSES, 2026)
      expect(codes(whole)).toEqual([358, 507, 1021])
      expect(whole.partial).toBe(false)
      expect(whole.courses.every((c) => c.expectOffered)).toBe(true)
      // Any narrower choice is part of the year: --regulation as much as --school and --courses.
      const regulation = selectCourses(COURSES, 2026, { regulation: "96/23" })
      expect([codes(regulation), regulation.partial]).toEqual([[507, 1021], true])
      const schools = selectCourses(COURSES, 2026, { schools: ["design", "icat"] })
      expect([codes(schools), schools.partial]).toEqual([[507, 1021], true])
      expect(selectCourses(COURSES, 2026, { schools: ["auic", "design", "icat", "3i"] }).partial).toBe(false)
      expect(selectCourses(COURSES, 2026, { courseCodes: [358, 507, 1021] }).partial).toBe(false)
      // A course named by hand, even an inactive one, which the year may not offer.
      const named = selectCourses(COURSES, 2026, { courseCodes: [999, 507] })
      expect([codes(named), named.partial]).toEqual([[507, 999], true])
      expect(named.courses.find((c) => c.code === 999)?.expectOffered).toBe(false)
      expect(() => selectCourses(COURSES, 2026, { courseCodes: [12] })).toThrow("Not in the course file: 12")
      expect(() => selectCourses(COURSES, 2027)).toThrow(/fetch\.ts --year 2027/)
    })

    it("takes an older year's courses from its course list, and reports the ones the course file lacks", async () => {
      const { transport, requests } = fakeSite(site2024())
      const offered = await readCourseList(createFetcher(transport, noWait), 2024)
      expect(requests).toHaveLength(4)
      expect(offered.map((c) => `${c.code} ${c.school} ${c.regulation}`).sort()).toEqual([
        "358 3i 270",
        "422 3i 270",
        "999 auic 270",
      ])
      // 2024/25 has no course file of its own, and the newest one can't say which courses it offered.
      expect(() => selectCourses(COURSES, 2024)).toThrow(/course list/)
      const whole = selectCourses(COURSES, 2024, {}, offered)
      // 999 is inactive in 2026/27 but 2024/25 offered it; 1021 is 96/23, which 2024/25 didn't offer.
      expect([codes(whole), whole.partial]).toEqual([[358, 422, 999], false])
      expect(whole.courses.every((c) => c.expectOffered)).toBe(true)
      expect(whole.notInCourseFile.map((c) => c.code)).toEqual([422])
      // Every course 2024/25 offered is 270: --regulation 270 is the whole year.
      expect(selectCourses(COURSES, 2024, { regulation: "270" }, offered).partial).toBe(false)
      const school = selectCourses(COURSES, 2024, { schools: ["auic"] }, offered)
      expect([codes(school), school.partial, school.notInCourseFile]).toEqual([[999], true, []])
      const named = selectCourses(COURSES, 2024, { courseCodes: [1021] }, offered)
      expect([codes(named), named.partial, named.courses[0]?.expectOffered]).toEqual([[1021], true, false])
      expect(() => selectCourses(COURSES, 2024, { courseCodes: [12] }, offered)).toThrow(
        "Neither in 2024-25's course list nor in the course file: 12"
      )
    })

    it("moves a course list that shows another year out of the cache, so a re-run asks for it again", async () => {
      dir = await mkdtemp(join(tmpdir(), "polimi-exams-"))
      const early = site2024()
      // Asked before the year is published, the site shows the latest one.
      early.set(schoolListKey(2024, "225"), schoolList(2023, []))
      const first = fakeSite(early)
      await expect(readCourseList(createFetcher(first.transport, { ...noWait, cacheDir: dir }), 2024)).rejects.toThrow(
        "The manifesti don't offer 2024 for school 225"
      )
      const second = fakeSite(site2024())
      const offered = await readCourseList(createFetcher(second.transport, { ...noWait, cacheDir: dir }), 2024)
      expect(offered).toHaveLength(3)
      expect(second.requests).toEqual([schoolListKey(2024, "225")])
    })

    it("reads the year's course file, or the newest one for an older year", async () => {
      dir = await mkdtemp(join(tmpdir(), "polimi-exams-"))
      await writeFile(join(dir, "2025-26.json"), JSON.stringify({ ...COURSES, academicYear: 2025 }))
      await writeFile(join(dir, "2026-27.json"), JSON.stringify(COURSES))
      expect((await courseFileFor(dir, 2025)).academicYear).toBe(2025)
      expect((await courseFileFor(dir, 2024)).academicYear).toBe(2026)
      await expect(courseFileFor(dir, 2027)).rejects.toThrow(/fetch\.ts --year 2027/)
    })
  })

  describe("a part of the year", () => {
    it("writes only to --out, never to the year's file nor into data/exams/", () => {
      const dataDir = join(tmpdir(), "data")
      expect(outputFor({ dataDir, year: 2026, partial: false })).toBe(examFilePath(dataDir, 2026))
      expect(outputFor({ dataDir, year: 2026, partial: false, out: "/tmp/x.json" })).toBe("/tmp/x.json")
      expect(outputFor({ dataDir, year: 2026, partial: true })).toBeNull()
      expect(outputFor({ dataDir, year: 2026, partial: true, out: "/tmp/3i.json" })).toBe("/tmp/3i.json")
      for (const out of [examFilePath(dataDir, 2026), join(dataDir, "exams", "3i.json")])
        expect(() => outputFor({ dataDir, year: 2026, partial: true, out })).toThrow(UsageError)
    })

    it("says so in the file, which the data migration and sql.ts refuse", async () => {
      expect(selectionLabel({ regulation: "96/23", schools: ["3i"], courseCodes: [531, 358] })).toBe(
        "regulation 96/23; schools 3i; courses 531, 358"
      )
      const { file } = buildExamFile(2026, [])
      const part: ExamFile = { ...file, partial: "schools 3i" }
      expect(examFileSchema.parse(part).partial).toBe("schools 3i")
      expect(() => examsMigrationSql(part)).toThrow(/only part of the year \(schools 3i\)/)
      expect(examsMigrationSql(file)).toContain('DELETE FROM "polimi_exams" WHERE "academic_year" = 2026')

      dir = await mkdtemp(join(tmpdir(), "polimi-exams-"))
      const input = join(dir, "2026-27.json")
      const output = join(dir, "0001_polimi_exams_2026_27.sql")
      await writeExamFile(input, part)
      await writeFile(output, "-- Custom SQL migration file, put your code below! --\n")
      const run = promisify(execFile)("bun", ["--no-env-file", "scripts/polimi-courses/sql.ts", input, output], {
        env: { PATH: process.env.PATH },
      })
      await expect(run).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining("holds only part of 2026/2027"),
      })
      expect(await readFile(output, "utf8")).not.toContain("INSERT")
    }, 30_000)
  })

  describe("command line", () => {
    it("reads the options, and turns anything it can't into a usage error", () => {
      expect(parseExamsArgs(["--help"])).toEqual({ help: true })
      expect(parseExamsArgs(["-h"])).toEqual({ help: true })
      expect(parseExamsArgs(["--year", "2026", "--school", "3i, auic", "--cache", "c"])).toEqual({
        year: 2026,
        filters: { regulation: undefined, schools: ["3i", "auic"], courseCodes: undefined },
        cache: "c",
        offline: false,
        out: undefined,
      })
      const cases: [string[], RegExp][] = [
        [["--year", "2026", "--bogus"], /Unknown option '--bogus'/],
        [["--year"], /argument missing/],
        [["2026"], /positional argument/],
        [[], /--year/],
        [["--year", "2026", "--regulation", "509"], /96\/23 or 270/],
        [["--year", "2026", "--school", "polimi"], /--school takes/],
        [["--year", "2026", "--courses", "abc"], /course codes/],
        [["--year", "2026", "--offline"], /--cache/],
      ]
      for (const [args, message] of cases) {
        expect(() => parseExamsArgs(args)).toThrow(UsageError)
        expect(() => parseExamsArgs(args)).toThrow(message)
      }
    })

    it("prints the usage for --help and an unknown option, without a stack trace", async () => {
      const exams = (...args: string[]) =>
        promisify(execFile)("bun", ["--no-env-file", "scripts/polimi-courses/exams.ts", ...args], {
          env: { PATH: process.env.PATH },
        })
      const help = await exams("--help")
      expect(help.stdout.trim()).toBe(EXAMS_USAGE)
      const unknown = await exams("--year", "2026", "--hepl").catch((error) => error)
      expect(unknown.code).toBe(2)
      expect(unknown.stderr).toMatch(/^Unknown option '--hepl'/)
      expect(unknown.stderr).toContain(EXAMS_USAGE)
      expect(unknown.stderr).not.toMatch(/TypeError|at /)
    }, 30_000)
  })
  it("keeps exam files in data/exams/, apart from the course files", async () => {
    dir = await mkdtemp(join(tmpdir(), "polimi-exams-"))
    expect(examFilePath(dir, 2026)).toBe(join(dir, "exams", "2026-27.json"))
    const file = examFileSchema.parse({
      academicYear: 2024,
      exams: [{ examCode: "012345", nameIt: "A", nameEn: "A" }],
      tracks: [],
      groups: [],
    })
    await writeExamFile(examFilePath(dir, 2024), file)
    // fetch.ts reads every data/<yyyy-yy>.json as a course file: none is added there.
    expect(await readdir(dir)).toEqual(["exams"])
    // One exam per line.
    expect(await readFile(examFilePath(dir, 2024), "utf8")).toContain(
      '"exams": [\n    {"examCode":"012345","nameIt":"A","nameEn":"A"}\n  ]'
    )
  })

  it("compares a new file with the year's own, or the newest earlier one with nearly the same courses", async () => {
    dir = await mkdtemp(join(tmpdir(), "polimi-exams-"))
    const dataDir = dir
    const file = (academicYear: number, courseCodes: number[], partial?: string) =>
      examFileSchema.parse({
        academicYear,
        partial,
        exams: [{ examCode: "012345", nameIt: String(academicYear), nameEn: "A" }],
        tracks: courseCodes.map((courseCode) => ({
          courseCode,
          trackCode: "A",
          name: "A",
          sameAs: null,
          years: [],
          groups: [],
        })),
        groups: [],
      })
    const compared = async (next: ExamFile) => (await examFileToCompare(dataDir, next))?.exams[0]?.nameIt
    // 2024/25 holds the 270 courses (358) and one 96/23 course (1021, as 1014 Interaction Design really is): it has
    // both regulations, but not most of 2026/27's courses.
    await writeExamFile(examFilePath(dataDir, 2024), file(2024, [358, 1021]))
    expect(await compared(file(2026, [358, 507, 1021]))).toBeUndefined()
    // A part of a year, written there by hand, isn't compared with.
    await writeExamFile(examFilePath(dataDir, 2025), file(2025, [358, 1021], "schools 3i"))
    expect(await compared(file(2026, [358, 507, 1021]))).toBeUndefined()
    // A re-run compares with the file it replaces.
    await writeExamFile(examFilePath(dataDir, 2026), file(2026, [358, 507, 1021]))
    expect(await compared(file(2026, [358, 507, 1021]))).toBe("2026")
    expect(await compared(file(2027, [507, 1021]))).toBe("2026")
    // A new course leaves 90% in common (10 of 11); a course gone and two new don't (9 of 11).
    const ten = [358, 507, 1021, 1, 2, 3, 4, 5, 6, 7]
    await writeExamFile(examFilePath(dataDir, 2027), file(2027, ten))
    expect(await compared(file(2028, [...ten, 8]))).toBe("2027")
    expect(await compared(file(2028, [...ten.slice(1), 8, 9]))).toBeUndefined()
    // 2024/25 against 2024/25, and nothing older.
    expect(await compared(file(2024, [358, 1021]))).toBe("2024")
    expect(await compared(file(2023, [358]))).toBeUndefined()
  })

  it("reads each track in both languages, the undiversified one too, and one class section's English page only", async () => {
    const { transport, requests } = fakeSite()
    const result = await crawlExams({ year: 2026, courses: [design], fetcher: createFetcher(transport, noWait) })
    expect(result.problems).toEqual([])
    expect(requests).toEqual([
      coursePageUrl(1021, 2026),
      manifesto("19", 1021, "C1", "IT"),
      manifesto("19", 1021, "C1", "EN"),
      // C2 lists C1's exams: its English page isn't needed.
      manifesto("19", 1021, "C2", "IT"),
      // The course page leaves out ***, which C1's page offers.
      manifesto("19", 1021, "***", "IT"),
      manifesto("19", 1021, "***", "EN"),
    ])
    expect(result.pages.map((p) => p.track.trackCode)).toEqual(["C1", "C2", "***"])
    const c2 = result.pages[1]
    const name = c2?.sections[0]?.rows[0]
    expect(name?.nameEn).toBe(`${name?.nameIt} EN`)

    const { file, warnings } = buildExamFile(2026, result.pages)
    expect(warnings).toEqual([])
    expect(file.tracks.map((t) => [t.trackCode, t.sameAs, t.years.map((y) => y.exams.length)])).toEqual([
      ["***", null, [0, 3, 4]],
      ["C1", null, [2, 2, 2]],
      ["C2", "C1", []],
    ])
    expect(file.exams.every((exam) => exam.nameEn === `${exam.nameIt} EN`)).toBe(true)
  })

  it("asks for no undiversified track a course doesn't offer", async () => {
    const { transport, requests } = fakeSite()
    const result = await crawlExams({ year: 2026, courses: [icat], fetcher: createFetcher(transport, noWait) })
    expect(result.problems).toEqual([])
    expect(requests).toEqual([
      coursePageUrl(507, 2026),
      manifesto("1", 507, "OAI", "IT"),
      manifesto("1", 507, "OAI", "EN"),
    ])
  })

  it("skips a course the year doesn't offer, unless the year's course list offers it", async () => {
    const run = (expectOffered: boolean) =>
      crawlExams({
        year: 2026,
        courses: [{ ...old, expectOffered }],
        fetcher: createFetcher(fakeSite().transport, noWait),
      })
    expect(await run(false)).toEqual({
      pages: [],
      problems: [],
      skipped: ["999 Corso 999: not offered in 2026/2027 (the page shows 1021)"],
      rejected: [],
    })
    expect((await run(true)).problems).toEqual([
      "999 Corso 999: not offered in 2026/2027 (the page shows 1021), though the year's course list offers it",
    ])
  })

  it("never takes a course page without a course card for a course the year doesn't offer", async () => {
    dir = await mkdtemp(join(tmpdir(), "polimi-exams-"))
    const cacheDir = dir
    const pages = site()
    // An error or maintenance page, answered with a 200: a problem whether or not the year should offer the course.
    pages.set(coursePageUrl(507, 2026), "<html><body>Servizio temporaneamente non disponibile</body></html>")
    for (const expectOffered of [false, true]) {
      const result = await crawlExams({
        year: 2026,
        courses: [{ ...icat, expectOffered }],
        fetcher: createFetcher(fakeSite(pages).transport, { ...noWait, cacheDir }),
      })
      expect(result.problems).toEqual([
        `507 Corso 507: the course page has no course card (${coursePageUrl(507, 2026)})`,
      ])
      expect(result.skipped).toEqual([])
      // Out of the cache, so the next run doesn't read it back.
      expect(result.rejected).toHaveLength(1)
    }
    const { transport, requests } = fakeSite()
    const again = await crawlExams({
      year: 2026,
      courses: [icat],
      fetcher: createFetcher(transport, { ...noWait, cacheDir }),
    })
    expect(again.problems).toEqual([])
    expect(requests[0]).toBe(coursePageUrl(507, 2026))
  })

  it("never takes the tracks of a course page of another year, or cut short", async () => {
    dir = await mkdtemp(join(tmpdir(), "polimi-exams-"))
    const cacheDir = dir
    const whole = coursePage(1021, "19", [
      ["C1", "Sezione C1"],
      ["C2", "Sezione C2"],
    ])
    const cases: [string, string][] = [
      // 2025's page, which lists only C1: its C1 manifesto for 2026 would pass every later check, and C2 never be read.
      [coursePage(1021, "19", [["C1", "Sezione C1"]], 2025), "the course page shows 2025/2026"],
      [whole.slice(0, whole.indexOf("C2")), "the course page ends before </html>"],
    ]
    for (const [page, message] of cases) {
      const pages = site()
      pages.set(coursePageUrl(1021, 2026), page)
      const { transport, requests } = fakeSite(pages)
      const result = await crawlExams({
        year: 2026,
        courses: [design],
        fetcher: createFetcher(transport, { ...noWait, cacheDir }),
      })
      expect(result.problems).toEqual([`1021 Corso 1021: ${message}`])
      expect(result.pages).toEqual([])
      expect(requests).toEqual([coursePageUrl(1021, 2026)])
      // Out of the cache, so the next run asks the site again.
      expect(result.rejected).toHaveLength(1)
    }
  })

  it("reads an older year's courses, from its course list", async () => {
    const { transport } = fakeSite(site2024())
    const fetcher = createFetcher(transport, noWait)
    const { courses } = selectCourses(COURSES, 2024, { courseCodes: [358] }, await readCourseList(fetcher, 2024))
    const result = await crawlExams({ year: 2024, courses, fetcher })
    expect(result.problems).toEqual([])
    expect(result.pages.map((p) => `${p.academicYear} ${p.courseCode} ${p.track.trackCode}`)).toEqual(["2024 358 I3I"])
  })

  it("notes the pages it can't read or that show something else, and reads the rest", async () => {
    const pages = site()
    pages.delete(manifesto("1", 507, "OAI", "EN"))
    pages.set(manifesto("19", 1021, "***", "IT"), fixture("2026-1021-C1-IT"))
    const result = await crawlExams({
      year: 2026,
      courses: [design, icat],
      fetcher: createFetcher(fakeSite(pages).transport, noWait),
    })
    expect(result.problems).toEqual([
      "1021 *** IT: the page shows 2026 1021 C1 IT",
      `507 OAI EN: ${manifesto("1", 507, "OAI", "EN")}: HTTP 404, empty body`,
    ])
    expect(result.pages.map((p) => `${p.courseCode} ${p.track.trackCode}`)).toEqual(["1021 C1", "1021 C2"])
  })

  it("takes a manifesto page that ends before its tables for a page problem, not a course the year doesn't offer", async () => {
    dir = await mkdtemp(join(tmpdir(), "polimi-exams-"))
    const cacheDir = dir
    const pages = site()
    // The course, track and language are there, the year tables aren't: a page cut short, worth asking for again.
    const oai = fixture("2026-507-OAI-IT")
    pages.set(manifesto("1", 507, "OAI", "IT"), oai.slice(0, oai.indexOf("TitleInfoCard")))
    const first = await crawlExams({
      year: 2026,
      courses: [icat],
      fetcher: createFetcher(fakeSite(pages).transport, { ...noWait, cacheDir }),
    })
    expect(first.problems).toEqual(["507 OAI IT: OAI: the page has no study year table"])
    expect(first.skipped).toEqual([])
    expect(first.pages).toEqual([])
    expect(first.rejected).toHaveLength(1)

    const { transport, requests } = fakeSite()
    const second = await crawlExams({
      year: 2026,
      courses: [icat],
      fetcher: createFetcher(transport, { ...noWait, cacheDir }),
    })
    expect(second.problems).toEqual([])
    expect(second.pages.map((p) => `${p.courseCode} ${p.track.trackCode}`)).toEqual(["507 OAI"])
    expect(requests).toEqual([manifesto("1", 507, "OAI", "IT"), manifesto("1", 507, "OAI", "EN")])
  })

  it("takes a manifesto page cut after a study year for a page problem, and asks for it again", async () => {
    dir = await mkdtemp(join(tmpdir(), "polimi-exams-"))
    const cacheDir = dir
    const pages = site()
    // Years 2 and 3 are missing, though the page's form offers them: a page cut short, even closed as a whole page.
    const oai = fixture("2026-507-OAI-IT")
    const year2 = oai.lastIndexOf("<TABLE", oai.indexOf("2<sup><small>o</small></sup>Anno"))
    pages.set(manifesto("1", 507, "OAI", "IT"), `${oai.slice(0, year2)}</body></html>`)
    const first = await crawlExams({
      year: 2026,
      courses: [icat],
      fetcher: createFetcher(fakeSite(pages).transport, { ...noWait, cacheDir }),
    })
    expect(first.problems).toEqual(["507 OAI IT: OAI: the page lists years 1 of 1, 2, 3"])
    expect(first.skipped).toEqual([])
    expect(first.pages).toEqual([])
    expect(first.rejected).toHaveLength(1)

    const { transport, requests } = fakeSite()
    const second = await crawlExams({
      year: 2026,
      courses: [icat],
      fetcher: createFetcher(transport, { ...noWait, cacheDir }),
    })
    expect(second.problems).toEqual([])
    expect(second.pages.map((p) => `${p.courseCode} ${p.track.trackCode}`)).toEqual(["507 OAI"])
    expect(requests).toEqual([manifesto("1", 507, "OAI", "IT"), manifesto("1", 507, "OAI", "EN")])
  })

  it("moves a wrong page out of the cache, so a re-run asks the site for it again", async () => {
    dir = await mkdtemp(join(tmpdir(), "polimi-exams-"))
    const cacheDir = dir
    const pages = site()
    // Served once: another track's page in place of ***, and a page the parser can't read.
    pages.set(manifesto("19", 1021, "***", "IT"), fixture("2026-1021-C1-IT"))
    pages.set(manifesto("1", 507, "OAI", "EN"), "<html><body>Manutenzione</body></html>")
    const first = await crawlExams({
      year: 2026,
      courses: [design, icat],
      fetcher: createFetcher(fakeSite(pages).transport, { ...noWait, cacheDir }),
    })
    expect(first.problems).toHaveLength(2)
    expect(first.problems[0]).toBe("1021 *** IT: the page shows 2026 1021 C1 IT")
    expect(first.problems[1]).toMatch(/^507 OAI EN: /)
    expect(first.rejected).toHaveLength(2)
    for (const path of first.rejected) expect(existsSync(path)).toBe(true)
    expect(await readdir(join(cacheDir, "rejected"))).toHaveLength(2)
    expect(first.skipped).toEqual([])

    const { transport, requests } = fakeSite()
    const second = await crawlExams({
      year: 2026,
      courses: [design, icat],
      fetcher: createFetcher(transport, { ...noWait, cacheDir }),
    })
    expect(second.problems).toEqual([])
    // Only what was wrong, and the *** English page the first run never got to.
    expect(requests).toEqual([
      manifesto("19", 1021, "***", "IT"),
      manifesto("19", 1021, "***", "EN"),
      manifesto("1", 507, "OAI", "EN"),
    ])
  })

  it("puts a crawl split into runs together from the cache, and asks the site for nothing", async () => {
    dir = await mkdtemp(join(tmpdir(), "polimi-exams-"))
    const cacheDir = dir
    const whole = await crawlExams({
      year: 2026,
      courses: [icat, design],
      fetcher: createFetcher(fakeSite().transport, noWait),
    })
    // Two runs, one course each, into the same cache.
    for (const part of [[design], [icat]]) {
      const result = await crawlExams({
        year: 2026,
        courses: part,
        fetcher: createFetcher(fakeSite().transport, { ...noWait, cacheDir }),
      })
      expect(result.problems).toEqual([])
    }
    const { transport, requests } = fakeSite()
    const offline = createFetcher(transport, { ...noWait, cacheDir, cacheOnly: true })
    const merged = await crawlExams({ year: 2026, courses: [icat, design], fetcher: offline })
    expect(requests).toEqual([])
    expect(buildExamFile(2026, merged.pages)).toEqual(buildExamFile(2026, whole.pages))

    // A course no run read: every page it needs is missing, and still nothing is asked.
    const missing = await crawlExams({ year: 2026, courses: [old], fetcher: offline })
    expect(missing.problems).toEqual([`999 Corso 999: ${coursePageUrl(999, 2026)}: not in the cache`])
    expect(requests).toEqual([])
  })

  it("starts again where a stopped run left off", async () => {
    dir = await mkdtemp(join(tmpdir(), "polimi-exams-"))
    const options = { ...noWait, cacheDir: dir }
    const first = fakeSite(site(), { failAfter: 3 })
    await expect(
      crawlExams({ year: 2026, courses: [design], fetcher: createFetcher(first.transport, options) })
    ).rejects.toBeInstanceOf(FatalFetchError)
    expect(first.requests).toHaveLength(3)

    const second = fakeSite()
    const progress = new CrawlProgress()
    const result = await crawlExams({
      year: 2026,
      courses: [design],
      fetcher: createFetcher(second.transport, { ...options, onRequest: progress.requested }),
      progress,
    })
    expect(result.problems).toEqual([])
    expect(second.requests).toEqual([
      manifesto("19", 1021, "C2", "IT"),
      manifesto("19", 1021, "***", "IT"),
      manifesto("19", 1021, "***", "EN"),
    ])
    expect(progress.requestCount).toBe(3)
  })

  it("logs pages done out of the total, and the time left at the pace the site answers", async () => {
    let now = 0
    const lines: string[] = []
    const progress = new CrawlProgress(
      (line) => lines.push(line),
      () => now
    )
    const { transport } = fakeSite()
    const fetcher = createFetcher(transport, {
      ...noWait,
      onRequest: () => {
        progress.requested()
        now += 6_000
      },
    })
    await crawlExams({ year: 2026, courses: [design, icat], fetcher, progress })
    expect(lines).toEqual([
      // 2 course pages, then 3 tracks in two languages; *** adds 2, C2's English page takes 1 away.
      "[manifesto pages 5/7, 71%, under a minute left] 1021 Corso 1021: C1, C2, *** (*** too; C2 = C1)",
      "[manifesto pages 7/7, 100%, under a minute left] 507 Corso 507: OAI",
    ])
    expect(formatDuration(59_000)).toBe("under a minute")
    expect(formatDuration(44 * 60_000)).toBe("44 min")
    expect(formatDuration(95 * 60_000)).toBe("1 h 35 min")
  })
})
