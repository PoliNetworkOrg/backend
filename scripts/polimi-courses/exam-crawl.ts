import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import { parseArgs } from "node:util"
import {
  type ExamFile,
  examFileSchema,
  formatExamFile,
  type ListedTrack,
  type Manifesto,
  type ManifestoLanguage,
  type MergedManifesto,
  manifestoUrl,
  mergeLanguages,
  offersUndiversifiedTrack,
  parseManifesto,
  parseTrackList,
  sectionKey,
  UNDIVERSIFIED_TRACK,
} from "../../src/polimi/exams"
import {
  type CourseDetails,
  type CourseEntry,
  type CourseFile,
  courseFileSchema,
  type ListedCourse,
  MANIFESTI_SCHOOLS,
  MANIFESTI_URL,
  type ManifestiSchool,
  parseAcademicYear,
  parseCourseDetails,
  parseCourseList,
} from "../../src/polimi/manifesti"
import { CRAWL_DELAY_MS, FatalFetchError, type PageFetcher } from "./fetcher"

/**
 * The exam step of the yearly import (see README.md, "Exam catalogue"): which courses to read, reading their track
 * pages through the fetcher, and where the year's file goes. `exams.ts` is the command; this module is what it and the
 * tests share.
 */

/** "2026-27" for 2026/2027. */
export const academicYearName = (year: number) => `${year}-${String((year + 1) % 100).padStart(2, "0")}`
/** A year's file name in `data/` (courses) and `data/exams/` (exams). */
export const yearFileName = (year: number) => `${academicYearName(year)}.json`
const YEAR_FILE = /^(\d{4})-\d{2}\.json$/

/**
 * Where a year's exam file goes: `data/exams/`, not next to the course files in `data/`, which `fetch.ts` reads as
 * course files.
 */
export const examFilePath = (dataDir: string, year: number) => join(dataDir, "exams", yearFileName(year))

/** The years with a file in `dir`, ascending. */
async function yearFiles(dir: string) {
  const names = await readdir(dir).catch(() => [] as string[])
  return names
    .flatMap((name) => {
      const year = name.match(YEAR_FILE)?.[1]
      return year ? [{ year: Number(year), path: join(dir, name) }] : []
    })
    .sort((a, b) => a.year - b.year)
}

/**
 * The course file for `year`: the year's own, which says which courses it offers, or else the newest one, which still
 * lists most courses older years offered (they're never deleted, only marked inactive), for courses named by hand and
 * each course's regulation. An older year's courses come from its course list ({@link readCourseList}).
 */
export async function courseFileFor(dataDir: string, year: number): Promise<CourseFile> {
  const files = await yearFiles(dataDir)
  const file = files.find((f) => f.year === year) ?? files.filter((f) => f.year > year).at(-1)
  if (!file)
    throw new Error(
      `No course file for ${academicYearName(year)} or later in ${dataDir}: run fetch.ts --year ${year} first`
    )
  return courseFileSchema.parse(JSON.parse(await readFile(file.path, "utf8")))
}

/** The share of a new file's courses the file it's compared with must also hold. */
export const COMPARED_COURSES = 0.9

/**
 * The exam file to compare a new one with, so the diff shows what changed and not what the two files hold differently:
 * the year's own file (a re-run), or else the newest earlier one that holds nearly every course of the new one
 * ({@link COMPARED_COURSES}). 2026/27 isn't compared with 2024/25, the `270` catalogue, which shares 27 of its 98
 * courses: every exam of the others would show as added. Counting regulations isn't enough: 2024/25 offers one `96/23`
 * course (1014). A partial file is never compared with.
 */
export async function examFileToCompare(dataDir: string, next: ExamFile): Promise<ExamFile | null> {
  const courses = (file: ExamFile) => new Set(file.tracks.map((track) => track.courseCode))
  const wanted = courses(next)
  const files = await yearFiles(join(dataDir, "exams"))
  const candidates = [
    ...files.filter((f) => f.year === next.academicYear),
    ...files.filter((f) => f.year < next.academicYear).reverse(),
  ]
  for (const { path } of candidates) {
    const file = examFileSchema.parse(JSON.parse(await readFile(path, "utf8")))
    const has = courses(file)
    const shared = [...wanted].filter((code) => has.has(code)).length
    if (!file.partial && shared >= wanted.size * COMPARED_COURSES) return file
  }
  return null
}

