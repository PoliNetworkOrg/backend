import { readdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { parseArgs } from "node:util"
import {
  type CourseEntry,
  type CourseFile,
  courseFileSchema,
  diffCourseFiles,
  type ListedCourse,
  MANIFESTI_SCHOOLS,
  MANIFESTI_URL,
  parseAcademicYear,
  parseCourseDetails,
  parseCourseList,
  rankingsDataCodes,
  sortCourses,
} from "../../src/polimi/manifesti"
import { createFetcher, FatalFetchError, fetchTransport, openFetcher, type PageFetcher } from "./fetcher"

/**
 * Builds one academic year's course list from Politecnico's manifesti (see README.md):
 *
 *   bun scripts/polimi-courses/fetch.ts --year 2026 [--cache] [--plain]
 */

const { values } = parseArgs({
  options: {
    year: { type: "string" },
    "rankings-data": {
      type: "string",
      default: "https://raw.githubusercontent.com/PoliNetworkOrg/rankings-data/main/data/output/manifesti/all.json",
    },
    /** Keep the raw pages in .cache/ (git-ignored), so a re-run reads them from disk. */
    cache: { type: "boolean", default: false },
    /** A plain fetch instead of the headless browser: fails while the AWS WAF challenges it. */
    plain: { type: "boolean", default: false },
  },
})
const year = Number(values.year)
if (!Number.isInteger(year) || year < 2021 || year > 2100) {
  console.error(
    "Usage: bun scripts/polimi-courses/fetch.ts --year <first year of the academic year, e.g. 2026> [--cache] [--plain]"
  )
  process.exit(2)
}
if (values.plain && values.cache) {
  // A cached page would answer without asking the site, and --plain is there to see whether the WAF still challenges it.
  console.error("--plain checks whether a plain request still meets the WAF: run it without --cache")
  process.exit(2)
}
const dataDir = join(import.meta.dir, "data")
const fileName = (y: number) => `${y}-${String((y + 1) % 100).padStart(2, "0")}.json`

/** A school's course select for the year, through the page's own search form. */
const schoolPage = (fetcher: PageFetcher, schoolId: string) =>
  fetcher.post(MANIFESTI_URL, {
    lang: "IT",
    aa: String(year),
    sede: "ALL_SEDI",
    k_cf: schoolId,
    evn_default: "Aggiorna",
  })
const coursePage = (fetcher: PageFetcher, code: number, academicYear: number) =>
  fetcher.get(`${MANIFESTI_URL}?evn_default=EVENTO&aa=${academicYear}&k_corso_la=${code}`)

/** From GitHub, not the manifesti: a plain fetch with no crawl delay, but a 5xx or a network error is tried again. */
async function rankingsData(url: string) {
  const body = await createFetcher(fetchTransport(), { delayMs: 1_000 }).get(url)
  return rankingsDataCodes(JSON.parse(body))
}

/** The page's "Ordinamento 270/04" or "D.M. 1648-1649/23" in the select's terms ("270", "96/23"). */
const regulationOf = (raw: string) => (/270/.test(raw) ? "270" : /\/23\b/.test(raw) ? "96/23" : raw)

async function previousFile(): Promise<CourseFile | null> {
  const files = (await readdir(dataDir).catch(() => []))
    .filter((name) => /^\d{4}-\d{2}\.json$/.test(name) && Number(name.slice(0, 4)) < year)
    .sort()
  const last = files.at(-1)
  return last ? courseFileSchema.parse(JSON.parse(await readFile(join(dataDir, last), "utf8"))) : null
}

const rankingsCodes = await rankingsData(values["rankings-data"] as string)
const previous = await previousFile()

/** The year's courses, and the ones it no longer offers, from the manifesti. */
async function crawl(fetcher: PageFetcher) {
  const listed = new Map<number, ListedCourse>()
  for (const schoolId of Object.keys(MANIFESTI_SCHOOLS)) {
    const html = await schoolPage(fetcher, schoolId)
    if (parseAcademicYear(html) !== year) throw new Error(`The manifesti don't offer ${year} for school ${schoolId}`)
    const courses = parseCourseList(html)
    for (const course of courses) listed.set(course.code, course)
    console.log(`School ${MANIFESTI_SCHOOLS[schoolId as keyof typeof MANIFESTI_SCHOOLS]}: ${courses.length} courses`)
  }

  const entries: CourseEntry[] = []
  const problems: string[] = []

  let done = 0
  for (const course of listed.values()) {
    if (++done % 20 === 0) console.log(`Read ${done} of ${listed.size} course pages`)
    const html = await coursePage(fetcher, course.code, year).catch((error: Error) => {
      if (error instanceof FatalFetchError) throw error
      problems.push(`${course.code} ${course.name}: ${error.message}`)
      return null
    })
    if (html === null) continue
    const details = parseCourseDetails(html)
    if (details?.code !== course.code) {
      problems.push(`${course.code} ${course.name}: listed, but its page shows no details for ${year}`)
      continue
    }
    entries.push({
      code: course.code,
      name: course.name,
      level: course.level,
      school: details.school,
      regulation: course.regulation,
      campuses: details.campuses,
      languages: details.languages,
      activeYears: details.activeYears,
      degreeClass: details.degreeClass,
      active: true,
    })
  }

  /** Courses the year no longer offers: from rankings-data, or kept from the previous file. They stay, inactive. */
  const inactive = new Set(
    [...rankingsCodes, ...(previous?.courses.map((c) => c.code) ?? [])].filter((c) => !listed.has(c))
  )
  console.log(`Looking up ${inactive.size} courses no longer offered`)
  for (const code of [...inactive].sort((a, b) => a - b)) {
    const kept = previous?.courses.find((c) => c.code === code)
    if (kept) {
      entries.push({ ...kept, active: false })
      continue
    }
    // The latest year that offered it. Only a page that answered and shows another course moves on to an older year:
    // a failed request stops the lookup, so an older year's details never stand in for a newer one's.
    let found = false
    let failed = false
    for (let y = year - 1; y >= 2021 && !found; y--) {
      let html: string
      try {
        html = await coursePage(fetcher, code, y)
      } catch (error) {
        if (error instanceof FatalFetchError) throw error
        problems.push(`${code}: couldn't read its ${y} page (${(error as Error).message})`)
        failed = true
        break
      }
      const details = parseCourseDetails(html)
      if (details?.code !== code) continue
      const raw = html.match(/Ordinamento\s*([^<]+)</)?.[1] ?? ""
      entries.push({
        code,
        name: details.name,
        level: details.level,
        school: details.school,
        regulation: regulationOf(raw.trim()),
        campuses: details.campuses,
        languages: details.languages,
        activeYears: details.activeYears,
        degreeClass: details.degreeClass,
        active: false,
      })
      found = true
    }
    if (!found && !failed) problems.push(`${code}: in rankings-data, but no academic year since 2021 has its page`)
  }
  return { listed, entries, problems }
}

console.log(values.plain ? "Fetching with a plain fetch" : "Starting the headless browser")
const fetcher = await openFetcher({
  plain: values.plain,
  cacheDir: values.cache ? join(import.meta.dir, ".cache") : undefined,
  log: console.log,
})
const crawled = await crawl(fetcher)
  .catch((error: Error) => {
    if (!(error instanceof FatalFetchError)) throw error
    // Not a markup change: the site didn't serve its pages at all (the WAF), or the browser is gone. See "When it
    // fails" in README.md.
    console.error(`\n${error.message}\n\nDidn't write ${join(dataDir, fileName(year))}.`)
    process.exitCode = 1
    return null
  })
  .finally(() => fetcher.close())
if (!crawled) process.exit()
const { listed, entries, problems } = crawled

// An incomplete list would mark the courses it missed inactive: keep the reviewed file as it is.
if (problems.length) {
  console.log("\nProblems:")
  for (const problem of problems) console.log(`  ${problem}`)
  console.log(`\nDidn't write ${join(dataDir, fileName(year))}: run again, or fix the problems first.`)
  process.exit(1)
}

const file: CourseFile = courseFileSchema.parse({ academicYear: year, courses: sortCourses(entries) })
const path = join(dataDir, fileName(year))
// Lists of strings and numbers on one line, as the repo's formatter (Biome) writes them.
const json = JSON.stringify(file, null, 2).replace(
  /\[\n\s*([^[\]{}]*?)\n\s*\]/g,
  (_, items: string) => `[${items.replace(/,\n\s*/g, ", ")}]`
)
await writeFile(path, `${json}\n`)

const active = file.courses.filter((c) => c.active)
console.log(
  `\nWrote ${path}: ${active.length} offered in ${year}/${year + 1}, ${file.courses.length - active.length} inactive`
)
console.log(
  `rankings-data: ${rankingsCodes.length} codes, ${rankingsCodes.filter((c) => !listed.has(c)).length} no longer offered`
)
if (previous) {
  const { added, removed, changed } = diffCourseFiles(previous, file)
  console.log(`\nSince ${previous.academicYear}/${previous.academicYear + 1}:`)
  for (const c of added) console.log(`  + ${c.code} ${c.name}`)
  for (const c of removed) console.log(`  - ${c.code} ${c.name}`)
  for (const c of changed) console.log(`  ~ ${c.code} ${c.name}: ${c.fields.join(", ")}`)
}
