import assert from "node:assert/strict"
import { SQL } from "bun"
import type { Context } from "@/trpc"
import { migratedDb } from "./fixtures/migrated-db"

// A disposable database on the integration server, with the fixed test credentials used in CI.
const config = { hostname: "127.0.0.1", port: Number(process.env.SEED_TEST_DB_PORT), username: "seed_test" }
const password = "seed_test"
const database = `group_label_suggestions_test_${process.pid}`
const admin = new SQL({ ...config, password, database: "postgres" })
await admin.unsafe(`CREATE DATABASE ${database}`)
const connection = new SQL({ ...config, password, database })
const checked: string[] = []
let closeBackend: (() => Promise<void>) | undefined
try {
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
  const { DB, SCHEMA } = await migratedDb() // Applies every migration first.
  closeBackend = () => DB.$client.close()

  const { createTRPCRouter } = await import("@/trpc")
  const { runMatchers } = await import("@/groups/suggestion-run")
  const router = createTRPCRouter({ groups: (await import("@/routers/groups")).groupsRouter })
  const caller = (...permissions: string[]) =>
    router.createCaller({
      auth: {
        kind: "token",
        actor: { kind: "user", sub: "usr_editor", client: "admin-dashboard", telegramId: null },
        scopes: new Set(["backend:admin"]),
      },
      access: {
        has: (_, permission) => permissions.includes(permission),
        current: () => null,
        subjectBySub: () => undefined,
        subjectByTelegramId: () => undefined,
        status: () => ({ lastSyncAt: 1, fresh: true, generation: 1, subjects: 1 }),
      },
    } satisfies Context).groups
  const editor = caller("admin:access", "groups:labels:write", "tg:groups:manage")
  const viewer = caller("admin:access")

  // A made-up catalogue instead of the one the migrations load.
  for (const table of ["track_groups", "group_exams", "track_exams", "exam_groups", "tracks", "exams", "courses"])
    await connection.unsafe(`DELETE FROM polimi_${table}`)
  await connection`INSERT INTO polimi_courses
      (code, name, level, school, regulation, campuses, languages, active_years, active, academic_year)
    VALUES
      (1, 'Ingegneria Aerospaziale', 'bachelor', '3i', '96/23', ARRAY['Milano Bovisa'], ARRAY['Italiano'], ARRAY[1,2,3], true, 2026),
      (2, 'Ingegneria Aerospaziale', 'bachelor', '3i', '270', ARRAY['Milano Bovisa'], ARRAY['Italiano'], ARRAY[3], true, 2026),
      (3, 'Ingegneria Informatica', 'bachelor', '3i', '96/23', ARRAY['Milano Leonardo', 'Cremona'], ARRAY['Italiano'], ARRAY[1,2,3], true, 2026),
      (4, 'Food Engineering', 'master', '3i', '96/23', ARRAY['Milano Leonardo'], ARRAY['Inglese'], ARRAY[1,2], true, 2026),
      (5, 'Ingegneria Civile per La Mitigazione del Rischio', 'bachelor', 'icat', '270', ARRAY['Lecco'], ARRAY['Italiano'], ARRAY[3], false, 2026)`
  await connection`INSERT INTO polimi_exams (academic_year, exam_code, name_it, name_en)
    VALUES (2026, '100001', 'FISICA TECNICA', 'THERMODYNAMICS')`

  const label = async (name: string, color = "#ffffff") =>
    (
      await connection`INSERT INTO common_group_labels (label, color, created_by_sub)
        VALUES (${name}, ${color}, 'test') RETURNING id`
    )[0].id as number
  const AERO = "didattica.3i.triennale.ingegneria-aerospaziale"
  const INFO = "didattica.3i.triennale.ingegneria-informatica-leonardo"
  const aero = await label(AERO, "#123456")
  const aeroOld = await label(`${AERO}.23-24`)
  const info = await label(INFO)
  await label("didattica.3i.triennale.mitigazione-rischio")
  await label("didattica.3i.magistrale.cyber-governance")
  await label("didattica")
  await label("bovisa")
  await label("ita")
  const extra = await label("extra")

  const tg = (id: number, title: string, link: string | null = `https://t.me/test${id}`) =>
    connection`INSERT INTO tg_groups (telegram_id, title, link) VALUES (${id}, ${title}, ${link})`
  const tag = (groupId: number, labelId: number) =>
    connection`INSERT INTO tg_group_label_relations (group_id, label_id) VALUES (${groupId}, ${labelId})`
  await tg(1, "Polimi Aerospaziale")
  await tg(2, "Ingegneria Aerospaziale 26/27")
  await tg(3, "Ingegneria Aerospaziale 21/22")
  await tg(4, "Vecchie glorie")
  await tag(4, aeroOld)
  await tg(5, "Fisica Tecnica [Bovisa]")
  await tg(6, "Overwatch [use the other group]")
  await tag(6, extra)
  await tg(7, "Cineforum")
  await tg(8, "Cineforum", null)
  await tg(9, "Polimi Matricole 2026/27")
  await connection`INSERT INTO wa_groups (group_id, title, link) OVERRIDING SYSTEM VALUE
    VALUES (7, 'Cineforum', 'https://chat.whatsapp.com/test7')`

  type Row = Record<string, unknown>
  const queue = async (status = "pending"): Promise<Row[]> => [
    ...(await connection`SELECT id, kind, group_id::int AS "groupId", value, confidence, course_code AS "courseCode"
      FROM common_group_suggestions WHERE status = ${status} AND kind <> 'exam' AND kind <> 'label_course'
      ORDER BY group_id, kind, value`),
  ]
  const brief = (rows: Row[]) => rows.map((row) => [row.groupId, row.kind, row.value, row.confidence])
  const idOf = async (groupId: number, value: string) => {
    const row = (await queue()).find((item) => item.groupId === groupId && item.value === value)
    assert.ok(row, `${groupId} ${value}`)
    return row.id as number
  }
  const labelsOf = async (groupId: number) =>
    [
      ...(await connection`SELECT l.label FROM tg_group_label_relations r
        JOIN common_group_labels l ON l.id = r.label_id WHERE r.group_id = ${groupId} ORDER BY l.label`),
    ].map((row) => row.label as string)
  let seen = 0
  const events = async (): Promise<Row[]> => {
    const rows = await connection`SELECT id::int, action, target_type AS type, target_id AS "targetId",
        target_label AS label, outcome, after #>> '{}' AS after FROM common_audit_events WHERE id > ${seen} ORDER BY id`
    seen = rows.at(-1)?.id ?? seen
    return rows.map(({ id: _, after, ...row }: Row) => ({
      ...row,
      after: typeof after === "string" ? JSON.parse(after) : null,
    }))
  }
  const NOW = new Date("2026-12-27T00:00:00Z")
  const run = (options: Parameters<typeof runMatchers>[0] = {}) => runMatchers({ now: NOW, ...options })

  // The crosswalk of the first course is confirmed, the other one's is not.
  await connection`INSERT INTO common_group_label_courses (label_id, course_code, source, created_by_sub)
    VALUES (${aero}, 1, 'manual', 'test')`
  const first = await run()
  assert.deepEqual([first.status, first.acceptedLabels, first.withdrawn], ["done", [], 0])
  assert.deepEqual(brief(await queue()), [
    [1, "label", "bovisa", "high"],
    [1, "label", AERO, "exact"],
    [1, "label", "ita", "high"],
    [2, "label", "bovisa", "high"],
    [2, "label", `${AERO}.26-27`, "exact"],
    [2, "label", "ita", "high"],
    [3, "label", "bovisa", "high"],
    [3, "label", `${AERO}.21-22`, "exact"],
    [3, "label", "ita", "high"],
    [3, "no_reco", "no-reco", "high"],
    [4, "no_reco", "no-reco", "high"],
    [5, "label", "bovisa", "high"],
    [6, "hide", "hide", "high"],
    [7, "no_reco", "no-reco:duplicate", "medium"],
    [8, "hide", "hide", "medium"],
    [9, "label", "didattica", "medium"],
  ])
  assert.deepEqual([first.pending.label, first.pending.hide, first.pending.noReco], [11, 2, 3])
  for (const id of [1, 2, 3]) assert.deepEqual(await labelsOf(id), [])
  checked.push("with the switch off every label, hide and no-reco waits for a person")

  const again = await run()
  assert.deepEqual([again.pending.label, again.pending.hide, again.pending.noReco, again.withdrawn], [0, 0, 0, 0])
  checked.push("a second run changes nothing")

  assert.deepEqual(
    (await editor.suggestions.list({ courseCode: 1, kinds: ["label"], label: AERO })).items.map((item) => [
      item.group?.groupId,
      item.label,
      item.course?.name,
    ]),
    [[1, AERO, "Ingegneria Aerospaziale"]]
  )
  checked.push("the list finds a course's label suggestions, with the course")

  // Accepting the first group of a cohort creates its label, in its course's colour, and records both changes.
  await events()
  assert.deepEqual(await editor.suggestions.accept({ id: await idOf(2, `${AERO}.26-27`) }), { status: "done" })
  assert.deepEqual(await labelsOf(2), [`${AERO}.26-27`])
  const [created] = await connection`SELECT color, created_by_sub AS by FROM common_group_labels
    WHERE label = ${`${AERO}.26-27`}`
  assert.deepEqual({ ...created }, { color: "#123456", by: "usr_editor" })
  const accepted = await events()
  assert.deepEqual(
    accepted.map((event) => [event.action, event.type, event.outcome]),
    [
      ["groups.labels.tagGroup", "tg.group", "success"],
      ["groups.labels.create", "groups.label", "success"],
    ]
  )
  assert.deepEqual(accepted[0].after, { label: `${AERO}.26-27` })
  assert.equal(accepted[1].label, `${AERO}.26-27`)
  checked.push("accepting a new cohort's label creates it, recorded as its own change")

  // `no-reco` is reserved, so it is created too; a course's label is not, because only people make those.
  const many = await editor.suggestions.acceptMany({ ids: [await idOf(3, "no-reco"), await idOf(4, "no-reco")] })
  assert.deepEqual(
    many.map((row) => row.status),
    ["done", "done"]
  )
  assert.deepEqual(await labelsOf(4), [`${AERO}.23-24`, "no-reco"])
  assert.deepEqual(
    (await events()).map((event) => event.action),
    ["groups.suggestions.acceptMany", "groups.labels.create", "groups.labels.tagGroup", "groups.labels.tagGroup"]
  )
  const [orphan] = await connection`INSERT INTO common_group_suggestions
    (kind, platform, group_id, value, confidence, source, reason)
    VALUES ('label', 'tg', 1, 'didattica.3i.triennale.nuovo.26-27', 'low', 'llm', 'test') RETURNING id`
  await assert.rejects(editor.suggestions.accept({ id: orphan.id }), (error: { cause?: { reason?: string } }) => {
    assert.equal(error.cause?.reason, "label_not_found")
    return true
  })
  checked.push("only cohorts of a known course, and no-reco, are created")

  // What a person refused never comes back; what no longer holds leaves the queue.
  await editor.suggestions.reject({ id: await idOf(6, "hide") })
  await editor.suggestions.reject({ id: await idOf(1, "ita") })
  await connection`UPDATE tg_groups SET title = 'Cineforum e serie' WHERE telegram_id = 8`
  await connection`UPDATE tg_groups SET title = 'Fisica Tecnica' WHERE telegram_id = 5`
  const later = await run()
  // Both copies' and group 5's campus.
  assert.equal(later.withdrawn, 3)
  assert.ok(!(await queue()).some((row) => [5, 6, 7, 8].includes(row.groupId as number)))
  assert.deepEqual(brief(await queue("rejected")), [
    [1, "label", "ita", "high"],
    [6, "hide", "hide", "high"],
  ])
  checked.push("a refused suggestion never comes back, and one whose reason is gone is withdrawn")

  // Keeping a copy says nothing about its cohort: that is another suggestion, for later.
  await tg(20, "Ingegneria Aerospaziale 24/25")
  await tg(21, "Ingegneria Aerospaziale 24/25")
  await run()
  await editor.suggestions.reject({ id: await idOf(20, "no-reco:duplicate") })
  await editor.suggestions.accept({ id: await idOf(21, "no-reco:duplicate") })
  assert.deepEqual(await labelsOf(21), ["no-reco"])
  assert.ok(!(await queue()).some((row) => row.groupId === 20 && row.kind === "no_reco"))
  await run({ now: new Date("2027-08-02T00:00:00Z") })
  await idOf(20, "no-reco")
  checked.push("the group kept from two copies is still proposed when its cohort ends")

  // A group that a person refused to hide is not junk, whatever its title says.
  await tg(22, "[Gruppo chiuso] Bovisa")
  await run()
  assert.deepEqual(brief((await queue()).filter((row) => row.groupId === 22)), [[22, "hide", "hide", "high"]])
  await editor.suggestions.reject({ id: await idOf(22, "hide") })
  await run()
  assert.deepEqual(brief((await queue()).filter((row) => row.groupId === 22)), [[22, "label", "bovisa", "high"]])
  await connection`DELETE FROM tg_groups WHERE telegram_id = 22`
  checked.push("a group that a person refused to hide gets the other suggestions")

  // A finished cohort sets aside its course's group, not the group of an exam that also names a year.
  await tg(23, "Ingegneria Aerospaziale 20/21")
  await tg(24, "Ingegneria Aerospaziale LT 20/21")
  await connection`INSERT INTO tg_group_exam_links (group_id, exam_code, source, created_by_sub)
    VALUES (24, '100001', 'manual', 'usr_a')`
  await run()
  await idOf(23, "no-reco")
  assert.ok(!(await queue()).some((row) => row.groupId === 24 && row.kind === "no_reco"))
  await connection`DELETE FROM tg_groups WHERE telegram_id IN (23, 24)`
  checked.push("an exam's group is not set aside with a cohort")

  // Confirming a label's courses makes the suggestions that wait surer, and they go on waiting. A course the matcher
  // no longer finds for a label leaves the queue.
  await tg(25, "Ingegneria Informatica Leonardo")
  await run()
  const waiting = await idOf(25, INFO)
  assert.equal((await queue()).find((row) => row.id === waiting)?.confidence, "high")
  await connection`INSERT INTO common_group_label_courses (label_id, course_code, source, created_by_sub)
    VALUES (${info}, 3, 'manual', 'test')`
  await connection`INSERT INTO common_group_suggestions (kind, label_id, value, confidence, source, reason)
    VALUES ('label_course', ${info}, '4', 'exact', 'matcher', 'test'), ('label_course', ${info}, '4', 'low', 'llm', 'test')`
  const surer = await run({ autoLabel: true })
  assert.equal(surer.pending.label, 0)
  assert.equal(await idOf(25, INFO), waiting)
  assert.equal((await queue()).find((row) => row.id === waiting)?.confidence, "exact")
  assert.deepEqual(await labelsOf(25), [])
  assert.deepEqual(
    [
      ...(await connection`SELECT source FROM common_group_suggestions
        WHERE kind = 'label_course' AND label_id = ${info} AND value = '4'`),
    ].map((row) => row.source),
    ["llm"]
  )
  await connection`DELETE FROM common_group_label_courses WHERE label_id = ${info}`
  await connection`DELETE FROM tg_groups WHERE telegram_id = 25`
  checked.push("a waiting suggestion follows the crosswalk, and a wrong course for a label is withdrawn")

  // The switch, through the router: exact labels only, and only those that exist and are current.
  await DB.insert(SCHEMA.COMMON.switches).values({
    name: "groups-label-auto-accept",
    on: true,
    reason: "Test",
    changedBy: "usr_editor",
    changedAt: new Date(),
  })
  await tg(30, "Ingegneria Aerospaziale Polimi")
  await tg(31, "Aerospaziale Polimi 26/27")
  await tg(32, "Ingegneria Aerospaziale 25/26")
  await tg(33, "Polimi Aerospaziale 23/24")
  await tg(34, "Polimi Informatica Leonardo")
  // Once an exam's group, by a suggestion that a person accepted; and one that the matcher linked by itself.
  await tg(35, "Aerospaziale Polimi LT")
  await tg(36, "Aerospaziale Polimi Triennale")
  await connection`INSERT INTO tg_group_exam_links (group_id, exam_code, source, created_by_sub)
    VALUES (35, '100001', 'matcher', 'usr_a'), (36, '100001', 'matcher', null)`
  await events()
  const automatic = await editor.suggestions.run()
  assert.equal(automatic.acceptedLabels, 3)
  assert.deepEqual(await labelsOf(35), [])
  assert.ok(!(await queue()).some((row) => row.groupId === 35 && row.value === AERO))
  assert.deepEqual(await labelsOf(30), [AERO])
  assert.deepEqual(await labelsOf(31), [`${AERO}.26-27`])
  // A cohort without a label, one that is over, a label whose course nobody confirmed: all wait.
  await idOf(32, `${AERO}.25-26`)
  await idOf(33, `${AERO}.23-24`)
  await idOf(34, INFO)
  // Group 1 was proposed before the switch was on: that one waits for its answer.
  await idOf(1, AERO)
  const ran = await events()
  assert.deepEqual(ran.map((event) => [event.action, event.targetId, event.after]).slice(1), [
    ["groups.labels.tagGroup", "30", { label: AERO, source: "matcher" }],
    ["groups.labels.tagGroup", "31", { label: `${AERO}.26-27`, source: "matcher" }],
    ["groups.labels.tagGroup", "36", { label: AERO, source: "matcher" }],
  ])
  assert.match(String(ran[0].label), /^0 exams linked, 3 labels given, \d+ suggestions to review$/)
  checked.push("with the switch on, exact labels that exist are given and recorded")

  // A label a person takes away stays away.
  await editor.labels.untagGroup({ type: "tg", groupId: 30, label: AERO })
  assert.equal((await editor.suggestions.run()).acceptedLabels, 0)
  assert.deepEqual(await labelsOf(30), [])
  assert.ok((await queue("rejected")).some((row) => row.groupId === 30 && row.value === AERO))
  // Neither is one that a person gave and took away, which nothing had suggested.
  await tg(37, "Ingegneria Aerospaziale")
  await editor.labels.tagGroup({ type: "tg", groupId: 37, label: AERO })
  await editor.labels.untagGroup({ type: "tg", groupId: 37, label: AERO })
  await events()
  assert.deepEqual(await editor.labels.untagGroup({ type: "tg", groupId: 37, label: AERO }), [])
  assert.deepEqual(await events(), [])
  assert.equal((await editor.suggestions.run()).acceptedLabels, 0)
  assert.deepEqual(await labelsOf(37), [])
  checked.push("a label that a person removed is not given again")

  const gaps = await viewer.labels.missingCohorts({ academicYear: 2026 })
  assert.deepEqual([gaps.academicYear, gaps.cohort], [2026, "26-27"])
  // Aerospaziale has its group, and the course on hydraulic risk takes no first-year students. No course is known for
  // the last one, so a person has to look.
  assert.deepEqual(
    gaps.labels.map((row) => [row.label, row.courses.map((course) => course.courseCode)]),
    [
      ["didattica.3i.magistrale.cyber-governance", []],
      [INFO, [3]],
    ]
  )
  assert.deepEqual(
    gaps.unlabelled.map((course) => course.name),
    ["Food Engineering"]
  )
  // A person confirmed the first course only: the others' labels are guesses, those of a course that is over included.
  assert.deepEqual(
    gaps.unconfirmed.map((row) => [row.label, row.courses.map((course) => course.courseCode)]),
    [
      [INFO, [3]],
      ["didattica.3i.triennale.mitigazione-rischio", [5]],
    ]
  )
  await connection`UPDATE tg_groups SET hide = true WHERE telegram_id IN (2, 31)`
  const hidden = await viewer.labels.missingCohorts({ academicYear: 2026 })
  assert.deepEqual(hidden.labels.map((row) => row.label).sort(), [
    "didattica.3i.magistrale.cyber-governance",
    AERO,
    INFO,
  ])
  assert.ok((await viewer.labels.missingCohorts()).academicYear >= 2026)
  await connection`DELETE FROM common_group_labels WHERE id = ${info}`
  assert.deepEqual(
    (await viewer.labels.missingCohorts({ academicYear: 2026 })).unlabelled.map((course) => course.courseCode),
    [3, 4]
  )
  checked.push("the courses without a visible group for the cohort are listed, with those that have no label")

  console.log(JSON.stringify({ checked }))
} finally {
  await closeBackend?.()
  await connection.close()
  await admin.unsafe(`DROP DATABASE ${database} WITH (FORCE)`)
  await admin.close()
}