/** Writes a year's file one exam and one row per line (`formatExamFile`), in `data/exams/`, which Biome leaves alone. */
export async function writeExamFile(path: string, file: ExamFile) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, formatExamFile(file))
}

export type CourseFilters = {
  /** "96/23" or "270". */
  regulation?: string
  schools?: ManifestiSchool[]
  courseCodes?: number[]
}

/** What part of the year `filters` choose, as the partial file says it (`partial`). */
export const selectionLabel = ({ regulation, schools, courseCodes }: CourseFilters) =>
  [
    regulation && `regulation ${regulation}`,
    schools && `schools ${schools.join(", ")}`,
    courseCodes && `courses ${courseCodes.join(", ")}`,
  ]
    .filter(Boolean)
    .join("; ")

/** A course a school's course select in the manifesti lists for a year, with the school. */
export type OfferedCourse = ListedCourse & { school: ManifestiSchool }

/** The search form that shows a school's course select for a year: the one `fetch.ts` sends, so one cache serves both. */
const schoolListForm = (year: number, schoolId: string) => ({
  lang: "IT",
  aa: String(year),
  sede: "ALL_SEDI",
  k_cf: schoolId,
  evn_default: "Aggiorna",
})

/**
 * A school's courses for `year`, from its course select. A page that shows another year (one not published yet) or
 * can't be read is moved out of the cache ({@link PageFetcher.reject}), so the next run asks for it again.
 */
export async function readSchoolCourses(fetcher: PageFetcher, year: number, schoolId: string): Promise<ListedCourse[]> {
  const form = schoolListForm(year, schoolId)
  const html = await fetcher.post(MANIFESTI_URL, form).catch((error: Error) => {
    if (error instanceof FatalFetchError) throw error
    throw new Error(`School ${schoolId}'s course select: ${error.message}`)
  })
  try {
    if (parseAcademicYear(html) !== year) throw new Error(`The manifesti don't offer ${year} for school ${schoolId}`)
    return parseCourseList(html)
  } catch (error) {
    await fetcher.reject(MANIFESTI_URL, form)
    throw error
  }
}

/** Every course `year` offered, from the four schools' course selects: four pages. */
export async function readCourseList(fetcher: PageFetcher, year: number): Promise<OfferedCourse[]> {
  const offered = new Map<number, OfferedCourse>()
  for (const [schoolId, school] of Object.entries(MANIFESTI_SCHOOLS))
    for (const course of await readSchoolCourses(fetcher, year, schoolId))
      if (!offered.has(course.code)) offered.set(course.code, { ...course, school })
  return [...offered.values()]
}

/** A course to read. */
export type CrawlCourse = Pick<CourseEntry, "code" | "name" | "school" | "regulation"> & {
  /**
   * Whether the year offers it, as its course file or course list says: a page that shows another course is then a
   * problem, not a course to skip. Only a course named by hand (`courseCodes`) may not be.
   */
  expectOffered: boolean
}

export type Selection = {
  courses: CrawlCourse[]
  /**
   * Whether the courses are fewer than (or other than) every course the year offers. A partial run doesn't write the
   * year's file, nor compare with another year: the data migration would replace the year's rows with fewer.
   */
  partial: boolean
  /** Courses the year's course list offers that the course file doesn't have: read all the same, and reported. */
  notInCourseFile: OfferedCourse[]
}

/**
 * The courses whose exams to read for `year`, and whether they are the whole year.
 *
 * The year's own course file says which courses the year offers (`active`). A year with no course file of its own
 * (2024/25, the last full `270` catalogue) takes them from `offered`, its course list ({@link readCourseList}): the
 * newest course file can't say which courses an older year offered, and may lack some (it knows the inactive ones from
 * rankings-data). `courseCodes` may also name a course the file has but the year doesn't offer.
 */
