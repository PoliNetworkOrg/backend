import { join, relative } from "node:path"
import { buildExamFile, diffExamFiles } from "../../src/polimi/exams"
import {
  academicYearName,
  CrawlProgress,
  courseFileFor,
  crawlExams,
  EXAMS_USAGE,
  examFileToCompare,
  formatDuration,
  outputFor,
  parseExamsArgs,
  readCourseList,
  type Selection,
  selectCourses,
  selectionLabel,
  UsageError,
  writeExamFile,
} from "./exam-crawl"
import { FatalFetchError, openFetcher, type PageFetcher } from "./fetcher"

/**
 * Builds one academic year's exam catalogue from Politecnico's manifesti (see README.md, "Exam catalogue"):
 *
 *   bun scripts/polimi-courses/exams.ts --year 2026 --cache scripts/polimi-courses/.cache
 *   bun scripts/polimi-courses/exams.ts --year 2024 --cache scripts/polimi-courses/.cache
 *
 * A long crawl can be split into runs: `--school` or `--courses` read some of the courses into the cache, and a last
 * run with `--offline` reads every page from there and writes the year's file.
 */

function usage(message: string): never {
  console.error(`${message}\n\n${EXAMS_USAGE}`)
  process.exit(2)
}

const parsed = (() => {
  try {
    return parseExamsArgs(process.argv.slice(2))
  } catch (error) {
    if (error instanceof UsageError) usage(error.message)
    throw error
  }
})()
if ("help" in parsed) {
  console.log(EXAMS_USAGE)
  process.exit()
}
const { year, filters, cache, offline, out } = parsed
const yearName = `${year}/${year + 1}`
const dataDir = join(import.meta.dir, "data")
const courseFile = await courseFileFor(dataDir, year).catch((error: Error) => usage(error.message))
// Only the year's own course file says which courses the year offers; an older year's course list says it otherwise.
const ownYear = courseFile.academicYear === year
const choose = (offered?: Parameters<typeof selectCourses>[3]) => {
  try {
    return selectCourses(courseFile, year, filters, offered)
  } catch (error) {
    throw new UsageError((error as Error).message)
  }
}
/** Checked before the browser starts when the year has its own course file, and after reading its list otherwise. */
function check(selection: Selection) {
  if (!selection.courses.length) throw new UsageError("No course matches the options")
  if (selection.partial && !cache && !out)
    throw new UsageError(
      `This run reads part of the year (${selectionLabel(filters)}), and writes nothing but --out: give --cache, so ` +
        "a last --offline run can put the parts together, or --out"
    )
  return { selection, output: outputFor({ dataDir, year, partial: selection.partial, out }) }
}
const early = ownYear
  ? (() => {
      try {
        return check(choose())
      } catch (error) {
        if (error instanceof UsageError) usage(error.message)
        throw error
      }
    })()
  : null

const progress = new CrawlProgress(console.log)
console.log(offline ? "Reading the pages from the cache only" : "Starting the headless browser")
const fetcher = await openFetcher({
  cacheDir: cache,
  cacheOnly: offline,
  log: console.log,
  onRequest: progress.requested,
})
const started = Date.now()

/** The year's course list couldn't be read: nothing to choose the courses from. */
class CourseListError extends Error {}

async function run(fetcher: PageFetcher) {
  let chosen = early
  if (!chosen) {
    console.log(`No course file for ${yearName}: reading its course list`)
    const offered = await readCourseList(fetcher, year).catch((error: Error) => {
      if (error instanceof FatalFetchError) throw error
      throw new CourseListError(`Couldn't read the ${yearName} course list: ${error.message}`)
    })
    chosen = check(choose(offered))
  }
  const { selection, output } = chosen
  console.log(
    `${selection.courses.length} courses for ${yearName}` +
      (ownYear ? `, from the ${academicYearName(courseFile.academicYear)} course file` : ", from its course list") +
      (selection.partial ? ` (part of the year: ${selectionLabel(filters)})` : "") +
      (cache ? `; pages kept in ${cache}` : "")
  )
  const crawled = await crawlExams({ year, courses: selection.courses, fetcher, progress, log: console.log })
  return { selection, output, crawled }
}

