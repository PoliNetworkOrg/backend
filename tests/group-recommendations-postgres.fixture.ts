import assert from "node:assert/strict"
import { SQL } from "bun"
import type { Context } from "@/trpc"
import { migratedDb } from "./fixtures/migrated-db"

// A disposable database on the integration server, with the fixed test credentials used in CI.
const config = { hostname: "127.0.0.1", port: Number(process.env.SEED_TEST_DB_PORT), username: "seed_test" }
const password = "seed_test"
const database = `group_recommendations_test_${process.pid}`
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
    // Everything a call logs goes to stdout, where the test looks for the context.
    LOG_LEVEL: "trace",
    // The shortener is never called: only its URLs are built.
    POLINETCC_API_URL: "http://127.0.0.1:9/api",
    POLINETCC_API_TOKEN: "pns_test",
  })
  const { DB, SCHEMA } = await migratedDb() // Applies every migration first.
  closeBackend = () => DB.$client.close()
  const { createTRPCRouter } = await import("@/trpc")
  const { switches } = await import("@/switches")
  const { recommendForContext, recommendPopular, recommendRelated } = await import("@/groups/recommendations")
  const { searchGroups } = await import("@/groups/search")
  const { procedureEntries } = await import("../scripts/agents/contract/inventory")
  const router = createTRPCRouter({ groups: (await import("@/routers/groups")).groupsRouter })
  const serviceWith = (scope: string) =>
    router.createCaller({
      auth: { kind: "token", actor: { kind: "service", client: "website" }, scopes: new Set([scope]) },
    } satisfies Context).groups.recommend
  const website = serviceWith("backend:public:read")

  // --- A made-up catalogue instead of the one the migrations load.
  await connection`DELETE FROM polimi_track_groups`
  for (const table of ["group_exams", "track_exams", "exam_groups", "tracks", "exams", "courses"])
    await connection.unsafe(`DELETE FROM polimi_${table}`)
  const INFORMATICA = 531
  const INFORMATICA_OLD = 358
  const GESTIONALE = 530
  const OTHERS = [601, 602, 603, 604, 605, 606]
  await connection`INSERT INTO polimi_courses (code, name, level, school, regulation, campuses, active, academic_year)
    VALUES (531, 'Ingegneria Informatica', 'bachelor', '3i', '96/23', ARRAY['Milano Leonardo', 'Cremona'], true, 2026),
           (358, 'Ingegneria Informatica', 'bachelor', '3i', '270', ARRAY['Milano Leonardo', 'Cremona'], true, 2026),
           (530, 'Ingegneria Gestionale - BV', 'bachelor', '3i', '96/23', ARRAY['Milano Bovisa'], true, 2026)`
  for (const code of OTHERS)
    await connection`INSERT INTO polimi_courses (code, name, level, school, regulation, campuses, active, academic_year)
      VALUES (${code}, ${`Corso ${code}`}, 'bachelor', '3i', '96/23', ARRAY['Milano Bovisa'], true, 2026)`

  const EXAM = {
    analisi: "100001",
    informatica: "100002",
    algoritmi: "100003",
    fisicaTecnica: "100004",
    reti: "100005",
    ottica: "100006",
    robotica: "100007",
    scrittura: "100008",
    economia: "100009",
    vecchio: "100010",
  }
  const names: [string, string, string][] = [
    [EXAM.analisi, "ANALISI E GEOMETRIA 1", "CALCULUS 1"],
    [EXAM.informatica, "FONDAMENTI DI INFORMATICA", "FUNDAMENTALS OF COMPUTER SCIENCE"],
    [EXAM.algoritmi, "ALGORITMI E PRINCIPI DELL'INFORMATICA", "ALGORITHMS AND PRINCIPLES OF COMPUTER SCIENCE"],
    [EXAM.fisicaTecnica, "FISICA TECNICA", "THERMODYNAMICS AND HEAT TRANSFER"],
    [EXAM.reti, "FONDAMENTI DI INTERNET E RETI", "INTERNET AND NETWORKS"],
    [EXAM.ottica, "LABORATORIO DI OTTICA", "OPTICS LAB"],
    [EXAM.robotica, "ROBOTICA", "ROBOTICS"],
    [EXAM.scrittura, "SCRITTURA CREATIVA", "CREATIVE WRITING"],
    [EXAM.economia, "ECONOMIA E ORGANIZZAZIONE", "BUSINESS ECONOMICS"],
  ]
  for (const [examCode, it, en] of names)
    await connection`INSERT INTO polimi_exams (academic_year, exam_code, name_it, name_en)
      VALUES (2026, ${examCode}, ${it}, ${en})`
  await connection`INSERT INTO polimi_exams (academic_year, exam_code, name_it, name_en)
    VALUES (2024, ${EXAM.vecchio}, 'DISEGNO TECNICO', 'TECHNICAL DRAWING')`
  const track = (course: number, code: string, name: string, sameAs: string | null = null, year = 2026) =>
    connection`INSERT INTO polimi_tracks (academic_year, course_code, track_code, name, same_as)
      VALUES (${year}, ${course}, ${code}, ${name}, ${sameAs})`
  await track(531, "I1L", "Informatica Leonardo")
  await track(531, "I1C", "Informatica Cremona")
  await track(531, "I2L", "Comunicazioni")
  await track(531, "I2M", "Comunicazioni bis", "I2L")
  await track(358, "I1L", "Informatica")
  await track(530, "G1A", "Gestionale")
  for (const code of OTHERS) await track(code, "X", "Comune")
  await track(531, "OLD", "Vecchio", null, 2024)
  type Placed = [course: number, track: string, year: number, exam: string, campus: string | null, optional?: boolean]
  const placed: Placed[] = [
    [531, "I1L", 1, EXAM.analisi, "MI"],
    [531, "I1L", 1, EXAM.informatica, "MI"],
    // Once per period.
    [531, "I1L", 1, EXAM.informatica, "MI"],
    [531, "I1C", 1, EXAM.analisi, "CR"],
    [531, "I1C", 1, EXAM.robotica, "CR"],
    [531, "I1L", 2, EXAM.algoritmi, "MI"],
    [531, "I1L", 2, EXAM.fisicaTecnica, "MI", true],
    [531, "I2L", 2, EXAM.algoritmi, "MI"],
    [531, "I2L", 2, EXAM.reti, null],
    [358, "I1L", 3, EXAM.algoritmi, "MI"],
    [530, "G1A", 1, EXAM.analisi, "BV"],
    [530, "G1A", 1, EXAM.economia, "BV"],
    [530, "G1A", 2, EXAM.fisicaTecnica, "BV"],
    ...OTHERS.map((code): Placed => [code, "X", 1, EXAM.analisi, "BV"]),
  ]
  for (const [position, [course, code, year, exam, campus, optional]] of placed.entries())
    await connection`INSERT INTO polimi_track_exams
      (academic_year, course_code, track_code, study_year, exam_code, cfu, campus, position, optional)
      VALUES (2026, ${course}, ${code}, ${year}, ${exam}, 10, ${campus}, ${position}, ${optional ?? false})`
  await connection`INSERT INTO polimi_track_exams
    (academic_year, course_code, track_code, study_year, exam_code, cfu, position, optional)
    VALUES (2024, 531, 'OLD', 1, ${EXAM.vecchio}, 10, 1, false)`
  await connection`INSERT INTO polimi_exam_groups (academic_year, group_id, group_code, cross_programme, external_provider)
    VALUES (2026, 50, 'TABA', false, false), (2026, 51, 'SOFT SKILLS', true, false)`
  // Reti is also in a year table, so it isn't an elective.
  await connection`INSERT INTO polimi_group_exams (academic_year, group_id, exam_code, cfu, position)
    VALUES (2026, 50, ${EXAM.ottica}, 5, 1), (2026, 50, ${EXAM.reti}, 5, 2), (2026, 51, ${EXAM.scrittura}, 2, 1)`
  await connection`INSERT INTO polimi_track_groups (academic_year, course_code, track_code, group_id, study_years)
    VALUES (2026, 531, 'I1L', 50, ARRAY[3]), (2026, 531, 'I1L', 51, ARRAY[]::integer[])`

  // --- Synthetic groups. A Telegram and a WhatsApp group share the id 7, with different exams and labels.
  const LEONARDO = "didattica.3i.triennale.ingegneria-informatica-leonardo"
  const CREMONA = "didattica.3i.triennale.ingegneria-informatica-cremona"
  const GEST = "didattica.3i.triennale.ingegneria-gestionale"
  const labelIds = new Map<string, number>()
  for (const name of [
    LEONARDO,
    `${LEONARDO}.26-27`,
    `${LEONARDO}.25-26`,
    CREMONA,
    `${CREMONA}.25-26`,
    GEST,
    "didattica",
    "didattica.3i",
    "didattica.3i.triennale",
    "no-reco",
    "extra",
    "extra.sport",
    "eng",
  ]) {
    const [row] =
      await connection`INSERT INTO common_group_labels (label, created_by_sub) VALUES (${name}, 'test') RETURNING id`
    labelIds.set(name, row.id)
  }
  const crosswalk: [string, number, string | null][] = [
    [LEONARDO, 531, "Milano Leonardo"],
    [LEONARDO, 358, "Milano Leonardo"],
    [CREMONA, 531, "Cremona"],
    [GEST, 530, "Milano Bovisa"],
  ]
  for (const [name, code, campus] of crosswalk)
    await connection`INSERT INTO common_group_label_courses (label_id, course_code, campus, source)
      VALUES (${labelIds.get(name) ?? 0}, ${code}, ${campus}, 'manual')`

  type Seeded = { labels?: string[]; exams?: (string | [string, number])[]; hide?: boolean; pushed?: boolean }
  const add = async (platform: "tg" | "wa", id: number, title: string, seeded: Seeded = {}) => {
    const { labels = [], exams = [], hide = false, pushed = true } = seeded
    const link = platform === "tg" ? `https://t.me/+raw${id}` : `https://chat.whatsapp.com/raw${id}`
    if (platform === "tg")
      await connection`INSERT INTO tg_groups (telegram_id, title, link, hide) VALUES (${id}, ${title}, ${link}, ${hide})`
    else
      await connection`INSERT INTO wa_groups (group_id, title, link, hide) OVERRIDING SYSTEM VALUE
        VALUES (${id}, ${title}, ${link}, ${hide})`
    for (const name of labels)
      await connection.unsafe(`INSERT INTO ${platform}_group_label_relations (group_id, label_id) VALUES ($1, $2)`, [
        id,
        labelIds.get(name) ?? 0,
      ])
    for (const exam of exams) {
      const [examCode, courseCode] = typeof exam === "string" ? [exam, null] : exam
      await connection.unsafe(
        `INSERT INTO ${platform}_group_exam_links (group_id, exam_code, course_code, source) VALUES ($1, $2, $3, 'manual')`,
        [id, examCode, courseCode]
      )
    }
    if (pushed)
      await connection`UPDATE common_group_join_links SET synced_target = ${link}, synced_at = now()
        WHERE platform = ${platform} AND group_id = ${id}`
  }
  await add("tg", 1, "Ingegneria Informatica", { labels: [LEONARDO] })
  await add("wa", 1, "Ingegneria Informatica", { labels: [LEONARDO] })
  await add("tg", 2, "Matricole Informatica", { labels: [`${LEONARDO}.26-27`] })
  await add("tg", 3, "Informatica secondo anno", { labels: [`${LEONARDO}.25-26`] })
  // The year is in the title only: it is no main group.
  await add("tg", 4, "Ingegneria Informatica 24/25", { labels: [LEONARDO] })
  await add("tg", 5, "Informatica vecchio gruppo", { labels: [LEONARDO, "no-reco"] })
  await add("tg", 6, "Informatica nascosta", { labels: [LEONARDO], hide: true })
  await add("wa", 11, "Informatica Cremona 25/26", { labels: [`${CREMONA}.25-26`] })
  await add("tg", 12, "Ingegneria 3I", { labels: ["didattica.3i"] })
  await add("tg", 13, "Triennali 3I", { labels: ["didattica.3i.triennale"] })
  await add("tg", 15, "Matricole Polimi", { labels: ["didattica"] })
  await add("tg", 14, "Ingegneria Gestionale", { labels: [GEST] })
  await add("tg", 7, "Analisi 1 ~ A-CM", { exams: [EXAM.analisi] })
  await add("wa", 7, "Algoritmi", { exams: [EXAM.algoritmi], pushed: false })
  await add("tg", 20, "Analisi 1 ~ CN-Z", { exams: [EXAM.analisi] })
  await add("tg", 21, "Analisi 1 [Gestionale]", { exams: [[EXAM.analisi, GESTIONALE]] })
  await add("tg", 22, "Analisi 1 [Informatici]", { exams: [[EXAM.analisi, INFORMATICA_OLD]] })
  await add("tg", 23, "Analisi copia", { exams: [EXAM.analisi], labels: ["no-reco"] })
  await add("tg", 24, "Analisi chiuso", { exams: [EXAM.analisi], hide: true })
  await add("tg", 25, "Fond. Informatica", { exams: [EXAM.informatica] })
  await add("tg", 26, "Economia", { exams: [EXAM.economia] })
  await add("tg", 27, "Lab Ottica", { exams: [EXAM.ottica], labels: ["eng"] })
  await add("tg", 28, "Disegno", { exams: [EXAM.vecchio] })
  await add("tg", 30, "Scacchi", { labels: ["extra"] })
  await add("wa", 31, "Corsa", { labels: ["extra.sport"] })
  await add("tg", 32, "Cinema", { labels: ["extra"] })
  await add("tg", 33, "Affitti copia", { labels: ["extra", "no-reco"] })
  await add("tg", 34, "corsa", { labels: ["extra.sport"] })

  const now = new Date("2026-12-11T12:00:00Z")
  const joinUrl = (code: string) => `https://polinet.cc/g/${code}`
  let statements = 0
  const db: Pick<typeof DB, "execute"> = {
    execute: ((query: Parameters<typeof DB.execute>[0]) => {
      statements++
      return DB.execute(query)
    }) as typeof DB.execute,
  }
  const options = { now, joinUrl, db }
  type Input = Parameters<typeof recommendForContext>[0]
  const forContext = async (context: Input["context"], more: Partial<Input> & { now?: Date } = {}) => {
    const { now: at = now, ...input } = more
    return (await recommendForContext({ context, ...input }, { ...options, now: at })).sections
  }
  type Sections = Awaited<ReturnType<typeof forContext>>
  const key = (group: { platform: string; groupId: number }) => `${group.platform}:${group.groupId}`
  const reasons = (sections: Sections) => sections.map(({ reason }) => reason)
  const groupsIn = (sections: Sections, code: string) =>
    sections.flatMap((section) =>
      section.kind === "groups" && section.reason.code === code ? section.groups.map(key) : []
    )
  const examsIn = (sections: Sections, where: string | number) =>
    sections.flatMap((section) =>
      section.kind === "exams" &&
      (section.reason.code === "electives" ? where === "electives" : section.reason.studyYear === where)
        ? section.exams
        : []
    )
  const exam = (sections: Sections, where: string | number, examCode: string) => {
    const found = examsIn(sections, where).filter((item) => item.examCode === examCode)
    assert.equal(found.length, 1, `${examCode} once in ${where}`)
    return found[0]
  }

  // --- For a course
  const leonardo = await forContext({ course: LEONARDO })
  assert.deepEqual(reasons(leonardo), [
    { code: "course", course: LEONARDO },
    { code: "school", school: "didattica.3i" },
    { code: "level", level: "didattica.3i.triennale" },
    { code: "everyCourse" },
    { code: "cohort", course: LEONARDO, academicYear: 2026 },
    { code: "examsOfYear", studyYear: 1 },
    { code: "examsOfYear", studyYear: 2 },
    { code: "electives" },
  ])
  assert.deepEqual(
    groupsIn(leonardo, "course").sort(),
    ["tg:1", "wa:1"],
    "both platforms, no year, no-reco or hidden one"
  )
  assert.deepEqual(groupsIn(leonardo, "everyCourse"), ["tg:15"])
  assert.deepEqual(groupsIn(leonardo, "cohort"), ["tg:2"])
  checked.push("the sections and their order, without hidden, no-reco and past groups")

  assert.deepEqual(
    examsIn(leonardo, 1).map((item) => item.examCode),
    [EXAM.analisi, EXAM.informatica],
    "the track of Cremona is left out, and an exam of two periods is listed once"
  )
  assert.deepEqual(exam(leonardo, 1, EXAM.analisi).nameEn, "CALCULUS 1")
  assert.deepEqual(exam(leonardo, 1, EXAM.analisi).tracks, null)
  assert.deepEqual(exam(leonardo, 2, EXAM.algoritmi).tracks, null, "every track of the year lists it")
  assert.deepEqual(exam(leonardo, 2, EXAM.fisicaTecnica).tracks, [{ code: "I1L", name: "Informatica Leonardo" }])
  assert.equal(exam(leonardo, 2, EXAM.fisicaTecnica).optional, true)
  assert.deepEqual(
    exam(leonardo, 2, EXAM.reti).tracks?.map((item) => item.code),
    ["I2L", "I2M"],
    "with the track that has the same exams"
  )
  assert.deepEqual(
    examsIn(leonardo, "electives").map((item) => item.examCode),
    [EXAM.ottica],
    "not what a year lists, nor the tables of every course"
  )
  checked.push("exams by study year with merged tracks, and electives apart")

  const [pointed] = groupsIn(leonardo, "course")
  const alone = exam(leonardo, 2, EXAM.fisicaTecnica)
  assert.deepEqual([alone.groups, alone.courseGroup && key(alone.courseGroup)], [[], pointed])
  assert.equal(exam(leonardo, 1, EXAM.analisi).courseGroup, null)
  checked.push("an exam without groups points to the course's")

  assert.deepEqual(
    exam(leonardo, 1, EXAM.analisi).groups.map(key).sort(),
    ["tg:20", "tg:22", "tg:7"],
    "sections and this course's edition, whatever its regulation, not Gestionale's"
  )
  const gestionale = await forContext({ course: 530 })
  assert.deepEqual(exam(gestionale, 1, EXAM.analisi).groups.map(key).sort(), ["tg:20", "tg:21", "tg:7"])
  assert.deepEqual(groupsIn(gestionale, "course"), ["tg:14"])
  checked.push("a course's edition of an exam is only in that course")

  assert.deepEqual(exam(leonardo, 2, EXAM.algoritmi).groups, [
    { platform: "wa", groupId: 7, title: "Algoritmi", labels: [], joinUrl: null },
  ])
  const [url] = await connection`SELECT code FROM common_group_join_links WHERE platform = 'tg' AND group_id = 7`
  assert.equal(
    exam(leonardo, 1, EXAM.analisi).groups.find((group) => group.groupId === 7)?.joinUrl,
    `https://polinet.cc/g/${url.code}`
  )
  checked.push("Telegram and WhatsApp groups with one id stay apart, and only a pushed link has a URL")

  const code = await forContext({ course: INFORMATICA })
  assert.deepEqual(
    reasons(code).filter((reason) => reason.code === "course" || reason.code === "cohort"),
    [
      { code: "course", course: LEONARDO },
      { code: "cohort", course: CREMONA, academicYear: 2025 },
      { code: "cohort", course: LEONARDO, academicYear: 2026 },
    ],
    "each campus has its groups, and Cremona's cohort falls back to last year's"
  )
  assert.deepEqual(
    exam(code, 1, EXAM.robotica).tracks?.map((item) => item.code),
    ["I1C"]
  )
  const cremona = await forContext({ course: INFORMATICA, campus: "cremona" })
  assert.deepEqual(
    examsIn(cremona, 1)
      .map((item) => item.examCode)
      .sort(),
    [EXAM.analisi, EXAM.robotica]
  )
  assert.deepEqual(groupsIn(cremona, "cohort"), ["wa:11"])
  const cremonaPointer = exam(cremona, 1, EXAM.robotica).courseGroup
  assert.equal(cremonaPointer && key(cremonaPointer), "wa:11", "without a main group, the cohort's")
  // The students of the old regulation have their own code and year.
  assert.deepEqual(
    reasons(await forContext({ course: INFORMATICA_OLD })).filter((reason) => reason.code === "examsOfYear"),
    [{ code: "examsOfYear", studyYear: 3 }]
  )
  checked.push("a course code, with its campus or without one")

  // After the switch, before the groups of 2027/28 exist.
  const later = await forContext({ course: LEONARDO }, { now: new Date("2027-08-02T12:00:00Z") })
  assert.deepEqual(groupsIn(later, "cohort"), ["tg:2"])
  assert.deepEqual(groupsIn(await forContext({ course: LEONARDO, cohort: 2025 }), "cohort"), ["tg:3"])
  assert.deepEqual(groupsIn(await forContext({ course: LEONARDO, cohort: 2024 }), "cohort"), ["tg:4"], "from the title")
  assert.deepEqual(groupsIn(await forContext({ course: LEONARDO, cohort: 2023 }), "cohort"), [], "no other cohort's")
  assert.deepEqual(groupsIn(await forContext({ course: `${LEONARDO}.25-26` }), "cohort"), ["tg:3"])
  checked.push("the previous cohort until the new one's groups exist, and only then")

  const second = await forContext({ course: LEONARDO, studyYear: 2 })
  assert.deepEqual(
    reasons(second).filter((reason) => reason.code === "examsOfYear" || reason.code === "electives"),
    [{ code: "examsOfYear", studyYear: 2 }]
  )
  assert.equal(examsIn(await forContext({ course: LEONARDO, studyYear: 3 }), "electives").length, 1)
  const cut = await forContext({ course: LEONARDO }, { limit: 1 })
  assert.ok(cut.every((section) => (section.kind === "groups" ? section.groups : section.exams).length === 1))
  assert.deepEqual(
    await forContext({ course: "didattica.3i.triennale.niente" }).then((all) => groupsIn(all, "course")),
    []
  )
  assert.deepEqual(await forContext({ course: 999 }), [])
  checked.push("one study year, a limit for each section, and unknown courses")

  // --- Related groups
  type RelatedInput = Partial<Parameters<typeof recommendRelated>[0]>
  const related = async (platform: "tg" | "wa", groupId: number, more: RelatedInput = {}) =>
    (await recommendRelated({ platform, groupId, limit: 50, ...more }, options)).groups
  const algoritmi = await related("wa", 7)
  assert.deepEqual(algoritmi.map(key).sort(), ["tg:1", "tg:2", "wa:1", "wa:11"], "the courses' main and cohort groups")
  assert.deepEqual(algoritmi.find((group) => key(group) === "tg:2")?.reason, {
    code: "cohort",
    course: LEONARDO,
    academicYear: 2026,
  })
  const informatica = await related("tg", 25)
  assert.ok(informatica.some((group) => key(group) === "tg:7"))
  assert.deepEqual(informatica.find((group) => key(group) === "tg:7")?.reason, {
    code: "sameYear",
    exam: { examCode: EXAM.analisi, nameIt: "ANALISI E GEOMETRIA 1", nameEn: "CALCULUS 1" },
  })
  const place = (list: typeof informatica, name: string) => list.map(key).indexOf(name)
  assert.ok(
    place(informatica, "tg:2") < place(informatica, "tg:7"),
    "an exam that eight courses list comes after the only course that lists this one"
  )
  assert.ok(!informatica.some((group) => ["tg:21", "tg:25", "tg:23", "tg:24", "tg:5", "tg:6"].includes(key(group))))

  const analisi = await related("tg", 7)
  assert.deepEqual(analisi.slice(0, 3).map(key).sort(), ["tg:20", "tg:21", "tg:22"], "the same exam's groups first")
  assert.deepEqual(analisi[0].reason, {
    code: "sameExam",
    exam: { examCode: EXAM.analisi, nameIt: "ANALISI E GEOMETRIA 1", nameEn: "CALCULUS 1" },
  })
  assert.ok(place(analisi, "tg:26") > 0 && place(analisi, "tg:25") > 0)
  const inGestionale = await related("tg", 7, { context: { course: GEST } })
  assert.deepEqual(inGestionale.map(key).sort(), ["tg:14", "tg:20", "tg:21", "tg:26"], "only the context's course")
  assert.deepEqual(
    (await related("tg", 21)).map(key).sort(),
    ["tg:14", "tg:20", "tg:26", "tg:7"],
    "one course's edition"
  )
  assert.deepEqual(
    (await related("tg", 22)).map(key).sort(),
    ["tg:1", "tg:2", "tg:20", "tg:25", "tg:7", "wa:1", "wa:11"],
    "the edition of a regulation that no longer lists the exam: its course's groups, and no other course's edition"
  )
  assert.equal((await related("tg", 7, { limit: 2 })).length, 2)
  for (const [platform, id] of [
    ["tg", 24],
    ["tg", 30],
    ["wa", 25],
    ["tg", 999],
  ] as const)
    assert.deepEqual(await related(platform, id), [], `nothing for ${platform}:${id}`)
  assert.deepEqual((await related("tg", 28)).map(key).sort(), ["tg:1", "tg:2", "wa:1", "wa:11"], "an exam of 2024 only")
  checked.push("related groups through exams, the most specific first, and none for hidden or unknown groups")

  // Only a table that every course shares lists this exam, and it still has a name.
  await add("tg", 40, "Scrittura A", { exams: [EXAM.scrittura] })
  await add("tg", 41, "Scrittura B", { exams: [EXAM.scrittura] })
  const scrittura = await related("tg", 40)
  assert.deepEqual(scrittura.map(key), ["tg:41"])
  assert.deepEqual(scrittura[0].reason, {
    code: "sameExam",
    exam: { examCode: EXAM.scrittura, nameIt: "SCRITTURA CREATIVA", nameEn: "CREATIVE WRITING" },
  })
  // Of two groups with one title, the closer one stays, even if the other has a better score.
  await add("tg", 42, "Esercizi", { exams: [EXAM.informatica] })
  await add("tg", 43, "Esercizi", { exams: [EXAM.robotica, EXAM.analisi], labels: ["eng"] })
  const english = await related("tg", 25, { context: { course: LEONARDO, lang: "en" } })
  assert.deepEqual(
    english.filter(({ title }) => title === "Esercizi").map((group) => [key(group), group.reason.code]),
    [["tg:42", "sameExam"]]
  )
  await connection`DELETE FROM tg_groups WHERE telegram_id BETWEEN 40 AND 43`
  checked.push("related groups have their exam's name, and the closer of two with one title stays")

  // --- Popular groups, from synthetic clicks
  assert.deepEqual(await website.popular({}), { groups: [] }, "the switch is off")
  const clicks: [string, number, number][] = [
    ["tg", 30, 2],
    ["wa", 31, 5],
    ["tg", 34, 3],
    ["tg", 33, 5],
    ["tg", 7, 4],
    ["wa", 1, 3],
    ["tg", 21, 5],
    ["tg", 24, 5],
  ]
  for (const [platform, id, perDay] of clicks)
    await connection`INSERT INTO common_group_signals_daily (platform, group_id, day, clicks)
      SELECT ${platform}, ${id}, ${"2026-12-11"}::text::date - n, ${perDay}::int FROM generate_series(1, 20) n`
  // Too few for the badge, so not in a list that says "popular" either.
  await connection`INSERT INTO common_group_signals_daily (platform, group_id, day, clicks) VALUES ('tg', 32, '2026-12-10', 3)`
  await connection`UPDATE tg_groups SET created_at = '2026-01-01'`
  await connection`UPDATE wa_groups SET created_at = '2026-01-01'`
  const { createClickSignals } = await import("@/groups/signals")
  const signals = createClickSignals({ now: () => now })
  const popular = async (input: Parameters<typeof recommendPopular>[0]) =>
    (await recommendPopular(input, { ...options, signals })).groups
  const extra = await popular({})
  assert.deepEqual(extra.map(key), ["wa:31", "tg:30"], "one per title, without no-reco and little clicked groups")
  assert.deepEqual(extra[0].badges, ["popular"])
  assert.ok(!JSON.stringify(extra).includes("clicks"), "never a number")
  assert.deepEqual((await popular({ platform: "tg" })).map(key), ["tg:34", "tg:30"])
  assert.deepEqual((await popular({ context: { course: LEONARDO } })).map(key), ["tg:7", "wa:1"])
  const withPopular = (await recommendForContext({ context: { course: LEONARDO } }, { ...options, signals })).sections
  assert.deepEqual(withPopular.at(-1)?.reason, { code: "popular" })
  assert.deepEqual(groupsIn(withPopular, "popular"), ["tg:7", "wa:1"])
  // Of two groups with one title the most clicked is popular, also when the other suits the context better.
  await add("tg", 44, "Dispense", { exams: [EXAM.informatica], labels: ["eng"] })
  await add("tg", 45, "Dispense", { exams: [EXAM.informatica] })
  for (const [id, perDay] of [
    [44, 1],
    [45, 5],
  ])
    await connection`INSERT INTO common_group_signals_daily (platform, group_id, day, clicks)
      SELECT 'tg', ${id}, ${"2026-12-11"}::text::date - n, ${perDay}::int FROM generate_series(1, 20) n`
  await connection`UPDATE tg_groups SET created_at = '2026-01-01'`
  const twice = {
    input: { context: { course: LEONARDO, lang: "en" as const } },
    using: { ...options, signals: createClickSignals({ now: () => now }) },
  }
  const dispense = ["tg:44", "tg:45"]
  const inEnglish = (await recommendForContext(twice.input, twice.using)).sections
  const listed = exam(inEnglish, 1, EXAM.informatica).groups.map(key)
  assert.deepEqual(
    listed.filter((name) => dispense.includes(name)),
    ["tg:44"]
  )
  for (const list of [
    groupsIn(inEnglish, "popular"),
    (await recommendPopular(twice.input, twice.using)).groups.map(key),
  ])
    assert.deepEqual(
      list.filter((name) => dispense.includes(name)),
      ["tg:45"]
    )
  await connection`DELETE FROM tg_groups WHERE telegram_id IN (44, 45)`
  checked.push("popular groups of a course or among the extra ones, and none without signals")

  // --- The public procedures
  await DB.insert(SCHEMA.COMMON.switches).values({
    name: "groups-click-signals",
    on: true,
    changedBy: "usr_ada",
    changedAt: new Date(),
  })
  await switches.refresh()
  const course = LEONARDO
  const inputs: Record<string, unknown[]> = {
    forContext: [{ context: { course, campus: "leonardo", lang: "it" } }, { context: { course: INFORMATICA } }],
    related: [
      { platform: "tg", groupId: 7 },
      { platform: "wa", groupId: 7, context: { course } },
    ],
    popular: [{}, { context: { course } }],
  }
  const procedures = procedureEntries(router)
    .map(([path]) => path)
    .filter((path) => path.startsWith("groups.recommend."))
    .map((path) => path.slice("groups.recommend.".length))
  assert.deepEqual(procedures.sort(), Object.keys(inputs).sort(), "a new procedure needs an input here")
  type Call = (input: unknown) => Promise<unknown>
  for (const name of procedures)
    for (const input of inputs[name]) {
      const answer = JSON.stringify(await (website as unknown as Record<string, Call>)[name](input))
      assert.doesNotMatch(answer, /t\.me|whatsapp\.com|raw\d/, `${name} never returns an invite link`)
      await assert.rejects((serviceWith("backend:tg:ingest") as unknown as Record<string, Call>)[name](input), {
        code: "FORBIDDEN",
      })
    }
  assert.match(JSON.stringify(await website.forContext({ context: { course } })), /https:\/\/polinet\.cc\/g\//)
  for (const wrong of ["leonardo", "didattica.3i", "'; DROP TABLE tg_groups"])
    await assert.rejects(website.forContext({ context: { course: wrong } }), { code: "BAD_REQUEST" })
  checked.push("every public procedure gives short URLs only")

  // --- A short URL is given only while it is known to lead to the current invite.
  const urlOf = async (id: number) =>
    (await forContext({ course: LEONARDO }))
      .flatMap((section) => (section.kind === "groups" ? section.groups : []))
      .find((group) => key(group) === `tg:${id}`)?.joinUrl
  const current = await urlOf(2)
  assert.ok(current)
  await connection`UPDATE tg_groups SET link = 'https://t.me/+other' WHERE telegram_id = 2`
  assert.equal(await urlOf(2), null, "a new invite that isn't pushed yet")
  await connection`UPDATE common_group_join_links SET synced_target = '' WHERE platform = 'tg' AND group_id = 2`
  assert.equal(await urlOf(2), null, "a push whose result isn't known")
  await connection`UPDATE common_group_join_links SET synced_target = 'https://t.me/+other'
    WHERE platform = 'tg' AND group_id = 2`
  assert.equal(await urlOf(2), current)
  checked.push("no short URL while it may lead to an old invite")

  // --- Failures name no context
  const failure = await recommendForContext(
    { context: { course: 530, campus: "secret-campus" } },
    { ...options, db: { execute: (() => Promise.reject(new Error("params: 530"))) as unknown as typeof DB.execute } }
  ).catch((error: Error & { cause?: unknown }) => error)
  assert.ok(failure instanceof Error)
  assert.deepEqual([failure.message, failure.cause], ["Cannot read the recommendations", undefined])
  checked.push("a failure carries no statement and no parameter")

  // --- Search over exam names
  const { createExamNames } = await import("@/groups/exam-names")
  const examNames = createExamNames()
  const titles = async (query: string, more: Partial<Parameters<typeof searchGroups>[0]> = {}, on = true) =>
    (
      await searchGroups(
        { query, limit: 20, includeHidden: false, platforms: ["tg", "wa"], ...more },
        { now, ...(on && { examNames }) }
      )
    ).map((group) => group.title)
  const calculus = ["Analisi 1 [Gestionale]", "Analisi 1 [Informatici]", "Analisi 1 ~ A-CM", "Analisi 1 ~ CN-Z"]
  assert.deepEqual(await titles("calculus 1", {}, false), [], "off by default")
  assert.deepEqual((await titles("calculus 1")).slice(0, 4).sort(), calculus)
  assert.equal((await titles("Calculus I")).at(-1), "Analisi copia", "no-reco last, and hidden groups never")
  assert.equal((await titles("calculus 1")).length, 5)
  assert.deepEqual(await titles("calculus 2"), [])
  assert.deepEqual(await titles("calculus"), await titles("calculus 1"))
  assert.deepEqual(await titles("technical drawing"), ["Disegno"], "the names of older years count")
  assert.deepEqual(await titles("optics"), ["Lab Ottica"])
  assert.deepEqual(await titles("optics", { requiredLabels: ["eng"] }), ["Lab Ottica"])
  assert.deepEqual(await titles("optics", { excludedLabels: ["eng"] }), [])
  assert.deepEqual(await titles("algorithms", { platforms: ["tg"] }), [], "the bot finds Telegram groups only")
  assert.ok((await titles("calculus 1", { includeHidden: true })).includes("Analisi chiuso"))
  assert.equal((await titles("economia"))[0], "Economia", "a title still comes first")
  for (const mode of ["live", "compare", "prepared"] as const) {
    const found = await searchGroups(
      { query: "calculus 1", limit: 20, includeHidden: false, platforms: ["tg", "wa"] },
      { now, examNames, serving: { mode, percent: 100 } }
    )
    assert.equal(found.length, 5, mode)
  }
  checked.push("search finds a group by its exam's Italian or English name")

  // --- A locked table makes search go on without exams, and leaves no statement waiting.
  const whileLocked = async <T>(table: string, work: () => Promise<T>) => {
    const locker = await connection.reserve()
    try {
      await locker.unsafe(`BEGIN; LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`)
      const started = performance.now()
      const result = await work()
      assert.ok(performance.now() - started < 5000, `${table}: search waits for a limited time`)
      const [{ waiting }] = await connection`SELECT count(*)::int AS waiting FROM pg_locks
        WHERE NOT granted AND relation = ${table}::regclass`
      assert.equal(waiting, 0, `${table}: nothing still waits`)
      return result
    } finally {
      await locker.unsafe("ROLLBACK")
      locker.release()
    }
  }
  assert.deepEqual(await whileLocked("tg_group_exam_links", () => titles("economia business")), [])
  assert.deepEqual(await whileLocked("tg_group_exam_links", () => titles("economia")), ["Economia"])
  const { queryTokens } = await import("@/groups/ranking")
  const unread = await whileLocked("polimi_exams", () => createExamNames().find(queryTokens("calculus")))
  assert.equal(unread.size, 0)
  assert.equal((await titles("calculus 1")).length, 5)
  checked.push("a slow exam lookup never holds a search")

  // --- One course page with 1,000 more groups and 5,000 links reads as much as a small one.
  const count = async (work: () => Promise<unknown>) => {
    statements = 0
    await work()
    return statements
  }
  const calls = [
    () => forContext({ course: LEONARDO }),
    () => related("tg", 7, { context: { course: LEONARDO } }),
    () => popular({ context: { course: LEONARDO } }),
  ]
  const before = [await count(calls[0]), await count(calls[1]), await count(calls[2])]
  await connection`INSERT INTO tg_groups (telegram_id, title, link)
    SELECT id, 'Gruppo ' || id, 'https://t.me/+raw' || id FROM generate_series(1000, 1999) AS ids(id)`
  await connection`INSERT INTO tg_group_exam_links (group_id, exam_code, source)
    SELECT id, lpad((100001 + n)::text, 6, '0'), 'matcher' FROM generate_series(1000, 1999) AS ids(id), generate_series(0, 4) n`
  const after = [await count(calls[0]), await count(calls[1]), await count(calls[2])]
  assert.deepEqual(after, before, "no statement for each group or exam")
  assert.ok(Math.max(...after) <= 5, JSON.stringify(after))
  checked.push("a fixed number of statements, however many groups and links")

  console.log(JSON.stringify({ checked }))
} finally {
  try {
    await Promise.all([closeBackend?.(), connection.close()])
  } finally {
    await admin.unsafe(`DROP DATABASE ${database} WITH (FORCE)`)
    await admin.close()
  }
}