export function selectCourses(
  file: CourseFile,
  year: number,
  filters: CourseFilters = {},
  offered?: OfferedCourse[]
): Selection {
  const ownYear = file.academicYear === year
  const yearName = academicYearName(year)
  if (file.academicYear < year)
    throw new Error(`The course file is for ${academicYearName(file.academicYear)}: run fetch.ts --year ${year} first`)
  if (!ownYear && !offered)
    throw new Error(`There's no course file for ${yearName}: its course list has to say which courses it offered`)
  const inFile = new Map(file.courses.map((course) => [course.code, course]))
  const crawlCourse = (
    { code, name, school, regulation }: Pick<CourseEntry, "code" | "name" | "school" | "regulation">,
    expectOffered: boolean
  ): CrawlCourse => ({ code, name, school, regulation, expectOffered })
  const wholeYear = ownYear
    ? file.courses.filter((course) => course.active).map((course) => crawlCourse(course, true))
    : (offered ?? []).map((course) => crawlCourse(course, true))

  let chosen = wholeYear
  if (filters.courseCodes) {
    const unknown = filters.courseCodes.filter((code) => !inFile.has(code) && !wholeYear.some((c) => c.code === code))
    if (unknown.length)
      throw new Error(
        `${ownYear ? "Not in the course file" : `Neither in ${yearName}'s course list nor in the course file`}: ` +
          unknown.join(", ")
      )
    chosen = filters.courseCodes.map(
      (code) => wholeYear.find((course) => course.code === code) ?? crawlCourse(inFile.get(code) as CourseEntry, false)
    )
  }
  const courses = chosen
    .filter(
      (course) =>
        (!filters.regulation || course.regulation === filters.regulation) &&
        (!filters.schools || filters.schools.includes(course.school))
    )
    .sort((a, b) => a.code - b.code)
  const codes = new Set(courses.map((course) => course.code))
  return {
    courses,
    partial: courses.length !== wholeYear.length || wholeYear.some((course) => !codes.has(course.code)),
    notInCourseFile: (offered ?? []).filter((course) => codes.has(course.code) && !inFile.has(course.code)),
  }
}

/**
 * Where a run writes the file: the whole year to the year's file (or `out`); a part only to `out`, and never into
 * `data/exams/`, where it would stand for the whole year.
 */
export function outputFor(options: { dataDir: string; year: number; partial: boolean; out?: string }) {
  const { dataDir, year, partial, out } = options
  if (!partial) return out ?? examFilePath(dataDir, year)
  if (!out) return null
  const inExams = relative(resolve(dataDir, "exams"), resolve(out))
  if (!inExams.startsWith("..") && !isAbsolute(inExams))
    throw new UsageError(`${out}: a part of the year doesn't go in data/exams/, which holds whole years`)
  return out
}

export class UsageError extends Error {
  override name = "UsageError"
}

export const EXAMS_USAGE = `Usage: bun scripts/polimi-courses/exams.ts --year <first year of the academic year, e.g. 2026>
    [--regulation 96/23|270] [--school auic,design,icat,3i] [--courses 531,358]
    [--cache <dir>] [--offline] [--out <file>]

--regulation, --school and --courses choose part of the year: such a run writes nothing but --out, which can't
be in data/exams/, and the file it writes says it's partial. See scripts/polimi-courses/README.md.`

export type ExamsOptions = {
  year: number
  filters: CourseFilters
  /** Keep the raw pages in this directory, so a re-run, or another part of the year, reads them from disk. */
  cache?: string
  /** Read every page from `cache` and ask the site for none: puts together the parts of a split crawl. */
  offline: boolean
  /** Write the file here instead of data/exams/<yyyy-yy>.json. */
  out?: string
}

