import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { SQL } from "bun"
import { migratedDb } from "./fixtures/migrated-db"

// A disposable database on the integration server, with the fixed test credentials used in CI.
const config = { hostname: "127.0.0.1", port: Number(process.env.SEED_TEST_DB_PORT), username: "seed_test" }
const password = "seed_test"
const database = `polimi_exams_test_${process.pid}`
const admin = new SQL({ ...config, password, database: "postgres" })
const checked: string[] = []
let closeBackend: (() => Promise<void>) | undefined
let connection: SQL | undefined
let createdDatabase = false
try {
  await admin.unsafe(`CREATE DATABASE ${database}`)
  createdDatabase = true
  connection = new SQL({ ...config, password, database })
  const db = connection
  Object.assign(process.env, {
    NODE_ENV: "test",
    DB_HOST: config.hostname,
    DB_PORT: String(config.port),
    DB_USER: config.username,
    DB_PASS: password,
    DB_NAME: database,
    ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    LOG_LEVEL: "silent",
  })
  const { DB } = await migratedDb() // Applies every migration first, the exam catalogue's tables included.
  closeBackend = () => DB.$client.close()
  const { buildExamFile, examsMigrationSql, mergeLanguages, parseManifesto } = await import("@/polimi/exams")
  type Manifesto = ReturnType<typeof parseManifesto>

  const manifesto = (name: string) =>
    parseManifesto(readFileSync(new URL(`./fixtures/polimi/manifesto-${name}.html`, import.meta.url), "utf8"))
  const italianOnly = (m: Manifesto) => mergeLanguages(m, { ...m, lang: "EN" })
  const file2026 = buildExamFile(2026, [
    mergeLanguages(manifesto("2026-531-IT1-IT"), manifesto("2026-531-IT1-EN")),
    mergeLanguages(manifesto("2026-542-T2A-IT"), manifesto("2026-542-T2A-EN")),
    italianOnly(manifesto("2026-542-T2I-IT")),
    italianOnly(manifesto("2026-1031-MIA-IT")),
    italianOnly(manifesto("2026-1021-C1-IT")),
    italianOnly(manifesto("2026-1021-C2-IT")),
    italianOnly(manifesto("2026-1021-star-IT")),
    italianOnly(manifesto("2026-1036-star-IT")),
    italianOnly(manifesto("2026-507-OAI-IT")),
  ]).file
  const file2024 = buildExamFile(2024, [italianOnly(manifesto("2024-358-I3I-IT"))]).file

  /** Runs a data migration as drizzle's migrator does: its statements in order, in one transaction. */
  const migrate = (sql: string) =>
    db.begin(async (tx) => {
      for (const statement of sql.split("--> statement-breakpoint")) await tx.unsafe(statement)
    })
  const tables = ["exams", "tracks", "exam_groups", "track_exams", "group_exams", "track_groups"] as const
  const counts = async (year: number) =>
    Object.fromEntries(
      await Promise.all(
        tables.map(async (table) => {
          const [row] = await db.unsafe(`SELECT count(*)::int AS n FROM polimi_${table} WHERE academic_year = ${year}`)
          return [table, row.n as number]
        })
      )
    )
  const expected = (file: typeof file2026) => ({
    exams: file.exams.length,
    tracks: file.tracks.length,
    exam_groups: file.groups.length,
    track_exams: file.tracks.reduce((n, t) => n + t.years.reduce((m, y) => m + y.exams.length, 0), 0),
    group_exams: file.groups.reduce((n, g) => n + g.exams.length, 0),
    track_groups: file.tracks.reduce((n, t) => n + t.groups.length, 0),
  })

  await migrate(examsMigrationSql(file2026))
  const first = await counts(2026)
  assert.deepEqual(first, expected(file2026))
  assert.ok(first.track_exams > 40 && first.group_exams > 10, JSON.stringify(first))
  const snapshot = async () => [
    ...(await db`SELECT * FROM polimi_track_exams ORDER BY academic_year, course_code, track_code, study_year, position`),
  ]
  const before = await snapshot()
  await migrate(examsMigrationSql(file2026))
  assert.deepEqual(await counts(2026), first)
  assert.deepEqual(await snapshot(), before)
  checked.push("a year's migration loads every row, and running it again changes nothing")

  await migrate(examsMigrationSql(file2024))
  assert.deepEqual(await counts(2024), expected(file2024))
  assert.deepEqual(await counts(2026), first)
  // The next import of 2026 drops what the year no longer lists, and leaves 2024 alone.
  const smaller = { ...file2026, tracks: file2026.tracks.filter((t) => t.courseCode !== 1031) }
  const listed = new Set([
    ...smaller.tracks.flatMap((t) => t.years.flatMap((y) => y.exams.map((e) => e.examCode))),
    ...smaller.groups.flatMap((g) => g.exams.map((e) => e.examCode)),
  ])
  smaller.exams = smaller.exams.filter((e) => listed.has(e.examCode))
  await migrate(examsMigrationSql(smaller))
  assert.deepEqual(await counts(2026), expected(smaller))
  assert.deepEqual(await counts(2024), expected(file2024))
  checked.push("each academic year is replaced on its own")

  // What the consumers read: a course's exams by study year, a group shared by two tracks, the flags.
  const [taba] = await db`SELECT g.group_code, g.cross_programme, tg.study_years FROM polimi_track_groups tg
    JOIN polimi_exam_groups g USING (academic_year, group_id)
    WHERE tg.academic_year = 2026 AND tg.course_code = 531 AND tg.track_code = 'IT1'`
  assert.deepEqual({ ...taba }, { group_code: "TABA", cross_programme: false, study_years: [2] })
  const enhance = await db`SELECT tg.track_code, g.external_provider FROM polimi_track_groups tg
    JOIN polimi_exam_groups g USING (academic_year, group_id)
    WHERE tg.academic_year = 2026 AND g.group_code = 'TAB ENHANCE' ORDER BY tg.track_code`
  assert.deepEqual(
    enhance.map((row: { track_code: string; external_provider: boolean }) => ({ ...row })),
    [
      { track_code: "T2A", external_provider: true },
      { track_code: "T2I", external_provider: true },
    ]
  )
  const [{ n: enhanceRows }] = await db`SELECT count(*)::int AS n FROM polimi_group_exams
    WHERE academic_year = 2026 AND group_id = 5683`
  assert.equal(enhanceRows, 2)
  const [c2] = await db`SELECT same_as, (SELECT count(*)::int FROM polimi_track_exams e WHERE e.academic_year = 2026
    AND e.course_code = 1021 AND e.track_code = 'C2') AS n FROM polimi_tracks
    WHERE academic_year = 2026 AND course_code = 1021 AND track_code = 'C2'`
  assert.deepEqual({ ...c2 }, { same_as: "C1", n: 0 })
  const [names] =
    await db`SELECT name_it, name_en FROM polimi_exams WHERE academic_year = 2026 AND exam_code = '082740'`
  assert.deepEqual({ ...names }, { name_it: "ANALISI MATEMATICA 1", name_en: "MATHEMATICAL ANALYSIS 1" })
  const [annual] = await db`SELECT period, cfu, languages FROM polimi_track_exams
    WHERE academic_year = 2026 AND course_code = 1036 AND track_code = '***' AND position = 1`
  assert.deepEqual({ ...annual }, { period: "S2", cfu: 12, languages: [] })
  checked.push("the tables answer a course's exams, its groups and the shared ones")

  await assert.rejects(db`INSERT INTO polimi_exams VALUES (2026, '12345', 'x', 'x')`, /polimi_exams_exam_code_check/)
  await assert.rejects(
    db`INSERT INTO polimi_track_exams (academic_year, course_code, track_code, study_year, exam_code, cfu, position,
      optional) VALUES (2026, 531, 'IT1', 1, '999999', 5, 99, false)`,
    /polimi_track_exams_exam_fk/
  )
  await assert.rejects(
    db`INSERT INTO polimi_exam_groups VALUES (2026, 1, 'TABX', false, true)`,
    /polimi_exam_groups_external_check/
  )
  checked.push("the constraints refuse a malformed code, an unknown exam and an external course-specific group")

  console.log(JSON.stringify({ checked }))
} finally {
  await closeBackend?.()
  await connection?.close()
  if (createdDatabase) await admin.unsafe(`DROP DATABASE ${database} WITH (FORCE)`)
  await admin.close()
}
