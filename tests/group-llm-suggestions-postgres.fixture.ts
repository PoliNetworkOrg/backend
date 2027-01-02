import assert from "node:assert/strict"
import { SQL } from "bun"
import type { Context } from "@/trpc"
import type { Answer, SuggestionModel } from "../scripts/group-suggestions/model"
import type { Question } from "../scripts/group-suggestions/questions"
import { migratedDb } from "./fixtures/migrated-db"

// A disposable database on the integration server, with the fixed test credentials used in CI. The model is a function
// of this file: nothing here has a network.
const config = { hostname: "127.0.0.1", port: Number(process.env.SEED_TEST_DB_PORT), username: "seed_test" }
const password = "seed_test"
const database = `group_llm_suggestions_test_${process.pid}`
const admin = new SQL({ ...config, password, database: "postgres" })
await admin.unsafe(`CREATE DATABASE ${database}`)
const connection = new SQL({ ...config, password, database })
const checked: string[] = []
let closeBackend: (() => Promise<void>) | undefined
try {
  const environment = {
    NODE_ENV: "test",
    DB_HOST: config.hostname,
    DB_PORT: String(config.port),
    DB_USER: config.username,
    DB_PASS: password,
    DB_NAME: database,
    ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    LOG_LEVEL: "silent",
  }
  Object.assign(process.env, environment)
  const { DB } = await migratedDb() // Applies every migration first.
  closeBackend = () => DB.$client.close()

  const { createTRPCRouter } = await import("@/trpc")
  const { runMatchers } = await import("@/groups/suggestion-run")
  const { describePass, describePlan, planPass, runPass } = await import("../scripts/group-suggestions/run")
  const { saveProposals } = await import("../scripts/group-suggestions/store")
  const { NO_DENYLIST, parseDenylist } = await import("../scripts/group-suggestions/title-filter")
  const router = createTRPCRouter({ groups: (await import("@/routers/groups")).groupsRouter })
  const editor = router.createCaller({
    auth: {
      kind: "token",
      actor: { kind: "user", sub: "usr_editor", client: "admin-dashboard", telegramId: null },
      scopes: new Set(["backend:admin"]),
    },
    access: {
      has: (_, permission) => ["admin:access", "groups:labels:write"].includes(permission),
      current: () => null,
      subjectBySub: () => undefined,
      subjectByTelegramId: () => undefined,
      status: () => ({ lastSyncAt: 1, fresh: true, generation: 1, subjects: 1 }),
    },
  } satisfies Context).groups

  // A made-up catalogue instead of the one the migrations load.
  for (const table of ["track_groups", "group_exams", "track_exams", "exam_groups", "tracks", "exams", "courses"])
    await connection.unsafe(`DELETE FROM polimi_${table}`)
  await connection`INSERT INTO polimi_courses (code, name, level, school, regulation, campuses, active, academic_year)
    VALUES (1, 'Ingegneria Informatica', 'bachelor', '3i', '96/23', ARRAY['Milano Leonardo'], true, 2026)`
  const exams: [string, string][] = [
    ["100001", "MEASUREMENT SYSTEMS FOR INDUSTRY 4.0"],
    ["100002", "ARCHITETTURA DEI CALCOLATORI E SISTEMI OPERATIVI"],
    ["100003", "ECONOMIA E ORGANIZZAZIONE AZIENDALE"],
    ["100004", "ECONOMIA E ORGANIZZAZIONE AZIENDALE"],
    ["100005", "FISICA TECNICA"],
    ["100006", "ALGORITMI E PRINCIPI DELL'INFORMATICA"],
  ]
  for (const [examCode, name] of exams)
    await connection`INSERT INTO polimi_exams (academic_year, exam_code, name_it, name_en)
      VALUES (2026, ${examCode}, ${name}, ${name})`
  const INFO = "didattica.3i.triennale.ingegneria-informatica-leonardo"
  const label = async (name: string) =>
    (await connection`INSERT INTO common_group_labels (label, created_by_sub) VALUES (${name}, 'test') RETURNING id`)[0]
      .id as number
  const info = await label(INFO)
  const extra = await label("extra")
  const leonardo = await label("leonardo")

  const tg = (id: number, title: string, hide = false) =>
    connection`INSERT INTO tg_groups (telegram_id, title, link, hide)
      VALUES (${id}, ${title}, ${`https://t.me/+secret${id}`}, ${hide})`
  const tag = (groupId: number, labelId: number) =>
    connection`INSERT INTO tg_group_label_relations (group_id, label_id) VALUES (${groupId}, ${labelId})`
  await tg(7001, "Measurement Systems for Industry 5.0")
  await tag(7001, leonardo)
  await tg(7002, "Economia PJ-ZZZ")
  await tg(7003, "AXO (ACSO)")
  await tg(7004, "Studenti di informatica 1")
  await connection`INSERT INTO wa_groups (group_id, title, link) OVERRIDING SYSTEM VALUE
    VALUES (7001, 'Economia organizzazione 1', 'https://chat.whatsapp.com/secret')`
  // Not to ask about: names, hidden, extra, labelled, linked, junk and a sure match.
  await tg(7010, "Economia Mario Rossi")
  await tg(7011, "Economia prof. Fisica")
  await tg(7012, "Economia aziendale", true)
  await tg(7013, "Algoritmi")
  await tag(7013, extra)
  await tg(7014, "Informatica Leonardo gruppo")
  await tag(7014, info)
  await tg(7015, "Principi")
  await connection`INSERT INTO tg_group_exam_links (group_id, exam_code, source, created_by_sub)
    VALUES (7015, '100006', 'manual', 'usr_a')`
  await tg(7016, "[Gruppo chiuso] Economia")
  await tg(7017, "Fisica Tecnica")
  await tg(7018, "Organizzazione")

  type Row = Record<string, unknown>
  const queue = async (source = "llm"): Promise<Row[]> => [
    ...(await connection`SELECT id, kind, platform, group_id::int AS "groupId", value, course_code AS "courseCode",
        confidence, status, reason FROM common_group_suggestions WHERE source = ${source}
      ORDER BY platform, group_id, kind, value`),
  ]
  const brief = (rows: Row[]) => rows.map((row) => [row.platform, row.groupId, row.value, row.status])
  const DENY = parseDenylist("tg:7018")

  /** Answers by title, and keeps what it was asked. */
  const scripted = (answers: Record<string, Partial<Answer>>, meanwhile?: () => Promise<unknown>) => {
    const asked: Question[] = []
    const model: SuggestionModel = {
      provider: "fake",
      model: "scripted",
      payload: () => null,
      async ask(questions) {
        asked.push(...questions)
        await meanwhile?.()
        return {
          usage: { inputTokens: 100, outputTokens: 10 },
          answers: questions.map(({ group }, position) => ({
            id: position + 1,
            kind: "none" as const,
            value: "",
            confidence: "medium" as const,
            reason: "Test",
            ...answers[group.title],
          })),
        }
      },
    }
    return { model, asked }
  }
  const pass = async (model: SuggestionModel, dryRun: boolean, denylist = DENY) => {
    const plan = await planPass(DB, denylist)
    return { plan, result: await runPass({ db: DB, plan, model, denylist, dryRun }) }
  }
  const titles = (questions: Question[]) => questions.map(({ group }) => `${group.platform} ${group.title}`).sort()

  // As a run by hand, after the night's: sure matches wait here instead of becoming links.
  await runMatchers({ autoAccept: false, autoLabel: false })

  const answers = {
    "Measurement Systems for Industry 5.0": { kind: "exam", value: "100001", confidence: "high" },
    "Economia PJ-ZZZ": { kind: "exam", value: "100003" },
    "AXO (ACSO)": { kind: "exam", value: "100002" },
    "Studenti di informatica 1": { kind: "label", value: INFO },
    // A code of the catalogue that isn't one of its candidates.
    "Economia organizzazione 1": { kind: "exam", value: "100002" },
  } as const
  const OPEN = [
    "tg AXO (ACSO)",
    "tg Economia PJ-ZZZ",
    "tg Measurement Systems for Industry 5.0",
    "tg Studenti di informatica 1",
    "wa Economia organizzazione 1",
  ]
  const before = [await queue("matcher"), await queue()]
  const trial = scripted(answers)
  const dry = await pass(trial.model, true)
  assert.deepEqual(titles(trial.asked), OPEN)
  assert.deepEqual(dry.plan.state.skipped.map(({ groupId, reason }) => [groupId, reason]).sort(), [
    [7010, "unknown-word"],
    [7011, "contact"],
    [7018, "denylist"],
  ])
  checked.push("only the groups that nothing has placed are asked about, and never one whose title may be a name")

  const find = (title: string) => trial.asked.find(({ group }) => group.title === title)
  assert.equal(find("Measurement Systems for Industry 5.0")?.exams[0].value, "100001")
  assert.deepEqual(find("AXO (ACSO)")?.exams[0].codes, [{ examCode: "100002", courseCodes: [] }])
  assert.deepEqual(
    find("Economia PJ-ZZZ")?.exams[0].codes.map(({ examCode }) => examCode),
    ["100003", "100004"]
  )
  assert.deepEqual(find("Studenti di informatica 1")?.labels, [
    { value: INFO, course: "Ingegneria Informatica", courseCode: 1 },
  ])
  checked.push("the shortlist has the closest exams and course labels, and what an acronym stands for")

  assert.deepEqual([await queue("matcher"), await queue()], before)
  const report = describePass(dry.plan, trial.model, dry.result)
  assert.match(report, /dry run, nothing written/)
  assert.match(report, /- Tokens: 100 in, 10 out/)
  assert.match(report, /invalid, dropped: 1/)
  assert.match(
    report,
    /\| Economia PJ-ZZZ \| ECONOMIA E ORGANIZZAZIONE AZIENDALE \| 100003, 100004 \| medium \| `Test` \| new \|/
  )
  // The report goes on GitHub: no skipped title, no id and no link.
  assert.doesNotMatch(report, /Rossi|prof|70\d\d|secret/)
  assert.match(describePlan(dry.plan, { ids: true }), /tg:7010/)
  checked.push("a dry run reports and writes nothing")

  // The matchers had the same idea about the acronym, less sure of it: that one waits already.
  const { result: written } = await pass(scripted(answers).model, false)
  assert.deepEqual(
    written.sorted.waiting.map(({ value }) => value),
    ["100002"]
  )
  assert.deepEqual(brief(await queue()), [
    ["tg", 7001, "100001", "pending"],
    ["tg", 7002, "100003", "pending"],
    ["tg", 7002, "100004", "pending"],
    ["tg", 7004, INFO, "pending"],
  ])
  assert.deepEqual(
    (await queue()).map((row) => [row.kind, row.courseCode, row.confidence]),
    [
      ["exam", null, "high"],
      ["exam", null, "medium"],
      ["exam", null, "medium"],
      ["label", 1, "medium"],
    ]
  )
  assert.equal((await connection`SELECT count(*)::int AS n FROM tg_group_exam_links WHERE source = 'llm'`)[0].n, 0)
  checked.push("a run leaves the answers pending, and never the same suggestion twice or an invalid one")

  // The next run asks only about what is still open, and the nightly matchers leave these suggestions alone.
  await runMatchers({ autoAccept: false, autoLabel: false })
  assert.equal((await queue()).length, 4)
  const second = scripted({})
  await pass(second.model, false)
  assert.deepEqual(titles(second.asked), ["tg AXO (ACSO)", "wa Economia organizzazione 1"])
  checked.push("a group with an answer in the queue isn't asked about again")

  const idOf = async (groupId: number, value: string) =>
    (await queue()).find((row) => row.groupId === groupId && row.value === value)?.id as number
  await editor.suggestions.accept({ id: await idOf(7001, "100001") })
  await editor.suggestions.accept({ id: await idOf(7004, INFO) })
  assert.deepEqual(
    [...(await connection`SELECT source, created_by_sub AS by FROM tg_group_exam_links WHERE group_id = 7001`)].map(
      (row) => ({ ...row })
    ),
    [{ source: "llm", by: "usr_editor" }]
  )
  checked.push("a person accepts them like any other suggestion")

  // What a person refused is not a candidate any more, for that group only.
  await editor.suggestions.reject({ id: await idOf(7002, "100003") })
  await editor.suggestions.reject({ id: await idOf(7002, "100004") })
  // While the model thinks: a new title, a person's link, and an exam that the next catalogue doesn't have.
  await tg(7020, "Algoritmi principi 1")
  await tg(7021, "Calcolatori sistemi 1")
  const third = scripted(
    {
      "Algoritmi principi 1": { kind: "exam", value: "100006" },
      "Calcolatori sistemi 1": { kind: "exam", value: "100002" },
      "Economia organizzazione 1": { kind: "exam", value: "100003" },
    },
    async () => {
      await connection`UPDATE tg_groups SET title = 'Altro' WHERE telegram_id = 7020`
      await connection`INSERT INTO tg_group_exam_links (group_id, exam_code, source, created_by_sub)
        VALUES (7021, '100005', 'manual', 'usr_a')`
      await connection`DELETE FROM polimi_exams WHERE exam_code = '100004'`
    }
  )
  const { result: raced } = await pass(third.model, false)
  // Group 7002 has nothing left to choose from.
  assert.deepEqual(
    third.asked
      .filter(({ exams: offered }) => offered.some(({ value }) => value === "100003"))
      .map(({ group }) => group.title),
    ["Economia organizzazione 1"]
  )
  assert.ok(!third.asked.some(({ group }) => group.groupId === 7002))
  assert.deepEqual(raced.sorted.stale.map(({ value }) => value).sort(), ["100002", "100004", "100006"])
  assert.deepEqual(brief((await queue()).filter((row) => row.status === "pending")), [
    ["wa", 7001, "100003", "pending"],
  ])
  checked.push("a refused exam isn't offered again, and answers about what changed meanwhile are not written")

  // The same checks in a dry run, and for an exam that is still there but that the course doesn't list any more.
  await tg(7022, "Fisica tecnica [Informatica]")
  await connection`INSERT INTO polimi_tracks (academic_year, course_code, track_code, name)
    VALUES (2026, 1, 'AAA', 'Test')`
  await connection`INSERT INTO polimi_track_exams
      (academic_year, course_code, track_code, study_year, exam_code, cfu, position, optional)
    VALUES (2026, 1, 'AAA', 1, '100005', 10, 1, false)`
  const unlisting = scripted(
    {
      "Fisica tecnica [Informatica]": {
        kind: "exam",
        value: "100005",
        reason: "See [this](https://example.com) @someone `x`",
      },
    },
    () => connection`DELETE FROM polimi_track_exams WHERE exam_code = '100005'`
  )
  const unlisted = await pass(unlisting.model, true)
  assert.deepEqual(
    unlisted.result.sorted.stale.map(({ value, courseCode }) => [value, courseCode]),
    [["100005", 1]]
  )
  const quoted = describePass(unlisted.plan, unlisting.model, unlisted.result)
  assert.ok(quoted.includes("| `See [this](https://example.com) @someone 'x'` | out of date |"), quoted)
  checked.push("a dry run checks again too, and what the model writes can't link or mention anybody")

  // More rows than one statement can have, at eight parameters each.
  const [target] = (await planPass(DB, DENY)).state.groups
  const proposal = { kind: "exam", value: "100005", courseCode: null, name: "", confidence: "low", reason: "" } as const
  const many = Array.from({ length: 9000 }, () => ({ ...proposal, group: target }))
  const queued = (await queue()).length
  assert.equal((await saveProposals(DB, many, DENY)).fresh.length, 9000)
  assert.equal((await queue()).length, queued + 1)
  checked.push("a large run is written in batches")

  // The script itself, without a key and with the fake model.
  const script = async (args: string[], env: Record<string, string> = {}) => {
    const child = Bun.spawn(["bun", "--no-env-file", "scripts/group-suggestions/llm.ts", ...args], {
      env: { PATH: process.env.PATH ?? "", ...environment, ...env },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
    return { stdout, stderr, code: await child.exited }
  }
  const total = async () => (await connection`SELECT count(*)::int AS n FROM common_group_suggestions`)[0].n
  const rows = await total()
  const shown = await script(["--print-payload"], { GROUPS_LLM_MODEL: "test-model" })
  assert.equal(shown.code, 0, shown.stderr)
  const { requests } = await planPass(DB, NO_DENYLIST)
  const payload = JSON.parse(shown.stdout)
  assert.deepEqual([payload.length, payload[0].model], [requests.length, "test-model"])
  assert.doesNotMatch(shown.stdout, /Rossi|70\d\d|secret/)
  const fake = await script(["--dry-run"], { GROUPS_LLM_PROVIDER: "fake" })
  assert.deepEqual([fake.code, fake.stdout.startsWith("# Group suggestions")], [0, true], fake.stderr)
  for (const [args, message] of [
    [[], "Set GROUPS_LLM_MODEL"],
    [["--dry-run", "--print-payload"], "Choose"],
    [["--dry"], "Unknown option"],
  ] as const) {
    const refused = await script([...args])
    assert.deepEqual([refused.code, refused.stdout, refused.stderr.includes(message)], [1, "", true], refused.stderr)
  }
  assert.equal(await total(), rows)
  checked.push("the script shows the payload without a key, and only a real model can write")

  console.log(JSON.stringify({ checked }))
} finally {
  await closeBackend?.()
  await connection.close()
  await admin.unsafe(`DROP DATABASE ${database} WITH (FORCE)`)
  await admin.close()
}