/** `exams.ts`'s command line. Throws a {@link UsageError}; `{ help: true }` for `--help`. */
export function parseExamsArgs(args: string[]): ExamsOptions | { help: true } {
  let values: Record<string, string | boolean | undefined>
  try {
    values = parseArgs({
      args,
      options: {
        help: { type: "boolean", short: "h", default: false },
        year: { type: "string" },
        regulation: { type: "string" },
        school: { type: "string" },
        courses: { type: "string" },
        cache: { type: "string" },
        offline: { type: "boolean", default: false },
        out: { type: "string" },
      },
    }).values
  } catch (error) {
    // An unknown option, a missing value, a positional argument.
    throw new UsageError((error as Error).message)
  }
  if (values.help) return { help: true }
  const list = (value: string | boolean | undefined) =>
    typeof value === "string"
      ? value
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean)
      : undefined

  const year = Number(values.year)
  if (!Number.isInteger(year) || year < 2021 || year > 2100)
    throw new UsageError("--year is the first year of the academic year")
  const regulation = values.regulation as string | undefined
  if (regulation !== undefined && !["96/23", "270"].includes(regulation))
    throw new UsageError("--regulation takes 96/23 or 270")
  const schoolNames = Object.values(MANIFESTI_SCHOOLS) as string[]
  const schools = list(values.school)
  if (schools?.some((school) => !schoolNames.includes(school)))
    throw new UsageError(`--school takes ${schoolNames.join(", ")}, separated by commas`)
  const courseCodes = list(values.courses)?.map(Number)
  if (courseCodes?.some((code) => !Number.isInteger(code) || code <= 0))
    throw new UsageError("--courses takes course codes")
  const cache = values.cache as string | undefined
  if (values.offline && !cache) throw new UsageError("--offline reads the pages from --cache: give the directory")
  return {
    year,
    filters: { regulation, schools: schools as ManifestiSchool[] | undefined, courseCodes },
    cache,
    offline: Boolean(values.offline),
    out: values.out as string | undefined,
  }
}

/** The course page, with its track list: the same URL `fetch.ts` reads, so one cache serves both. */
export const coursePageUrl = (courseCode: number, year: number) =>
  `${MANIFESTI_URL}?evn_default=EVENTO&aa=${year}&k_corso_la=${courseCode}`

/** The school's id in the manifesti (`k_cf`). */
const schoolId = (school: ManifestiSchool) =>
  Object.entries(MANIFESTI_SCHOOLS).find(([, name]) => name === school)?.[0] as string

/** Measured on the site: the 5-second crawl delay and about 1.2 s to answer. */
const SECONDS_PER_PAGE = CRAWL_DELAY_MS / 1000 + 1.2