const result = await run(fetcher)
  .catch((error: Error) => {
    if (error instanceof UsageError) return error
    if (!(error instanceof FatalFetchError) && !(error instanceof CourseListError)) throw error
    // The site didn't serve its pages at all (the WAF), or the browser is gone: see "When it fails" in README.md.
    console.error(
      `\n${error.message}\n\nWrote nothing.${cache ? " With --cache, a re-run starts where this one stopped." : ""}`
    )
    process.exitCode = 1
    return null
  })
  .finally(() => fetcher.close())
if (result instanceof UsageError) usage(result.message)
if (!result) process.exit()
const { selection, output, crawled } = result

const elapsed = Date.now() - started
const requests = progress.requestCount
console.log(
  `\nAsked the site for ${requests} pages in ${formatDuration(elapsed)}` +
    (requests ? ` (${(elapsed / requests / 1000).toFixed(1)} s a page)` : "")
)
for (const course of crawled.skipped) console.log(`  skipped ${course}`)
if (selection.notInCourseFile.length) {
  // Read all the same: the exams are the year's. The courses step finds inactive courses in rankings-data and in the
  // previous course file, and these are in neither.
  console.log(`\nIn the ${yearName} course list, not in the course file (their exams are read all the same):`)
  for (const course of selection.notInCourseFile)
    console.log(`  ${course.code} ${course.name} (${course.school}, ${course.regulation}, ${course.level})`)
}

// A file missing some tracks would replace the year's rows with fewer: keep the reviewed file as it is.
if (crawled.problems.length) {
  console.log("\nProblems:")
  for (const problem of crawled.problems) console.log(`  ${problem}`)
  if (crawled.rejected.length)
    console.log(
      `\nMoved ${crawled.rejected.length} wrong pages out of the cache, into ${join(cache ?? "", "rejected")}: the ` +
        "next run asks the site for them again. If a parser was wrong rather than the pages, move them back once it's fixed."
    )
  console.log(
    offline
      ? "\nWrote nothing: read the pages the cache misses with a run without --offline, or fix the problems first."
      : `\nWrote nothing: run again${cache ? " (the pages read are in the cache)" : ""}, or fix the problems first.`
  )
  process.exit(1)
}

const built = buildExamFile(year, crawled.pages)
const { warnings } = built
// A part says so in the file itself, and the data migration refuses it: it would delete the rest of the year's rows.
const file = selection.partial ? { ...built.file, partial: selectionLabel(filters) } : built.file
if (warnings.length) {
  console.log("\nTo review:")
  for (const warning of warnings) console.log(`  ${warning}`)
}
const copies = file.tracks.filter((track) => track.sameAs !== null).length
const crossProgramme = file.groups.filter((group) => group.crossProgramme).length
console.log(
  `\n${yearName}: ${file.exams.length} exams, ${file.tracks.length} tracks (${copies} the same as another), ` +
    `${file.groups.length} groups (${crossProgramme} cross-programme)`
)
if (!output) {
  console.log(
    `Wrote nothing: this run read part of the year into ${cache}. Once every part is read, run without ` +
      "--regulation, --school and --courses, with --offline, to write the year's file."
  )
  process.exit()
}
// Read before writing: a re-run compares with the year's file it replaces.
const previous = selection.partial ? null : await examFileToCompare(dataDir, file, courseFile)
await writeExamFile(output, file)
const shown = relative(process.cwd(), output)
console.log(`Wrote ${shown.startsWith("..") ? output : shown}${selection.partial ? ", marked partial" : ""}`)
// Part of a year would show every other course's exams as removed.
if (selection.partial) process.exit()

if (previous) {
  const { added, removed, renamed } = diffExamFiles(previous, file)
  const since =
    previous.academicYear === year
      ? "the year's file this run replaced"
      : `${previous.academicYear}/${previous.academicYear + 1}`
  console.log(`\nSince ${since}: ${added.length} added, ${removed.length} removed, ${renamed.length} renamed`)
  for (const exam of added) console.log(`  + ${exam.examCode} ${exam.nameIt} / ${exam.nameEn}`)
  for (const exam of removed) console.log(`  - ${exam.examCode} ${exam.nameIt} / ${exam.nameEn}`)
  for (const { before, after } of renamed)
    console.log(`  ~ ${after.examCode} ${before.nameIt} / ${before.nameEn} -> ${after.nameIt} / ${after.nameEn}`)
} else console.log("\nNo exam file of this year or an earlier one, with the same regulations, to compare with.")
