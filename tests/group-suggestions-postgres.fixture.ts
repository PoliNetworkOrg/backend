import assert from "node:assert/strict"
import { SQL } from "bun"
import { sql } from "drizzle-orm"
import type { Context } from "@/trpc"
import { migratedDb } from "./fixtures/migrated-db"

// A disposable database on the integration server, with the fixed test credentials used in CI.
const config = { hostname: "127.0.0.1", port: Number(process.env.SEED_TEST_DB_PORT), username: "seed_test" }
const password = "seed_test"
const database = `group_suggestions_test_${process.pid}`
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
  const { DB } = await migratedDb() // Applies every migration first.
  closeBackend = () => DB.$client.close()

  const { createTRPCRouter } = await import("@/trpc")
  const { runMatchers } = await import("@/groups/suggestion-run")
  const { examProgrammes } = await import("@/groups/exam-programmes")
  // Under `groups`, so the audit log has the paths the app router gives.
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
  const editor = caller("admin:access", "groups:labels:write")
  const viewer = caller("admin:access")
  const hider = caller("admin:access", "tg:groups:manage")

  const TG = { platform: "tg", groupId: 7 } as const
  const WA = { platform: "wa", groupId: 7 } as const

  // A made-up catalogue instead of the one the migrations load.
  await connection`DELETE FROM polimi_track_groups`
  for (const table of ["group_exams", "track_exams", "exam_groups", "tracks", "exams", "courses"])
    await connection.unsafe(`DELETE FROM polimi_${table}`)
  await connection`INSERT INTO polimi_courses (code, name, level, school, regulation, campuses, active, academic_year)
    VALUES (1, 'Ingegneria Informatica', 'bachelor', '3i', '96/23', ARRAY['Milano Leonardo', 'Cremona'], true, 2026),
           (2, 'Ingegneria Gestionale - BV', 'bachelor', '3i', '96/23', ARRAY['Milano Bovisa'], true, 2026),
           (3, 'Product Service System Design', 'master', 'design', '96/23', ARRAY['Milano Bovisa'], true, 2026)`
  const exams: [string, string, string][] = [
    ["100001", "ANALISI MATEMATICA 1", "MATHEMATICAL ANALYSIS 1"],
    ["100002", "ANALISI MATEMATICA I", "MATHEMATICAL ANALYSIS I"],
    ["100003", "FONDAMENTI DI INFORMATICA", "FUNDAMENTALS OF COMPUTER SCIENCE"],
    ["100004", "ALGORITMI E PRINCIPI DELL'INFORMATICA", "ALGORITHMS AND PRINCIPLES OF COMPUTER SCIENCE"],
    ["100005", "FISICA TECNICA", "THERMODYNAMICS"],
    ["100006", "SCRITTURA CREATIVA", "CREATIVE WRITING"],
  ]
  for (const [examCode, it, en] of exams)
    await connection`INSERT INTO polimi_exams (academic_year, exam_code, name_it, name_en)
      VALUES (2026, ${examCode}, ${it}, ${en})`
  // An exam only the older catalogue has, and one it calls differently.
  await connection`INSERT INTO polimi_exams (academic_year, exam_code, name_it, name_en)
    VALUES (2024, '100009', 'CHIMICA ORGANICA', 'ORGANIC CHEMISTRY'),
           (2024, '100005', 'FISICA TECNICA VECCHIA', 'OLD THERMODYNAMICS')`
  await connection`INSERT INTO polimi_tracks (academic_year, course_code, track_code, name, same_as)
    VALUES (2024, 1, 'I1A', 'Vecchio', null), (2026, 1, 'I1A', 'Informatica', null), (2026, 1, 'I1B', 'Copia', 'I1A'),
           (2026, 2, 'G1A', 'Gestionale', null)`
  await connection`INSERT INTO polimi_track_exams
    (academic_year, course_code, track_code, study_year, exam_code, cfu, period, position, optional)
    VALUES (2026, 1, 'I1A', 1, '100001', 10, 'S1', 1, false), (2026, 1, 'I1A', 1, '100003', 10, null, 2, false),
           (2026, 1, 'I1A', 2, '100004', 10, 'S1', 1, false), (2026, 2, 'G1A', 1, '100002', 10, 'S1', 1, false)`
  await connection`INSERT INTO polimi_exam_groups (academic_year, group_id, group_code, cross_programme, external_provider)
    VALUES (2026, 50, 'TABA', false, false), (2026, 51, 'SOFT SKILLS', true, false)`
  await connection`INSERT INTO polimi_group_exams (academic_year, group_id, exam_code, cfu, position)
    VALUES (2026, 50, '100005', 5, 1), (2026, 51, '100006', 2, 1)`
  await connection`INSERT INTO polimi_track_groups (academic_year, course_code, track_code, group_id, study_years)
    VALUES (2026, 1, 'I1A', 50, ARRAY[3]), (2026, 1, 'I1A', 51, ARRAY[]::integer[])`

  // Synthetic groups. A Telegram and a WhatsApp group share the id 7.
  const tg = (id: number, title: string, hide = false) =>
    connection`INSERT INTO tg_groups (telegram_id, title, link, hide)
      VALUES (${id}, ${title}, ${`https://t.me/test${id}`}, ${hide})`
  const wa = (id: number, title: string) =>
    connection`INSERT INTO wa_groups (group_id, title, link) OVERRIDING SYSTEM VALUE
      VALUES (${id}, ${title}, ${`https://chat.whatsapp.com/test${id}`})`
  await tg(7, "Analisi 1 ~ A-CM")
  await wa(7, "Fond. di Informatica")
  await tg(8, "API")
  await tg(9, "Fisica Tecnica", true)
  await tg(10, "Fisica Tecnica")
  await tg(11, "Analisi Matematica 1")
  await tg(12, "Chimica Organica")
  await tg(13, "Cineforum")
  const label = async (name: string) =>
    (await connection`INSERT INTO common_group_labels (label, created_by_sub) VALUES (${name}, 'test') RETURNING id`)[0]
      .id as number
  const informatica = await label("didattica.3i.triennale.ingegneria-informatica-leonardo")
  const cohort = await label("didattica.3i.triennale.ingegneria-informatica-leonardo.26-27")
  const pssd = await label("didattica.design.magistrale.pssd")
  const extra = await label("extra")
  await label("no-reco")
  const affitti = await label("extra.affitti")
  const tag = (groupId: number, labelId: number) =>
    connection`INSERT INTO tg_group_label_relations (group_id, label_id) VALUES (${groupId}, ${labelId})`
  await tag(10, extra)
  await tag(11, informatica)

  type Row = Record<string, unknown>
  const suggestions = async (): Promise<Row[]> => [
    ...(await connection`SELECT id, kind, platform, group_id::int AS "groupId", label_id AS "labelId", value, confidence,
      status, decided_by AS "decidedBy", decided_at IS NOT NULL AS decided FROM common_group_suggestions ORDER BY id`),
  ]
  const idOf = async (kind: string, groupOrLabel: number, value: string, platform: string | null = "tg") => {
    const found = (await suggestions()).filter(
      (row) =>
        row.kind === kind &&
        row.value === value &&
        row.platform === platform &&
        (row.groupId ?? row.labelId) === groupOrLabel
    )
    assert.equal(found.length, 1, `${kind} ${platform} ${groupOrLabel} ${value}`)
    return found[0].id as number
  }
  const statusOf = async (id: number) => (await suggestions()).find((row) => row.id === id)?.status
  const links = async (platform: "tg" | "wa", groupId: number): Promise<Row[]> => [
    ...(await connection.unsafe(
      `SELECT exam_code AS "examCode", course_code AS "courseCode", source, created_by_sub AS "by"
       FROM ${platform}_group_exam_links WHERE group_id = ${groupId} ORDER BY exam_code`
    )),
  ]
  /** A suggestion no matcher makes, as the later model would write it. */
  const propose = async (kind: string, platform: string, groupId: number, value: string, source = "llm") =>
    (
      await connection`INSERT INTO common_group_suggestions (kind, platform, group_id, value, confidence, source, reason)
        VALUES (${kind}, ${platform}, ${groupId}, ${value}, 'medium', ${source}, 'test') RETURNING id`
    )[0].id as number
  let seen = 0
  /** The audit events written since the last call. */
  const events = async (): Promise<Row[]> => {
    const rows = await connection`SELECT id::int, action, actor_sub, target_type AS type, target_id AS "targetId",
        target_label AS label, outcome, error, input #>> '{}' AS input, before #>> '{}' AS before,
        after #>> '{}' AS after
      FROM common_audit_events WHERE id > ${seen} ORDER BY id`
    seen = rows.at(-1)?.id ?? seen
    return rows.map(({ id: _, actor_sub, ...row }: Row) => {
      assert.equal(actor_sub, "usr_editor")
      const parsed = (value: unknown) => (typeof value === "string" ? JSON.parse(value) : null)
      return { ...row, input: parsed(row.input), before: parsed(row.before), after: parsed(row.after) }
    })
  }
  const refused = (code: string, reason?: string) => (error: { code: string; cause?: { reason?: string } }) => {
    assert.equal(error.code, code)
    if (reason) assert.equal(error.cause?.reason, reason)
    return true
  }

  // With the switch off, everything waits for a person. Rolled back, so the first real run starts from nothing.
  const rollback = new Error("rollback")
  await DB.transaction(async (tx) => {
    const off = await runMatchers({ db: tx, autoAccept: false })
    assert.deepEqual([off.status, off.accepted], ["done", []])
    assert.equal(off.pending.exam, 7)
    throw rollback
  }).catch((error) => assert.equal(error, rollback))
  assert.deepEqual(await suggestions(), [])
  checked.push("with GROUPS_EXAM_AUTO_ACCEPT off nothing is linked without a person")

  const none = { exam: 0, labelCourse: 0, label: 0, hide: 0, noReco: 0 }
  const first = await editor.suggestions.run()
  // Links: 7 (two codes with one name), the WhatsApp group and 12. To review: "API", and 11, a course's group.
  assert.deepEqual(first, {
    status: "done",
    pending: { ...none, exam: 3, labelCourse: 2 },
    accepted: 4,
    acceptedLabels: 0,
    withdrawn: 0,
  })
  const matched = (examCode: string) => ({ examCode, courseCode: null, source: "matcher", by: null })
  assert.deepEqual(await links("tg", 7), [matched("100001"), matched("100002")])
  assert.deepEqual(await links("wa", 7), [matched("100003")])
  assert.deepEqual(await links("tg", 12), [matched("100009")])
  for (const id of [8, 9, 10, 11, 13]) assert.deepEqual(await links("tg", id), [])
  const rows = await suggestions()
  assert.ok(!rows.some((row) => row.platform === "tg" && [9, 10, 13].includes(row.groupId as number)))
  assert.ok(
    rows.filter((row) => row.status === "accepted").every((row) => row.confidence === "exact" && row.decided === true)
  )
  assert.equal(await statusOf(await idOf("exam", 8, "100004")), "pending")
  checked.push("exact matches are linked, the others wait, and hidden and extra groups are left out")

  assert.deepEqual(
    rows
      .filter((row) => row.kind === "label_course")
      .map((row) => [row.labelId, row.value, row.confidence])
      .sort(),
    [
      [informatica, "1", "exact"],
      [pssd, "3", "medium"],
    ].sort()
  )
  assert.ok(!rows.some((row) => row.labelId === cohort || row.labelId === affitti))
  checked.push("every course label gets a crosswalk suggestion, never accepted by itself")

  const runEvents = await events()
  assert.deepEqual(
    runEvents.map((event) => [event.action, event.type, event.targetId, event.label]),
    [
      ["groups.suggestions.run", "groups.suggestion", null, "4 exams linked, 0 labels given, 5 suggestions to review"],
      ["groups.exams.link", "tg.group", "7", "Analisi 1 ~ A-CM"],
      ["groups.exams.link", "tg.group", "7", "Analisi 1 ~ A-CM"],
      ["groups.exams.link", "tg.group", "12", "Chimica Organica"],
      ["groups.exams.link", "wa.group", "7", "Fond. di Informatica"],
    ]
  )
  assert.deepEqual(runEvents[0].after, first)
  assert.deepEqual(
    runEvents.slice(1).map((event) => event.after),
    ["100001", "100002", "100009", "100003"].map((examCode) => ({ examCode, courseCode: null, source: "matcher" }))
  )
  assert.deepEqual(await editor.suggestions.run(), {
    status: "done",
    pending: none,
    accepted: 0,
    acceptedLabels: 0,
    withdrawn: 0,
  })
  assert.deepEqual(await events(), [])
  assert.equal((await suggestions()).length, rows.length)
  checked.push("a run records each link, and a second run changes and records nothing")

  // Another process holds the lock.
  await connection.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext('group_matchers'))`
    assert.equal((await editor.suggestions.run()).status, "busy")
  })
  checked.push("two runs never overlap")

  const api = await idOf("exam", 8, "100004")
  const hide = await propose("hide", "tg", 13, "hide")
  const hideWa = await propose("hide", "wa", 7, "hide")
  const all = await editor.suggestions.list({})
  assert.equal(all.total, 5)
  assert.ok(!all.items.some((item) => item.kind === "hide"))
  const shown = all.items.find((item) => item.id === api)
  assert.ok(shown?.reason)
  assert.deepEqual(
    { group: shown.group, exam: shown.exam, course: shown.course, label: shown.label, confidence: shown.confidence },
    {
      group: { platform: "tg", groupId: 8, title: "API", link: "https://t.me/test8" },
      exam: {
        examCode: "100004",
        nameIt: "ALGORITMI E PRINCIPI DELL'INFORMATICA",
        nameEn: "ALGORITHMS AND PRINCIPLES OF COMPUTER SCIENCE",
        courses: [
          {
            courseCode: 1,
            name: "Ingegneria Informatica",
            level: "bachelor",
            studyYears: [2],
            cfu: [10],
            campuses: [],
            languages: [],
          },
        ],
        sharedTables: [],
      },
      course: null,
      label: null,
      confidence: "medium",
    }
  )
  const crosswalk = all.items.find((item) => item.kind === "label_course" && item.course?.courseCode === 1)
  assert.deepEqual(
    [crosswalk?.group, crosswalk?.label, crosswalk?.course?.name, crosswalk?.campus],
    [null, "didattica.3i.triennale.ingegneria-informatica-leonardo", "Ingegneria Informatica", "Milano Leonardo"]
  )
  assert.deepEqual(await viewer.suggestions.list({}), { items: [], total: 0, nextCursor: null })
  assert.deepEqual(
    (await hider.suggestions.list({})).items.map((item) => [item.id, item.kind]),
    [[hide, "hide"]]
  )
  const everyone = caller("admin:access", "groups:labels:write", "tg:groups:manage", "wa:groups:manage")
  assert.equal((await everyone.suggestions.list({})).total, 7)
  checked.push("the list returns only what the caller could accept, with names")

  // Rolled back: only these exams have an old regulation, a course nobody loaded and several places.
  await DB.transaction(async (tx) => {
    await tx.execute(sql`INSERT INTO polimi_courses (code, name, level, school, regulation, active, academic_year)
      VALUES (4, 'Ingegneria Informatica', 'bachelor', '3i', '270', true, 2026)`)
    await tx.execute(sql`INSERT INTO polimi_tracks (academic_year, course_code, track_code, name)
      VALUES (2026, 4, 'I3I', 'Informatica'), (2026, 9, 'X9X', 'Sconosciuto'), (2024, 2, 'G1A', 'Gestionale')`)
    await tx.execute(sql`INSERT INTO polimi_track_exams
      (academic_year, course_code, track_code, study_year, exam_code, cfu, campus, languages, position, optional)
      VALUES (2026, 4, 'I3I', 3, '100004', 5, 'CR', ARRAY['it'], 1, false),
             (2026, 9, 'X9X', 1, '100005', 6, 'MI', ARRAY['en', 'it'], 1, false),
             (2024, 2, 'G1A', 1, '100005', 8, 'BV', ARRAY['it'], 1, false)`)
    const programmes = await examProgrammes(tx, ["100004", "100005", "100006", "100009", "100004"])
    const informatica = { courseCode: 1, name: "Ingegneria Informatica", level: "bachelor" }
    assert.deepEqual(
      programmes,
      new Map([
        [
          "100004",
          {
            courses: [{ ...informatica, studyYears: [2, 3], cfu: [5, 10], campuses: ["CR"], languages: ["it"] }],
            sharedTables: [],
          },
        ],
        [
          "100005",
          {
            courses: [
              {
                courseCode: 9,
                name: null,
                level: null,
                studyYears: [1],
                cfu: [6],
                campuses: ["MI"],
                languages: ["en", "it"],
              },
              { ...informatica, studyYears: [], cfu: [5], campuses: [], languages: [] },
            ],
            sharedTables: [],
          },
        ],
        ["100006", { courses: [], sharedTables: ["SOFT SKILLS"] }],
      ])
    )
    throw rollback
  }).catch((error) => assert.equal(error, rollback))
  checked.push("an exam's courses are those of its newest year, with both regulations as one")

  // A person's link says which course the range is for: 100001 is Informatica's, 100002 Gestionale's.
  await DB.transaction(async (tx) => {
    await tx.execute(sql`INSERT INTO tg_groups (telegram_id, title) VALUES (20, 'API ~ IM-PJ'), (21, 'Analisi 1 ~ IM-PJ'),
      (22, 'Fondamenti Informatica polimi'), (25, 'Analisi 1 ~ IM-PJ')`)
    await tx.execute(sql`INSERT INTO tg_group_exam_links (group_id, exam_code, source, created_by_sub)
      VALUES (20, '100004', 'manual', 'usr_editor')`)
    await tx.execute(sql`INSERT INTO tg_group_label_relations (group_id, label_id) VALUES (22, ${informatica}),
      (25, ${informatica})`)
    assert.equal((await runMatchers({ db: tx, autoAccept: true })).status, "done")
    const found = await tx.execute(sql`SELECT group_id::int AS "groupId", value, confidence, status
      FROM common_group_suggestions WHERE kind = 'exam' AND group_id >= 20 ORDER BY group_id, value`)
    assert.deepEqual(
      [...found],
      [21, 25].map((groupId) => ({ groupId, value: "100001", confidence: "high", status: "pending" }))
    )
    throw rollback
  }).catch((error) => assert.equal(error, rollback))
  checked.push("a range of surnames narrows the exams, and a course's group gets only those with exactly its title")

  // An exam with a course's name: the range makes it likely, but the group can still be the course's.
  await DB.transaction(async (tx) => {
    await tx.execute(sql`INSERT INTO polimi_exams (academic_year, exam_code, name_it, name_en)
      VALUES (2026, '100011', 'INFORMATICA', 'COMPUTER SCIENCE')`)
    await tx.execute(sql`INSERT INTO polimi_track_exams
      (academic_year, course_code, track_code, study_year, exam_code, cfu, period, position, optional)
      VALUES (2026, 1, 'I1A', 2, '100011', 10, 'S1', 2, false)`)
    await tx.execute(sql`INSERT INTO tg_groups (telegram_id, title) VALUES (20, 'API ~ IM-PJ'),
      (23, 'Informatica 2026/27 ~ IM-PJ'), (24, 'Informatica Leonardo 2026/27 ~ IM-PJ')`)
    await tx.execute(sql`INSERT INTO tg_group_exam_links (group_id, exam_code, source, created_by_sub)
      VALUES (20, '100004', 'manual', 'usr_editor')`)
    await tx.execute(sql`INSERT INTO tg_group_label_relations (group_id, label_id) VALUES (24, ${informatica})`)
    assert.equal((await runMatchers({ db: tx, autoAccept: true, autoLabel: false })).status, "done")
    const found = await tx.execute(sql`SELECT group_id::int AS "groupId", kind, value, confidence
      FROM common_group_suggestions WHERE group_id IN (23, 24) AND (kind = 'exam' OR value LIKE 'didattica.%')
      ORDER BY group_id, kind, value`)
    const label = "didattica.3i.triennale.ingegneria-informatica-leonardo.26-27"
    assert.deepEqual(
      [...found],
      [
        { groupId: 23, kind: "exam", value: "100011", confidence: "high" },
        { groupId: 23, kind: "label", value: label, confidence: "medium" },
        { groupId: 24, kind: "label", value: label, confidence: "high" },
      ]
    )
    throw rollback
  }).catch((error) => assert.equal(error, rollback))
  checked.push("a likely exam doesn't hide the course and cohort labels")

  const ids = async (input: Parameters<typeof everyone.suggestions.list>[0]) =>
    (await everyone.suggestions.list(input)).items.map((item) => item.id)
  assert.deepEqual(await ids({ group: { platform: "tg", groupId: 7 } }), [])
  assert.deepEqual(await ids({ group: { platform: "wa", groupId: 7 } }), [hideWa])
  assert.deepEqual(await ids({ kinds: ["exam"], confidence: ["medium"] }), [api])
  assert.deepEqual(await ids({ source: "llm" }), [hide, hideWa])
  assert.deepEqual(await ids({ label: "didattica.design.magistrale.pssd" }), [
    await idOf("label_course", pssd, "3", null),
  ])
  // Course 1 lists 100001 and 100004, not 100002; 100005 only through its own elective group.
  assert.deepEqual(
    await ids({ courseCode: 1 }),
    [
      ...(await Promise.all([idOf("exam", 8, "100004"), idOf("exam", 11, "100001")])),
      await idOf("label_course", informatica, "1", null),
    ].sort((a, b) => a - b)
  )
  assert.equal((await everyone.suggestions.list({ status: "accepted" })).total, 4)
  const page = await everyone.suggestions.list({ limit: 4 })
  assert.equal(page.total, 7)
  assert.ok(page.nextCursor)
  const rest = await everyone.suggestions.list({ limit: 4, cursor: page.nextCursor })
  assert.deepEqual([rest.items.length, rest.total, rest.nextCursor], [3, 7, null])
  assert.equal(new Set([...page.items, ...rest.items].map((item) => item.id)).size, 7)
  checked.push("the list filters by kind, level, source, group, label and course, in pages")

  await events()
  assert.deepEqual(await editor.suggestions.accept({ id: api }), { status: "done" })
  assert.deepEqual(await links("tg", 8), [
    { examCode: "100004", courseCode: null, source: "matcher", by: "usr_editor" },
  ])
  assert.deepEqual(await events(), [
    {
      // As the same link made by hand.
      action: "groups.exams.link",
      type: "tg.group",
      targetId: "8",
      label: "API",
      outcome: "success",
      error: null,
      input: { id: api },
      before: null,
      after: { examCode: "100004", courseCode: null, source: "matcher" },
    },
  ])
  await assert.rejects(editor.suggestions.accept({ id: api }), refused("CONFLICT", "already_decided"))
  await assert.rejects(editor.suggestions.accept({ id: 999_999 }), refused("NOT_FOUND", "not_found"))
  await assert.rejects(editor.suggestions.accept({ id: hide }), refused("FORBIDDEN", "missing_permission"))
  await assert.rejects(viewer.suggestions.reject({ id: hide }), refused("FORBIDDEN", "missing_permission"))
  await assert.rejects(viewer.suggestions.run(), refused("FORBIDDEN"))
  assert.equal(await statusOf(hide), "pending")
  assert.deepEqual(
    (await events()).map((event) => [event.type, event.targetId, event.outcome]),
    [
      ["tg.group", "8", "failure"],
      ["groups.suggestion", "999999", "failure"],
      ["tg.group", "13", "denied"],
      ["tg.group", "13", "denied"],
      [null, null, "denied"],
    ]
  )
  checked.push("accepting makes the change once, with the permission of its kind")

  // 11 is a course's group with an exam's name: a person says no, and it is not proposed again, not even as another code.
  const [one, two] = [await idOf("exam", 11, "100001"), await idOf("exam", 11, "100002")]
  assert.deepEqual(await editor.suggestions.reject({ id: one }), { status: "done" })
  const [rejection] = await events()
  assert.deepEqual(
    [rejection.action, rejection.type, rejection.targetId, rejection.before, rejection.after],
    [
      "groups.suggestions.reject",
      "tg.group",
      "11",
      { status: "pending" },
      { status: "rejected", kind: "exam", value: "100001" },
    ]
  )
  assert.deepEqual(await editor.suggestions.rejectMany({ ids: [two] }), [{ id: two, status: "done", reason: null }])
  await connection`DELETE FROM tg_group_label_relations WHERE group_id = 11`
  await connection`UPDATE tg_groups SET title = 'Analisi Matematica 1 - Fisica Tecnica' WHERE telegram_id = 11`
  const again = await editor.suggestions.run()
  assert.deepEqual([again.accepted, again.pending.exam], [0, 1])
  assert.deepEqual([await statusOf(one), await statusOf(two)], ["rejected", "rejected"])
  assert.equal(await statusOf(await idOf("exam", 11, "100005")), "pending")
  assert.deepEqual(await links("tg", 11), [])
  checked.push("a rejected suggestion is never proposed again, and its group's next ones wait for a person")

  // One call for every kind: each row is recorded as its own change.
  await tag(13, affitti)
  const toTag = await propose("label", "tg", 7, "extra.affitti")
  const hadIt = await propose("label", "tg", 13, "extra.affitti")
  const noReco = await propose("no_reco", "wa", 7, "no-reco")
  const gone = await propose("label", "tg", 7, "no-such-label")
  const toCourse = await idOf("label_course", informatica, "1", null)
  await events()
  const many = caller("admin:access", "groups:labels:write", "tg:groups:manage")
  assert.deepEqual(
    await many.suggestions.acceptMany({ ids: [toTag, hadIt, noReco, gone, toCourse, hide, hideWa, 999_999] }),
    [
      { id: toTag, status: "done", reason: null },
      { id: hadIt, status: "unchanged", reason: null },
      { id: noReco, status: "done", reason: null },
      { id: gone, status: "failed", reason: "label_not_found" },
      { id: toCourse, status: "done", reason: null },
      { id: hide, status: "done", reason: null },
      { id: hideWa, status: "failed", reason: "missing_permission" },
      { id: 999_999, status: "failed", reason: "not_found" },
    ]
  )
  assert.deepEqual(
    (await events()).map((event) => [event.action, event.type, event.targetId, event.outcome]),
    [
      ["groups.suggestions.acceptMany", "groups.suggestion", null, "success"],
      ["groups.labels.tagGroup", "tg.group", "7", "success"],
      ["groups.labels.tagGroup", "wa.group", "7", "success"],
      ["groups.labels.tagGroup", "tg.group", "7", "failure"],
      ["groups.suggestions.accept", "groups.label", String(informatica), "success"],
      ["tg.groups.setHide", "tg.group", "13", "success"],
      ["wa.groups.setHide", "wa.group", "7", "denied"],
      ["groups.suggestions.accept", "groups.suggestion", "999999", "failure"],
    ]
  )
  assert.deepEqual(
    [await statusOf(hadIt), await statusOf(gone), await statusOf(hideWa)],
    ["accepted", "pending", "pending"]
  )
  assert.deepEqual(
    [...(await connection`SELECT hide FROM tg_groups WHERE telegram_id = 13`)].map((row) => row.hide),
    [true]
  )
  assert.deepEqual(
    [...(await connection`SELECT label_id AS id, course_code AS code, campus, source FROM common_group_label_courses`)],
    [{ id: informatica, code: 1, campus: "Milano Leonardo", source: "matcher" }]
  )
  // The WhatsApp group with the same id has only its own label.
  assert.deepEqual(
    [
      ...(await connection`SELECT l.label FROM wa_group_label_relations r JOIN common_group_labels l ON l.id = r.label_id`),
    ].map((row) => row.label),
    ["no-reco"]
  )
  checked.push("a bulk accept checks and records every row, and one that fails doesn't stop the others")

  await events()
  assert.deepEqual(await editor.exams.link({ ...TG, examCode: "100005", courseCode: 1 }), {
    ...TG,
    examCode: "100005",
    courseCode: 1,
    source: "manual",
  })
  await editor.exams.link({ ...TG, examCode: "100005", courseCode: 1 }) // Nothing to change.
  await editor.exams.link({ ...TG, examCode: "100005" })
  await assert.rejects(editor.exams.link({ ...TG, examCode: "999999" }), refused("NOT_FOUND", "exam_not_found"))
  await assert.rejects(
    editor.exams.link({ ...TG, groupId: 404, examCode: "100005" }),
    refused("NOT_FOUND", "group_not_found")
  )
  await assert.rejects(viewer.exams.link({ ...TG, examCode: "100005" }), refused("FORBIDDEN"))
  const state = (courseCode: number | null) => ({ examCode: "100005", courseCode, source: "manual" })
  assert.deepEqual(
    (await events()).map((event) => [event.action, event.targetId, event.outcome, event.before, event.after]),
    [
      ["groups.exams.link", "7", "success", null, state(1)],
      ["groups.exams.link", "7", "success", state(1), state(null)],
      ["groups.exams.link", "7", "failure", null, null],
      ["groups.exams.link", "404", "failure", null, null],
      ["groups.exams.link", null, "denied", null, null],
    ]
  )
  // Linking by hand settles what waited for an answer; unlinking what the matcher made keeps it from coming back.
  const waiting = await idOf("exam", 11, "100005")
  await editor.exams.link({ platform: "tg", groupId: 11, examCode: "100005" })
  assert.equal(await statusOf(waiting), "accepted")
  await events()
  assert.deepEqual(await editor.exams.unlink({ ...WA, examCode: "100003" }), { removed: true })
  assert.deepEqual(await editor.exams.unlink({ ...WA, examCode: "100003" }), { removed: false })
  assert.deepEqual(
    (await events()).map((event) => [event.action, event.type, event.targetId, event.before]),
    [["groups.exams.unlink", "wa.group", "7", { examCode: "100003", courseCode: null, source: "matcher" }]]
  )
  assert.equal(await statusOf(await idOf("exam", 7, "100003", "wa")), "rejected")
  assert.equal((await editor.suggestions.run()).accepted, 0)
  assert.deepEqual(await links("wa", 7), [])
  checked.push("links made and removed by hand are recorded and survive the next run")

  // An exam linked by hand before any matcher saw the group was never suggested: unlinking it still counts.
  await tg(20, "Fisica Tecnica")
  await editor.exams.link({ platform: "tg", groupId: 20, examCode: "100005" })
  await editor.suggestions.run()
  assert.ok(!(await suggestions()).some((row) => row.groupId === 20 && row.kind === "exam"))
  assert.deepEqual(await editor.exams.unlink({ platform: "tg", groupId: 20, examCode: "100005" }), { removed: true })
  assert.equal(await statusOf(await idOf("exam", 20, "100005")), "rejected")
  assert.equal((await editor.suggestions.run()).accepted, 0)
  assert.deepEqual(await links("tg", 20), [])
  await connection`DELETE FROM tg_groups WHERE telegram_id = 20`
  checked.push("an exam linked and unlinked by hand is not linked again")

  // Asking by hand for the link that the matcher made confirms it: it becomes that person's.
  const automatic = await idOf("exam", 12, "100009")
  await events()
  await editor.exams.link({ platform: "tg", groupId: 12, examCode: "100009" })
  await editor.exams.link({ platform: "tg", groupId: 12, examCode: "100009" }) // Nothing to confirm any more.
  assert.deepEqual(
    (await events()).map((event) => [event.action, event.before, event.after]),
    [
      [
        "groups.exams.link",
        { examCode: "100009", courseCode: null, source: "matcher" },
        { examCode: "100009", courseCode: null, source: "manual" },
      ],
    ]
  )
  assert.equal((await suggestions()).find((row) => row.id === automatic)?.decidedBy, "usr_editor")
  checked.push("a person who asks for an automatic link confirms it")

  // A suggestion made after a link by hand can be accepted, but it doesn't take the person's course or source away.
  await tg(23, "Cineforum")
  await editor.exams.link({ platform: "tg", groupId: 23, examCode: "100005", courseCode: 1 })
  const late = await propose("exam", "tg", 23, "100005")
  await events()
  assert.deepEqual(await editor.suggestions.accept({ id: late }), { status: "unchanged" })
  assert.deepEqual(await events(), [])
  assert.equal(await statusOf(late), "accepted")
  assert.deepEqual(await links("tg", 23), [{ examCode: "100005", courseCode: 1, source: "manual", by: "usr_editor" }])
  await connection`DELETE FROM tg_groups WHERE telegram_id = 23`
  checked.push("accepting a suggestion leaves a link made by hand as it is")

  // A run waits for a change in progress, and then sees that a person has decided on the group.
  await tg(21, "Fisica Tecnica")
  let run: ReturnType<typeof editor.suggestions.run> | undefined
  await connection.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock_shared(hashtext('group_changes'))`
    await tx`INSERT INTO tg_group_exam_links (group_id, exam_code, source, created_by_sub)
      VALUES (21, '100001', 'manual', 'usr_a')`
    run = editor.suggestions.run()
    assert.equal(await Promise.race([run, Bun.sleep(500).then(() => "waiting")]), "waiting")
  })
  assert(run)
  const { status, pending, accepted } = await run
  assert.deepEqual([status, pending.exam, accepted], ["done", 1, 0])
  assert.equal(await statusOf(await idOf("exam", 21, "100005")), "pending")
  await connection`DELETE FROM tg_groups WHERE telegram_id = 21`
  checked.push("a run links nothing for a group that a person is deciding on")

  await tg(22, "Cineforum")
  const same = { platform: "tg", groupId: 22, examCode: "100005" } as const
  for (let round = 0; round < 20; round++) {
    await editor.exams.link(same)
    await Promise.all([editor.exams.unlink(same), editor.exams.link(same), editor.exams.unlink(same)])
  }
  await connection`DELETE FROM tg_groups WHERE telegram_id = 22`
  checked.push("linking and unlinking an exam at once never fails")

  // The same exam from two sources, decided at once, and linked by hand at the same time.
  for (let id = 100; id < 120; id++) {
    await tg(id, "Cineforum")
    const [a, b] = [await propose("exam", "tg", id, "100005"), await propose("exam", "tg", id, "100005", "matcher")]
    const outcomes = await Promise.allSettled([
      editor.suggestions.accept({ id: a }),
      editor.suggestions.accept({ id: b }),
      editor.exams.link({ platform: "tg", groupId: id, examCode: "100005" }),
    ])
    // The ones that waited may find it decided; none fails otherwise.
    for (const outcome of outcomes)
      if (outcome.status === "rejected") assert.equal(outcome.reason.cause?.reason, "already_decided")
    assert.deepEqual([await statusOf(a), await statusOf(b)], ["accepted", "accepted"])
    assert.equal((await links("tg", id)).length, 1)
  }
  await connection`DELETE FROM tg_groups WHERE telegram_id BETWEEN 100 AND 119`
  checked.push("decisions on one exam from two sources wait for each other")

  const course = await viewer.exams.byCourse({ courseCode: 1 })
  assert.ok(course)
  assert.equal(course.academicYear, 2026)
  assert.deepEqual(
    course.tracks.map((track) => [
      track.trackCode,
      track.sameAs,
      track.years.map((year) => [year.studyYear, year.exams.map((exam) => exam.examCode)]),
      track.electives,
    ]),
    [
      [
        "I1A",
        null,
        [
          [1, ["100001", "100003"]],
          [2, ["100004"]],
        ],
        [
          { groupId: 51, studyYears: [] },
          { groupId: 50, studyYears: [3] },
        ],
      ],
      ["I1B", "I1A", [], []],
    ]
  )
  assert.deepEqual(
    course.electiveGroups.map((group) => [group.groupCode, group.crossProgramme, group.exams.map((e) => e.examCode)]),
    [
      ["SOFT SKILLS", true, ["100006"]],
      ["TABA", false, ["100005"]],
    ]
  )
  const groupsOf = (examCode: string) =>
    course.exams.find((exam) => exam.examCode === examCode)?.groups.map((group) => [group.platform, group.groupId])
  assert.deepEqual(groupsOf("100001"), [["tg", 7]])
  assert.deepEqual(groupsOf("100003"), [])
  assert.deepEqual(groupsOf("100005"), [
    ["tg", 7],
    ["tg", 11],
  ])
  assert.equal(await viewer.exams.byCourse({ courseCode: 3 }), null)
  assert.equal((await viewer.exams.byCourse({ courseCode: 1, academicYear: 2024 }))?.academicYear, 2024)
  assert.deepEqual(
    (await viewer.exams.forGroup(TG)).map((link) => [link.examCode, link.nameIt, link.source]),
    [
      ["100001", "ANALISI MATEMATICA 1", "matcher"],
      ["100002", "ANALISI MATEMATICA I", "matcher"],
      ["100005", "FISICA TECNICA", "manual"],
    ]
  )
  assert.deepEqual(await viewer.exams.forGroup(WA), [])
  checked.push("a course's exams come with their groups, and a group with its exams")

  // Two ids that collide: deleting the Telegram group leaves the WhatsApp one's rows.
  const count = async (platform: string) =>
    (await suggestions()).filter((row) => row.platform === platform && row.groupId === 7).length
  await editor.exams.link({ ...WA, examCode: "100001" })
  const waBefore = await count("wa")
  assert.ok((await count("tg")) > 0 && waBefore > 0)
  await connection`DELETE FROM tg_groups WHERE telegram_id = 7`
  assert.deepEqual([await count("tg"), await count("wa")], [0, waBefore])
  assert.deepEqual(await links("tg", 7), [])
  assert.equal((await links("wa", 7)).length, 1)
  await connection`DELETE FROM wa_groups WHERE group_id = 7`
  assert.deepEqual([await count("wa"), (await links("wa", 7)).length], [0, 0])
  await connection`DELETE FROM common_group_labels WHERE id = ${informatica}`
  assert.equal((await connection`SELECT 1 FROM common_group_label_courses`).length, 0)
  assert.ok(!(await suggestions()).some((row) => row.labelId === informatica))
  checked.push("links and suggestions go with their group or label, and only with theirs")

  // What the schema refuses, whoever writes it.
  const invalid = async (constraint: string, insert: Promise<unknown>) =>
    assert.rejects(insert, (error: { message: string }) => {
      assert.match(error.message, new RegExp(constraint))
      return true
    })
  await invalid("tg_group_fk", propose("hide", "tg", 404, "hide"))
  await invalid("wa_group_fk", propose("hide", "wa", 8, "hide"))
  await invalid("subject_check", propose("label_course", "tg", 8, "1"))
  await propose("exam", "tg", 8, "100001")
  await invalid("once", propose("exam", "tg", 8, "100001"))
  checked.push("a suggestion names one existing group or label, once per source")

  console.log(JSON.stringify({ checked }))
} finally {
  await closeBackend?.()
  await connection.close()
  await admin.unsafe(`DROP DATABASE ${database} WITH (FORCE)`)
  await admin.close()
}