export function formatDuration(ms: number) {
  if (ms < 60_000) return "under a minute"
  const minutes = Math.round(ms / 60_000)
  if (minutes < 60) return `${minutes} min`
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`
}

/**
 * Pages read out of how many, and the time left. The time per page comes from the pages asked of the site (see
 * `onRequest` in the fetcher), not those read from the cache, so a resumed run doesn't promise too much.
 */
export class CrawlProgress {
  private done = 0
  private total = 0
  private phase = ""
  private requests = 0
  private firstRequest: number | null = null
  private lastLog = 0

  constructor(
    private readonly log: (message: string) => void = () => {},
    private readonly clock: () => number = Date.now
  ) {}

  /** For the fetcher's `onRequest`. */
  readonly requested = () => {
    this.requests++
    this.firstRequest ??= this.clock()
  }

  get requestCount() {
    return this.requests
  }

  start(phase: string, total: number) {
    this.phase = phase
    this.done = 0
    this.total = total
    this.lastLog = 0
  }

  /** Pages found along the way (the undiversified track), or not needed after all (a class section's English page). */
  adjust(pages: number) {
    this.total += pages
  }

  /** A page was read: logs every tenth one, and whenever `label` is given. */
  page(label?: string) {
    this.done++
    if (label || this.done - this.lastLog >= 10) this.report(label)
  }

  report(label?: string) {
    this.lastLog = this.done
    const percent = this.total ? Math.floor((this.done / this.total) * 100) : 100
    this.log(`[${this.phase} ${this.done}/${this.total}, ${percent}%, ${this.eta()} left]${label ? ` ${label}` : ""}`)
  }

  private eta() {
    const perPage =
      this.firstRequest !== null && this.requests > 1
        ? (this.clock() - this.firstRequest) / (this.requests - 1)
        : SECONDS_PER_PAGE * 1000
    return formatDuration(Math.max(0, this.total - this.done) * perPage)
  }
}

export type CrawlResult = {
  /** Every track read, in both languages. */
  pages: MergedManifesto[]
  /** What stops the year's file from being written: pages that couldn't be read or understood. */
  problems: string[]
  /** Courses the year didn't offer, when that's no surprise (a course named by hand). */
  skipped: string[]
  /** Where the wrong pages went: out of the cache, into its `rejected/` directory ({@link PageFetcher.reject}). */
  rejected: string[]
}

type CoursePlan = { course: CrawlCourse; school: string; tracks: ListedTrack[] }
type ReadPage = { url: string; html: string; manifesto: Manifesto }

/** Whether two tracks' pages list the same exams and groups, in any order within each table (Design's C1, C2…). */
function sameExams(a: Manifesto, b: Manifesto) {
  const content = (m: Manifesto) =>
    JSON.stringify(
      m.sections.map((section) => [
        sectionKey(section),
        section.kind === "group" ? section.groupId : section.groups.map((g) => g.groupId).sort(),
        section.rows.map((row) => JSON.stringify(row)).sort(),
      ])
    )
  return content(a) === content(b)
}

/** A track whose Italian page matches `twin`'s, with `twin`'s English names: its own English page isn't needed. */
function withNamesOf(it: Manifesto, twin: MergedManifesto): MergedManifesto {
  const sections = it.sections.map((section, i) => {
    const other = twin.sections[i]?.rows ?? []
    const rows = section.rows.map(({ name, ...row }) => ({
      ...row,
      nameIt: name,
      nameEn: other.find((o) => o.examCode === row.examCode)?.nameEn ?? name,
    }))
    return { ...section, rows }
  })
  return { academicYear: it.academicYear, courseCode: it.courseCode, track: it.track, sections }
}

/**
 * Reads the exams of `courses` for `year`: each course's page for its track list, then each track's manifesto in
 * Italian and English. It also reads the undiversified track (`***`) when a course's manifesto offers it, and skips the
 * English page of a track whose Italian page lists the same exams as an earlier track of the course (the builder
 * points it to that one).
 *
 * A page that can't be read or understood is a problem, and the crawl goes on with the next one, so one run lists them
 * all. A page that came back but is wrong (no course card, another course, track or year, markup the parsers don't
 * read) is also moved out of the cache, so the next run asks the site for it again instead of reading the same page
 * back. A {@link FatalFetchError} (the WAF, the browser gone) stops the crawl.
 */
export async function crawlExams(options: {
  year: number
  courses: CrawlCourse[]
  fetcher: PageFetcher
  progress?: CrawlProgress
  log?: (message: string) => void
}): Promise<CrawlResult> {
  const { year, courses, fetcher, log = () => {} } = options
  const progress = options.progress ?? new CrawlProgress()
  const pages: MergedManifesto[] = []
  const problems: string[] = []
  const skipped: string[] = []
  const rejected: string[] = []
  const yearName = `${year}/${year + 1}`
  /** A request that failed: noted, unless nothing after it can work. */
  const noted = (where: string) => (error: Error) => {
    if (error instanceof FatalFetchError) throw error
    problems.push(`${where}: ${error.message}`)
    return null
  }
  /** Pages that came back wrong: noted, and moved out of the cache. */
  async function wrong(where: string, urls: string[], message: string) {
    problems.push(`${where}: ${message}`)
    for (const url of urls) {
      const moved = await fetcher.reject(url)
      if (moved) rejected.push(moved)
    }
    return null
  }

  // The course pages first, so the manifesto pages' total is known before reading them.
  const plans: CoursePlan[] = []
  progress.start("course pages", courses.length)
  for (const course of courses) {
    const where = `${course.code} ${course.name}`
    const url = coursePageUrl(course.code, year)
    const html = await fetcher.get(url).catch(noted(where))
    progress.page()
    if (html === null) continue
    let details: CourseDetails | null
    try {
      details = parseCourseDetails(html)
    } catch (error) {
      await wrong(where, [url], (error as Error).message)
      continue
    }
    // An error or maintenance page, or new markup: not a course the year doesn't offer, which shows another course.
    if (!details) {
      await wrong(where, [url], `the course page has no course card (${url})`)
      continue
    }
    // The tracks to read come from this page alone: another year's page lists that year's tracks, and a page cut short
    // only those before the cut. Either would leave the others out of a file that looks whole.
    const shownYear = parseAcademicYear(html)
    if (shownYear !== year) {
      await wrong(where, [url], `the course page shows ${shownYear ? `${shownYear}/${shownYear + 1}` : "no year"}`)
      continue
    }
    if (!/<\/html>\s*$/i.test(html)) {
      await wrong(where, [url], "the course page ends before </html>")
      continue
    }
    if (details.code !== course.code) {
      // A page asked for a course the year doesn't offer shows another one.
      const message = `not offered in ${yearName} (the page shows ${details.code})`
      if (course.expectOffered) await wrong(where, [url], `${message}, though the year's course list offers it`)
      else skipped.push(`${where}: ${message}`)
      continue
    }
    try {
      plans.push({ course, school: schoolId(details.school), tracks: parseTrackList(html) })
    } catch (error) {
      await wrong(where, [url], (error as Error).message)
    }
  }
  const tracks = plans.reduce((sum, plan) => sum + Math.max(plan.tracks.length, 1), 0)
  log(`${plans.length} courses offered in ${yearName}, with ${tracks} tracks: about ${tracks * 2} pages`)

  progress.start("manifesto pages", tracks * 2)
  for (const plan of plans) {
    const { course } = plan
    async function read(track: ListedTrack, lang: ManifestoLanguage): Promise<ReadPage | null> {
      const where = `${course.code} ${track.trackCode} ${lang}`
      const url = manifestoUrl({ academicYear: year, school: plan.school, courseCode: course.code, ...track, lang })
      const html = await fetcher.get(url).catch(noted(where))
      progress.page()
      if (html === null) return null
      let manifesto: Manifesto
      try {
        manifesto = parseManifesto(html)
      } catch (error) {
        return wrong(where, [url], (error as Error).message)
      }
      // A page asked for a track or year the site doesn't have may show another one.
      const shown = `${manifesto.academicYear} ${manifesto.courseCode} ${manifesto.track.trackCode} ${manifesto.lang}`
      if (shown !== `${year} ${course.code} ${track.trackCode} ${lang}`)
        return wrong(where, [url], `the page shows ${shown}`)
      return { url, html, manifesto }
    }

    // A course page that lists no tracks may still have the undiversified one.
    const queue = plan.tracks.length
      ? [...plan.tracks]
      : [{ trackCode: UNDIVERSIFIED_TRACK, name: "Non diversificato" }]
    const merged: { manifesto: Manifesto; page: MergedManifesto }[] = []
    const notes: string[] = plan.tracks.length ? [] : ["the course page lists no tracks"]
    let checkedUndiversified = false
    for (const track of queue) {
      const it = await read(track, "IT")
      if (!it) {
        progress.adjust(-1)
        continue
      }
      if (!checkedUndiversified) {
        checkedUndiversified = true
        let offered = false
        try {
          offered = offersUndiversifiedTrack(it.html)
        } catch (error) {
          await wrong(`${course.code} ${track.trackCode} IT`, [it.url], (error as Error).message)
        }
        if (offered && !queue.some((t) => t.trackCode === UNDIVERSIFIED_TRACK)) {
          queue.push({ trackCode: UNDIVERSIFIED_TRACK, name: "Non diversificato" })
          progress.adjust(2)
          notes.push(`${UNDIVERSIFIED_TRACK} too`)
        }
      }
      const twin = merged.find((other) => sameExams(other.manifesto, it.manifesto))
      if (twin) {
        pages.push(withNamesOf(it.manifesto, twin.page))
        progress.adjust(-1)
        notes.push(`${track.trackCode} = ${twin.manifesto.track.trackCode}`)
        continue
      }
      const en = await read(track, "EN")
      if (!en) continue
      try {
        const page = mergeLanguages(it.manifesto, en.manifesto)
        pages.push(page)
        merged.push({ manifesto: it.manifesto, page })
      } catch (error) {
        // The two languages' pages don't match: either may be the wrong one.
        await wrong(`${course.code} ${track.trackCode}`, [it.url, en.url], (error as Error).message)
      }
    }
    const trackCodes = queue.map((t) => t.trackCode).join(", ")
    progress.report(`${course.code} ${course.name}: ${trackCodes}${notes.length ? ` (${notes.join("; ")})` : ""}`)
  }
  return { pages, problems, skipped, rejected }
}
