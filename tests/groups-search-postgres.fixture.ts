import assert from "node:assert/strict"
import { SQL } from "bun"
import type { Context } from "@/trpc"
import { migratedDb } from "./fixtures/migrated-db"

// A disposable database on the integration server, with the fixed test credentials used in CI.
const config = { hostname: "127.0.0.1", port: Number(process.env.SEED_TEST_DB_PORT), username: "seed_test" }
const password = "seed_test"
const database = `groups_search_test_${process.pid}`
const admin = new SQL({ ...config, password, database: "postgres" })
await admin.unsafe(`CREATE DATABASE ${database}`)
const connection = new SQL({ ...config, password, database })
const checked: string[] = []
/** Set by the test, which runs everything with and without click signals and exam names. */
const withClicks = process.env.SIGNALS === "on"
const withExamNames = withClicks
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
  })
  const { DB, SCHEMA } = await migratedDb() // Applies every migration first, the search one included.
  closeBackend = () => DB.$client.close()
  const { switches } = await import("@/switches")
  const changed = { changedBy: "usr_ada", changedAt: new Date() }
  await DB.insert(SCHEMA.COMMON.switches).values([
    { name: "groups-click-signals", on: withClicks, ...changed },
    { name: "groups-exam-name-search", on: withExamNames, ...changed },
  ])
  await switches.refresh()
  const { searchGroups } = await import("@/groups/search")

  // Synthetic groups modelled on the patterns of real titles: cohorts with their years written in several ways, exam
  // groups with sections, an English course, junk, duplicates across platforms, and a Telegram id equal to a WhatsApp one.
  const COURSE = "didattica.ing-ind-inf.lt.ingegneria-informatica"
  const CREMONA = "didattica.ing-ind-inf.lt.ingegneria-informatica-cremona"
  const GESTIONALE = "didattica.ing-ind-inf.lt.ingegneria-gestionale"
  const labels = [
    `${COURSE}.26-27`,
    `${COURSE}.25-26`,
    `${COURSE}.24-25`,
    `${CREMONA}.26-27`,
    "didattica.ing-ind-inf.lm.computer-science-and-engineering.26-27",
    "didattica.ing-ind-inf.lt.ingegneria-matematica.26-27",
    GESTIONALE,
    "leonardo",
    "cremona",
    "ita",
    "eng",
    "no-reco",
  ]
  await connection`INSERT INTO common_group_labels ${connection(labels.map((label) => ({ label, created_by_sub: "groups-search-fixture" })))}`
  const tg: [id: number, title: string, tag: string | null, hide?: boolean][] = [
    [-1001, "Ingegneria Informatica 2026/2027", "IngInf2627"],
    [-1002, "Ingegneria Informatica 25/26", null],
    [-1003, "Ingegneria Informatica 24/25", null],
    [-1004, "Ingegneria Informatica 2023-24", null],
    [-1005, "Ingegneria Informatica 22/23", null],
    [-1006, "Ingegneria Informatica - Cremona 26/27", null],
    [-1007, "Ingegneria Informatica", "PoliIngInf"],
    [-1008, "Fondamenti di Informatica", null],
    [-1009, "Informatica A", null],
    [-1010, "Informatica B", null],
    [-1011, "Ingegneria Informatica (duplicated)", null],
    [-1012, "Ingegneria Informatica 26/27 [OLD]", null, true],
    [-1013, "TEST BOT TS", null, true],
    [-1014, "Computer Science and Engineering 26/27", "CSE_polimi"],
    [-1020, "Basi di Dati - Sez. A-L", null],
    [-1021, "Basi di Dati - Sez. M-Z", null],
    [-1022, "Basi di Dati (Sezione Cremona)", null],
    [-1023, "Basi di Dati 2", null],
    [-1024, "Basi di Dati 2024/2025", null],
    [-1025, "Sistemi Informativi e Basi di Dati", null],
    [-1026, "Big Data e Basi di Conoscenza", null],
    [-1030, "Analisi Matematica 1 - Sez. A-K", null],
    [-1031, "Analisi Matematica 1 - Sez. L-Z", null],
    [-1032, "Analisi I", null],
    [-1033, "Analisi Matematica 2", null],
    [-1034, "Analisi 2 [2025/2026]", null],
    [-1035, "Analisi e Geometria 1", null],
    [-1036, "Analisi Matematica 1 2021/22", null],
    [-1037, "Ingegneria Informatica 2026/2027", null],
    [-1040, "Ingegneria Aerospaziale – Città Studi", null],
    [-1043, "Lab Süd – Prof. Groß", null],
    [-1044, "Studio Ægis", null],
    [-1045, "Aegis laboratorio", null],
    [-1046, "Tutorato C", null],
    [-1050, "Fisica 26/27", null],
    [-1051, "Fisica - Sez. B 26/27", null],
    [-1052, "Fisica - Sez. A 2020/2021", null],
    [-1053, "Fisica Tecnica", null],
    [-1041, "Gruppo Ufficiale", "PoliMeccanica"],
    [-1042, "Matricole 26/27", null],
    [1, "Overwatch [use the other group]", null],
  ]
  await connection`INSERT INTO tg_groups ${connection(
    tg.map(([telegram_id, title, tag, hide]) => ({
      telegram_id,
      title,
      tag,
      hide: hide ?? false,
      link: `https://t.me/+groups_search_${String(telegram_id).replace("-", "m")}`,
    }))
  )}`
  const wa: [id: number, title: string][] = [
    [1, "Ingegneria Informatica 2026/2027"],
    [2, "Basi di Dati"],
    [3, "Fisica 26/27"],
  ]
  for (const [id, title] of wa)
    await connection`INSERT INTO wa_groups (group_id, title, link) OVERRIDING SYSTEM VALUE
      VALUES (${id}, ${title}, ${`https://chat.whatsapp.com/GROUPSSEARCH${id}`})`
  const label = async (platform: "tg" | "wa", groupId: number, ...names: string[]) => {
    for (const name of names)
      await connection.unsafe(
        `INSERT INTO ${platform}_group_label_relations (group_id, label_id)
         SELECT $1, id FROM common_group_labels WHERE label = $2`,
        [groupId, name]
      )
  }
  await label("tg", -1001, `${COURSE}.26-27`, "leonardo")
  await label("tg", -1002, `${COURSE}.25-26`)
  await label("tg", -1003, `${COURSE}.24-25`)
  await label("tg", -1006, `${CREMONA}.26-27`, "cremona")
  await label("tg", -1011, "no-reco")
  // A no-reco copy with the same title as the top informatica group.
  await label("tg", -1037, "no-reco")
  // With the Gestionale course in the context these score apart from their family, so only the clustering keeps
  // families and duplicates together.
  await label("tg", -1021, GESTIONALE)
  await label("tg", -1025, GESTIONALE)
  await label("tg", -1051, GESTIONALE)
  await label("wa", 3, GESTIONALE)
  await label("tg", -1014, "didattica.ing-ind-inf.lm.computer-science-and-engineering.26-27", "eng")
  await label("tg", -1042, "didattica.ing-ind-inf.lt.ingegneria-matematica.26-27")
  // The Telegram group with id 1 is junk; the WhatsApp group with the same id is not.
  await label("tg", 1, "no-reco")
  await label("wa", 1, `${COURSE}.26-27`, "leonardo", "ita")

  // Exam links stored either way, to exams of the catalogue the migrations load, and ignored when off.
  const exam = async (platform: "tg" | "wa", groupId: number, nameIt: string) => {
    const linked = await connection.unsafe(
      `INSERT INTO ${platform}_group_exam_links (group_id, exam_code, source)
       SELECT DISTINCT $1::bigint, exam_code, 'matcher' FROM polimi_exams WHERE name_it = $2 RETURNING 1`,
      [groupId, nameIt]
    )
    assert.ok(linked.length > 0, `the catalogue has ${nameIt}`)
  }
  for (const id of [-1030, -1031, -1032]) await exam("tg", id, "ANALISI MATEMATICA 1")
  await exam("tg", -1033, "ANALISI MATEMATICA 2")
  await exam("tg", -1035, "ANALISI E GEOMETRIA 1")
  await exam("tg", -1008, "FONDAMENTI DI INFORMATICA")
  await exam("wa", 2, "BASI DI DATI")

  // Clicks stored either way, and ignored when off. The more, the further down a group should be: past cohorts, no-reco
  // copies and other sections get far more than the group each golden query puts first.
  await connection`INSERT INTO common_group_signals_daily (platform, group_id, day, clicks)
    SELECT 'tg', telegram_id, (now() AT TIME ZONE 'Europe/Rome')::date - n, 1 + abs(telegram_id) % 50
    FROM tg_groups, generate_series(1, 40) n WHERE telegram_id NOT IN (-1001, -1006)`

  // The 2026/2027 academic year, whatever the date the tests run.
  const now = new Date("2026-12-11T12:00:00Z")
  const search = (query?: string, extra: Partial<Parameters<typeof searchGroups>[0]> = {}) =>
    searchGroups({ query, limit: 20, includeHidden: false, platforms: ["tg", "wa"], ...extra }, { now })
  const titles = async (query: string, extra: Partial<Parameters<typeof searchGroups>[0]> = {}) =>
    (await search(query, extra)).map((group) => group.title)
  const key = (group: { type: string; id: number }) => `${group.type}:${group.id}`

  // Golden queries
  const informatica = await search("informatica")
  assert.deepEqual(
    informatica.slice(0, 3).map(key).sort(),
    ["tg:-1001", "tg:-1006", "wa:1"],
    JSON.stringify(informatica.map((g) => [g.title, g.score.total]))
  )
  assert.equal(
    informatica.findIndex((group) => key(group) === "wa:1") - 1,
    informatica.findIndex((g) => g.id === -1001)
  )
  const pastCohorts = ["Ingegneria Informatica 25/26", "Ingegneria Informatica 24/25", "Ingegneria Informatica 2023-24"]
  const informaticaTitles = informatica.map((group) => group.title)
  assert.deepEqual(
    informaticaTitles.filter((title) => [...pastCohorts, "Ingegneria Informatica 22/23"].includes(title)),
    [...pastCohorts, "Ingegneria Informatica 22/23"],
    "older cohorts come later, the older the lower"
  )
  assert.ok(
    informaticaTitles.indexOf("Ingegneria Informatica") < informaticaTitles.indexOf(pastCohorts[0]),
    "the course group without a year comes before past cohorts"
  )
  assert.equal(informaticaTitles.at(-1), "Ingegneria Informatica (duplicated)", "no-reco comes last")
  // A no-reco copy with the top group's title is demoted, not pulled up next to it.
  const copy = informatica.findIndex((group) => key(group) === "tg:-1037")
  assert.ok(
    copy > 3 && informatica.slice(0, copy).every((group) => group.score.total >= informatica[copy].score.total),
    `no-reco copy demoted: ${JSON.stringify(informatica.map((g) => [key(g), g.score.total]))}`
  )
  assert.ok(!informaticaTitles.includes("Ingegneria Informatica 26/27 [OLD]"), "hidden groups are left out")
  assert.ok(!informaticaTitles.includes("Computer Science and Engineering 26/27"))
  checked.push("informatica: the current cohort's course groups first, past cohorts after, no-reco last")

  const basi = await titles("basi di dati")
  const sections = ["Basi di Dati - Sez. A-L", "Basi di Dati - Sez. M-Z", "Basi di Dati (Sezione Cremona)"]
  assert.equal(basi[0], "Basi di Dati", JSON.stringify(basi))
  const at = sections.map((title) => basi.indexOf(title)).sort((a, b) => a - b)
  assert.ok(at[0] > 0, JSON.stringify(basi))
  assert.deepEqual(at, [at[0], at[0] + 1, at[0] + 2], `sections together: ${JSON.stringify(basi)}`)
  assert.ok(basi.includes("Basi di Dati 2") && basi.includes("Sistemi Informativi e Basi di Dati"))
  assert.ok(!basi.includes("Big Data e Basi di Conoscenza"), "every word other than stop words is needed")
  assert.deepEqual((await titles("dati basi")).sort(), [...basi].sort())
  // Sez. M-Z is boosted above the exact title and Sistemi Informativi in between: the family still stays together.
  const gestionale = await titles("basi di dati", { context: { course: GESTIONALE } })
  assert.deepEqual(gestionale.slice(0, 2), ["Basi di Dati - Sez. M-Z", "Basi di Dati"], JSON.stringify(gestionale))
  assert.deepEqual(
    gestionale.slice(2, 4).sort(),
    ["Basi di Dati (Sezione Cremona)", "Basi di Dati - Sez. A-L"],
    `the family stays together: ${JSON.stringify(gestionale)}`
  )
  assert.equal(gestionale[4], "Sistemi Informativi e Basi di Dati", JSON.stringify(gestionale))
  checked.push("basi di dati: the exact title, then its sections together, word order free")

  const analisi = await titles("analisi 1")
  assert.ok(analisi.length >= 5, JSON.stringify(analisi))
  assert.ok(
    analisi.every((title) => !/Analisi (Matematica )?2/.test(title)),
    `no Analisi 2: ${JSON.stringify(analisi)}`
  )
  assert.equal(analisi[0], "Analisi I", "the words in sequence, with the Roman numeral")
  const sectionA = analisi.indexOf("Analisi Matematica 1 - Sez. A-K")
  const sectionL = analisi.indexOf("Analisi Matematica 1 - Sez. L-Z")
  // Together either way; which of two equal matches comes first is for the clicks to say, and L-Z has more.
  assert.equal(sectionL - sectionA, withClicks ? -1 : 1, JSON.stringify(analisi))
  assert.equal(analisi.at(-1), "Analisi Matematica 1 2021/22", "the old cohort comes last")
  assert.deepEqual(await titles("analisi I"), analisi)
  checked.push("analisi 1: Analisi 1 and Analisi I, never Analisi 2")

  // A past cohort's section isn't pulled up next to the current one; a duplicate across platforms is.
  const fisica = await search("fisica", { context: { course: GESTIONALE } })
  const fisicaScores = JSON.stringify(fisica.map((g) => [key(g), g.title, g.score.total]))
  assert.deepEqual(fisica.slice(0, 3).map(key), ["wa:3", "tg:-1050", "tg:-1051"], fisicaScores)
  assert.deepEqual(fisica.slice(-2).map(key), ["tg:-1053", "tg:-1052"], fisicaScores)
  checked.push("fisica: duplicates together across platforms, a past cohort's section not pulled up")

  // Matching
  assert.deepEqual(await titles("citta studi"), ["Ingegneria Aerospaziale – Città Studi"])
  assert.deepEqual(await titles("CITTÀ"), ["Ingegneria Aerospaziale – Città Studi"])
  for (const spelling of ["Groß", "gross", "Süd", "sud"])
    assert.deepEqual(await titles(spelling), ["Lab Süd – Prof. Groß"], spelling)
  for (const spelling of ["Ægis", "aegis"]) {
    const matches = await search(spelling, { limit: 2 })
    assert.deepEqual(
      matches.map((group) => [group.title, group.score.text]),
      [
        ["Aegis laboratorio", 88],
        ["Studio Ægis", 85],
      ],
      spelling
    )
  }
  assert.deepEqual(await titles("meccanica"), ["Gruppo Ufficiale"], "the tag's words count")
  assert.deepEqual(await titles("ingegneria matematica"), ["Matricole 26/27"], "the label's words count")
  assert.deepEqual(await titles("cse"), ["Computer Science and Engineering 26/27"])
  assert.match((await titles("informatca"))[0], /Informatica.*26\/27$/, "a typo is forgiven")
  assert.deepEqual(await titles("informatica ingegneria").then((t) => t.slice(0, 3)), informaticaTitles.slice(0, 3))
  assert.deepEqual(await titles("zzzz"), [])
  for (const symbols of ["???", "@", "-", "©"]) assert.deepEqual(await titles(symbols), [], `nothing for ${symbols}`)
  checked.push("accents, the tag, labels, typos and word order")

  // The English name of a linked exam finds its groups, and never the next course's.
  assert.deepEqual(await titles("calculus 1"), withExamNames ? ["Analisi e Geometria 1"] : [])
  assert.deepEqual(
    (await titles("mathematical analysis 1")).sort(),
    withExamNames ? ["Analisi I", "Analisi Matematica 1 - Sez. A-K", "Analisi Matematica 1 - Sez. L-Z"] : []
  )
  checked.push("calculus 1: the groups linked to that exam, when the switch is on")

  // Ids collide across platforms: each group keeps its own labels.
  const ones = await search("", { limit: 100 })
  const tgOne = ones.find((group) => key(group) === "tg:1")
  const waOne = ones.find((group) => key(group) === "wa:1")
  assert.deepEqual(tgOne?.labels, ["no-reco"])
  assert.deepEqual(waOne?.labels, [`${COURSE}.26-27`, "ita", "leonardo"])
  assert.equal(ones.at(-1)?.title, tgOne?.title, "only the Telegram group 1 is demoted")
  assert.equal((await search("", { platforms: ["tg"], limit: 100 })).filter((group) => group.type === "wa").length, 0)
  checked.push("Telegram and WhatsApp groups with the same id keep their own labels")

  // Context: a course and a campus boost their groups.
  const cremona = await search("informatica", { context: { course: CREMONA } })
  assert.equal(cremona[0].title, "Ingegneria Informatica - Cremona 26/27")
  assert.equal((await search("informatica", { context: { campus: "cremona" } }))[0].id, -1006)
  assert.equal((await search("informatica", { context: { language: "it" } }))[0].type, "wa")
  checked.push("the context boosts the course, the campus and the language")

  // Labels filters
  assert.deepEqual(
    (await search("", { requiredLabels: [`${COURSE}.26-27`] })).map(key),
    ["tg:-1001", "wa:1"],
    "duplicates are listed together"
  )
  assert.ok(
    !(await search("informatica", { excludedLabels: ["no-reco"] })).some((group) => group.labels.includes("no-reco"))
  )
  assert.ok((await search("informatica", { includeHidden: true })).some((group) => group.id === -1012))
  checked.push("required and excluded labels, hidden groups on request")

  // The procedures keep their shapes.
  const context = (permissions: string[]): Context => ({
    auth: {
      kind: "token",
      actor: { kind: "user", sub: "groups-admin", client: "admin", telegramId: null },
      scopes: new Set(["backend:admin"]),
    },
    access: {
      has: (_, permission) => permissions.includes(permission),
      current: () => null,
      subjectBySub: () => undefined,
      subjectByTelegramId: () => undefined,
      status: () => ({ lastSyncAt: 1, fresh: true, generation: 1, subjects: 1 }),
    },
  })
  // The website's procedure; the bot's (`tg.groups.search`) imports the socket server, so tests/idp-router.test.ts covers
  // its shape, and the module is called here for the Telegram-only search.
  const { search: groupsSearch } = await import("@/routers/groups/search")
  const website = groupsSearch.createCaller({
    auth: { kind: "token", actor: { kind: "service", client: "website" }, scopes: new Set(["backend:public:read"]) },
  })
  const dashboard = groupsSearch.createCaller(context(["admin:access", "tg:groups:manage"]))

  const site = await website.search({ query: "informatica", limit: 20, showHidden: true })
  assert.equal(site.count, site.groups.length)
  assert.ok(site.count > 3 && site.count <= 20)
  for (const { badges, ...group } of site.groups) {
    assert.deepEqual(Object.keys(group).sort(), ["hide", "joinUrl", "labels", "link", "telegramId", "title", "type"])
    // The mark only, when on; never the clicks or the score.
    const popular = withClicks && group.telegramId < -1001 && group.telegramId !== -1006
    assert.deepEqual(badges, popular && !group.labels.includes("no-reco") ? ["popular"] : undefined, group.title)
  }
  assert.equal(
    site.groups.some((group) => "badges" in group),
    withClicks
  )
  assert.ok(site.groups.every((group) => !group.hide))
  assert.deepEqual(site.groups.find((group) => group.telegramId === -1001)?.labels, [`${COURSE}.26-27`, "leonardo"])
  assert.equal((await website.search({ query: "informatica" })).count, 6, "the default limit")
  await assert.rejects(website.search({ query: "informatica", limit: 21 }), { code: "BAD_REQUEST" })
  const hidden = await dashboard.search({ query: "informatica", limit: 20, showHidden: true })
  assert.ok(hidden.groups.some((group) => group.hide))
  assert.ok(!(await dashboard.search({ query: "informatica", limit: 20 })).groups.some((group) => group.hide))
  const fullContext = { course: CREMONA, campus: "cremona", language: "it" as const }
  assert.equal((await website.search({ query: "informatica", context: fullContext })).groups[0].telegramId, -1006)
  await assert.rejects(website.search({ query: "informatica", context: { language: "de" as "it" } }), {
    code: "BAD_REQUEST",
  })

  const bot = await search("informatica", { platforms: ["tg"], limit: 9 })
  assert.equal(bot.length, 9)
  assert.ok(bot.every((group) => group.type === "tg"))
  assert.equal(bot.find((group) => group.id === -1001)?.tag, "IngInf2627")
  checked.push("both procedures keep their shapes, limits and hidden-group rules")

  await connection`INSERT INTO tg_groups (telegram_id, title, link, hide)
    SELECT id, 'Gruppo archivio ' || id, 'https://t.me/+groups_search_' || id, false
    FROM generate_series(10000, 12000) AS ids(id)`
  await connection`INSERT INTO wa_groups (group_id, title, link) OVERRIDING SYSTEM VALUE
    VALUES (4, 'Tutorato 26/27', 'https://chat.whatsapp.com/GROUPSSEARCH4')`
  await label("wa", 4, GESTIONALE, "cremona")
  const top = await search(undefined, { limit: 1, context: { campus: "cremona", course: GESTIONALE } })
  assert.deepEqual(top.map(key), ["wa:4"], "even with over 2,000 matches, the best group wins")
  checked.push("all candidates contribute to the ranking before the result limit")

  console.log(JSON.stringify({ checked }))
} finally {
  try {
    await Promise.all([closeBackend?.(), connection.close()])
  } finally {
    await admin.unsafe(`DROP DATABASE ${database} WITH (FORCE)`)
    await admin.close()
  }
}
