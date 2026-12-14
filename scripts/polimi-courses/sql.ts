import { readFile, writeFile } from "node:fs/promises"
import { parseArgs } from "node:util"
import { examFileSchema, examsMigrationSql } from "../../src/polimi/exams"
import { courseFileSchema, coursesMigrationSql } from "../../src/polimi/manifesti"

/**
 * Writes the data migration for a reviewed course file, or a year's exam file, into an empty custom migration (see
 * README.md):
 *
 *   bun scripts/polimi-courses/sql.ts scripts/polimi-courses/data/2026-27.json drizzle/00xx_polimi_courses_2026_27.sql
 *   bun scripts/polimi-courses/sql.ts scripts/polimi-courses/data/exams/2026-27.json drizzle/00xx_polimi_exams_2026_27.sql
 */

const { positionals } = parseArgs({ allowPositionals: true })
const [input, output] = positionals
if (!input || !output || positionals.length !== 2) {
  console.error("Usage: bun scripts/polimi-courses/sql.ts <course or exam file> <empty custom migration>")
  process.exit(2)
}
const existing = await readFile(output, "utf8")
if (existing.replace(/--.*$/gm, "").trim()) {
  console.error(`${output} isn't empty: create a new one with drizzle-kit generate --custom`)
  process.exit(1)
}
const json: unknown = JSON.parse(await readFile(input, "utf8"))
// An exam file lists tracks; a course file, courses.
if (typeof json === "object" && json !== null && "tracks" in json) {
  const file = examFileSchema.parse(json)
  // A part of a year (exams.ts --school, --courses, --regulation): its migration would delete the year's other rows.
  if (file.partial) {
    console.error(
      `${input} holds only part of ${file.academicYear}/${file.academicYear + 1} (${file.partial}): load the whole ` +
        "year's file, which an exams.ts run without --regulation, --school and --courses writes"
    )
    process.exit(1)
  }
  await writeFile(output, examsMigrationSql(file))
  console.log(
    `Wrote ${file.exams.length} exams, ${file.tracks.length} tracks and ${file.groups.length} groups for ` +
      `${file.academicYear}/${file.academicYear + 1} to ${output}`
  )
} else {
  const file = courseFileSchema.parse(json)
  await writeFile(output, coursesMigrationSql(file))
  console.log(`Wrote ${file.courses.length} courses for ${file.academicYear}/${file.academicYear + 1} to ${output}`)
}
