import assert from "node:assert/strict"
import { SQL } from "bun"
import type { SQL as Query } from "drizzle-orm"
import type { GroupSignals } from "@/groups/ranking"
import type { Context } from "@/trpc"

// The bot's router imports the WebSocket server for leaveChat, which would start the whole backend: search does not use it.
Bun.plugin({
  name: "no-server",
  setup: (build) => {
    build.module("@/server", () => ({ loader: "object", exports: { WSS: {} } }))
  },
})

// A disposable database on the integration server, with the fixed test credentials used in CI.
const config = { hostname: "127.0.0.1", port: Number(process.env.SEED_TEST_DB_PORT), username: "seed_test" }
const password = "seed_test"
const database = `group_search_serving_${process.pid}`
const admin = new SQL({ ...config, password, database: "postgres" })
await admin.unsafe(`CREATE DATABASE ${database}`)
const connection = new SQL({ ...config, password, database })
const checked: string[] = []
let closeBackend: (() => Promise<void>) | undefined
try {
  Object.assign(process.env, {
    NODE_ENV: "test",
    LOG_LEVEL: "silent",
    DB_HOST: config.hostname,
    DB_PORT: String(config.port),
    DB_USER: config.username,
    DB_PASS: password,
    DB_NAME: database,
    ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    // The procedures below read the switches: every eligible search is served from the prepared text when ready.
    GROUP_SEARCH_MODE: "prepared",
    GROUP_SEARCH_PERCENT: "100",
  })
  const { DB } = await import("@/db") // Applies every migration.
  closeBackend = () => DB.$client.close()
  const { sql } = await import("drizzle-orm")
  const { searchGroups } = await import("@/groups/search")
  const { DERIVED_LIMIT, PENDING_LIMIT, groupSearchStatus, preparedSearchState, resetPreparedSearch, sqlState } =
    await import("@/groups/prepared-search")
  const { GROUP_SEARCH_FORMAT_VERSION } = await import("@/db/schema/common/group-search")
  const { refreshOnce } = await import("@/groups/search-refresh")

  // --- Synthetic groups: accents, ligatures, camel-case tags, Roman numerals, short words, duplicates on both
  // platforms, ids equal across platforms, hidden groups and invite links with distinctive fragments.
  const COURSE = "didattica.ing-ind-inf.lt.ingegneria-informatica"
  const labels = [
    `${COURSE}.26-27`,
    `${COURSE}.25-26`,
    "didattica.ing-ind-inf.lt.ingegneria-gestionale",
    "didattica.ing-ind-inf.lm.computer-science-and-engineering.26-27",
    "leonardo",
    "cremona",
    "Città-Studi",
    "ita",
    "eng",
    "no-reco",
  ]
  await connection`INSERT INTO common_group_labels ${connection(labels.map((label) => ({ label, created_by_sub: "serving-fixture" })))}`
  const tg: [id: number, title: string, tag: string | null, hide?: boolean][] = [
    [-1001, "Ingegneria Informatica 2026/2027", "IngInf2627"],
    [-1002, "Ingegneria Informatica 25/26", null],
    [-1003, "Ingegneria Informatica", "PoliInformatica_2526"],
    [-1004, "Ingegneria Informatica 26/27 [OLD]", null, true],
    [-1005, "Informatica A", null],
    [-1006, "Informatica B", null],
    [-1007, "Fondamenti di Informatica", null],
    [-1010, "Basi di Dati", "basiDiDati"],
    [-1011, "Basi di Dati - Sez. A-L", null],
    [-1012, "Basi di Dati - Sez. M-Z", null],
    [-1013, "Basi di Dati", null],
    [-1020, "Analisi I", null],
    [-1021, "Analisi Matematica 1 - Sez. A-K", null],
    [-1022, "Analisi Matematica 2", null],
    [-1023, "Analisi II", null],
    [-1024, "Analisi e Geometria 1", null],
    [-1030, "Lab Süd – Prof. Groß", null],
    [-1031, "Studio Ægis ﬁnance", "PoliÆgis"],
    [-1032, "Ingegneria Aerospaziale – Città Studi", null],
    [-1033, "Fisica V", null],
    [-1034, "Fisica C", null],
    [-1040, "Gruppo Ufficiale", "PoliMeccanica"],
    [-1041, "Computer Science and Engineering 26/27", "CSE_polimi"],
    [-1042, "Gruppo Segreto Informatica", null, true],
    [-1050, "???", null],
    [7, "Basi di Dati", null],
    [8, "Tutorato", null],
  ]
  for (let n = 1; n <= 60; n++) tg.push([-5000 - n, `Tutorato ${["A", "B", "C"][n % 3]} ${n % 7}`, null])
  await connection`INSERT INTO tg_groups ${connection(
    tg.map(([telegram_id, title, tag, hide]) => ({
      telegram_id,
      title,
      tag,
      hide: hide ?? false,
      link: `https://t.me/+zqinvite${String(telegram_id).replace("-", "m")}`,
    }))
  )}`
  const wa: [id: number, title: string, hide?: boolean][] = [
    [1, "Ingegneria Informatica 2026/2027"],
    [7, "Basi di Dati"],
    [8, "Tutorato"],
    [9, "Analisi I"],
    [10, "Gruppo Nascosto Informatica", true],
  ]
  for (const [id, title, hide] of wa)
    await connection`INSERT INTO wa_groups (group_id, title, link, hide) OVERRIDING SYSTEM VALUE
      VALUES (${id}, ${title}, ${`https://chat.whatsapp.com/WAzqcode${id}`}, ${hide ?? false})`
  const label = async (platform: "tg" | "wa", groupId: number, ...names: string[]) => {
    for (const name of names)
      await connection.unsafe(
        `INSERT INTO ${platform}_group_label_relations (group_id, label_id) SELECT $1, id FROM common_group_labels WHERE label = $2`,
        [groupId, name]
      )
  }
  await label("tg", -1001, `${COURSE}.26-27`, "leonardo")
  await label("tg", -1002, `${COURSE}.25-26`, "ita")
  await label("tg", -1003, `${COURSE}.26-27`, "Città-Studi")
  await label("tg", -1013, "no-reco", "cremona")
  await label("tg", -1041, "didattica.ing-ind-inf.lm.computer-science-and-engineering.26-27", "eng")
  await label("tg", 7, "didattica.ing-ind-inf.lt.ingegneria-gestionale", "cremona")
  await label("wa", 7, "leonardo", "ita")
  await label("wa", 1, `${COURSE}.26-27`, "leonardo")
  for (let n = 1; n <= 60; n++) await label("tg", -5000 - n, n % 2 ? "leonardo" : "cremona", n % 3 ? "ita" : "eng")

  // --- Helpers
  const now = new Date("2026-12-11T12:00:00Z")
  // Deterministic signals for some groups, so their part of the score is compared too.
  const signals: GroupSignals = {
    features: async (keys) =>
      new Map(keys.filter((key) => /[13]$/.test(key)).map((key) => [key, { members: 120, activity: 3, clicks: 40 }])),
  }
  type Search = Parameters<typeof searchGroups>[0]
  type Mode = "live" | "compare" | "prepared"
  const run = (mode: Mode, search: Search) => searchGroups(search, { now, signals, serving: { mode, percent: 100 } })
  const web = (query: string | undefined, extra: Partial<Search> = {}): Search => ({
    query,
    limit: 6,
    includeHidden: false,
    platforms: ["tg", "wa"],
    ...extra,
  })
  const bot = (query: string | undefined, extra: Partial<Search> = {}): Search =>
    web(query, { limit: 9, platforms: ["tg"], ...extra })
  const counters = () => preparedSearchState().counters
  /**
   * How an eligible search is answered. `prepared`: from the prepared text alone. `partial`: from the prepared text, with
   * the groups named by pending invalidations derived live in the same statement. `fallback`: by the live query, the
   * prepared text being not ready. `live`: not eligible.
   */
  type Served = "prepared" | "partial" | "fallback" | "live"
  /** Runs a search in every mode: the prepared and compared results must equal the live one, all fields and order. */
  const parity = async (search: Search, served: Served) => {
    const before = counters()
    const live = await run("live", search)
    const prepared = await run("prepared", search)
    const compared = await run("compare", search)
    const label = `${served} ${JSON.stringify(search)}`
    assert.deepEqual(prepared, live, `prepared ${label}`)
    assert.deepEqual(compared, live, `compare ${label}`)
    const after = counters()
    const delta = (key: keyof typeof after) => after[key] - before[key]
    if (served === "live") assert.equal(delta("live"), 3, label)
    else if (served === "fallback") assert.ok(delta("fallback") === 1 && delta("notReady") === 1, label)
    else {
      assert.ok(delta("prepared") === 1 && delta("compared") === 1, label)
      // Both the served and the compared search derived some groups live, or neither did.
      assert.equal(delta("partial"), served === "partial" ? 2 : 0, label)
    }
    assert.equal(after.mismatches, 0)
    return live
  }
  const QUERIES = [
    // Case, accents and ligatures.
    "informatica",
    "INGEGNERIA informatica",
    "citta studi",
    "CITTÀ",
    "Groß",
    "gross",
    "sud",
    "Ægis",
    "aegis finance",
    "ﬁnance",
    // Camel-case and underscored tags, labels.
    "poli informatica",
    "PoliInformatica",
    "inf2627",
    "basiDiDati",
    "meccanica",
    "cse",
    "leonardo",
    "gestionale",
    // Roman numerals and numbers.
    "analisi 1",
    "analisi I",
    "analisi ii",
    "analisi 2",
    "fisica v",
    "26 27",
    "2026",
    // Short words and stop words.
    "informatica b",
    "fisica c",
    "a",
    "di",
    "basi di dati",
    "dati basi",
    // Typos.
    "informatca",
    "ingegnria informatica",
    "matematcia",
    // Duplicates and ties.
    "basi",
    "tutorato",
    "tutorato a",
    "tutorato 3",
    "zzzz",
  ]
  const shapes = (query: string) => [
    web(query),
    bot(query),
    web(query, { limit: 20 }),
    web(query, { context: { course: COURSE, campus: "cremona", language: "it" } }),
    bot(query, { context: { campus: "leonardo", language: "en" } }),
  ]
  const battery = async (served: Exclude<Served, "live">, queries = QUERIES) => {
    for (const query of queries) for (const search of shapes(query)) await parity(search, served)
  }
  const ready = async () => (await groupSearchStatus()).ready

  // --- Before the first refresh
  const fresh = await groupSearchStatus()
  assert.equal(fresh.ready, false)
  assert.equal(fresh.servable, false)
  assert.equal(fresh.formatVersion, null)
  assert.ok(fresh.backlog >= 1 && fresh.ageMs === null)
  await battery("fallback", QUERIES.slice(0, 8))
  checked.push("before the first refresh, prepared mode serves the live result from the same statement")

  // --- Refresh, then every query and shape
  const refreshed = await refreshOnce()
  assert.equal(refreshed.status, "refreshed")
  assert.equal(refreshed.built, tg.length + wa.length)
  assert.equal(refreshed.ready, true)
  assert.equal(refreshed.backlog, 0)
  assert.equal((await refreshOnce()).status, "clean")
  assert.equal((await refreshOnce({ force: true })).status, "refreshed")
  await battery("prepared")
  checked.push(
    "after a refresh, prepared and compared searches equal the live ones in every field, score and position: accents, camel case, Roman numerals, short words, typos, duplicates, ties, signals, context, limits 6, 9 and 20"
  )

  // --- Shapes the prepared text does not serve
  for (const search of [
    web(undefined),
    web("???"),
    web("@"),
    web("informatica", { includeHidden: true }),
    web("informatica", { requiredLabels: [`${COURSE}.26-27`] }),
    web("basi", { excludedLabels: ["no-reco"] }),
    bot("informatica", { includeHidden: true }),
  ])
    await parity(search, "live")
  assert.deepEqual(await run("prepared", web("???")), [])
  checked.push("empty, punctuation-only, hidden-inclusive and label-filtered searches keep the live query")

  // --- The gate, the prepared branch and the groups derived live
  type PlanNode = { "Relation Name"?: string; "Actual Loops": number; "Total Cost": number; Plans?: PlanNode[] }
  const scans = (node: PlanNode, found: PlanNode[] = []) => {
    if (node["Relation Name"]) found.push(node)
    for (const child of node.Plans ?? []) scans(child, found)
    return found
  }
  /** EXPLAIN ANALYZE of the first statement a search sends, and the number of statements it sends. */
  const explain = async (mode: Mode, search: Search) => {
    const captured: Query[] = []
    const capture = {
      execute: (query: Query) => {
        captured.push(query)
        return DB.execute(query)
      },
    }
    await searchGroups(search, { db: capture as never, now, serving: { mode, percent: 100 } })
    const [row] = (await DB.execute(sql`EXPLAIN (ANALYZE, FORMAT JSON) ${captured[0]}`)) as unknown as Record<
      string,
      unknown
    >[]
    const json = row["QUERY PLAN"]
    const plan = (typeof json === "string" ? JSON.parse(json) : json) as { Plan: PlanNode; JIT?: unknown }[]
    const nodes = scans(plan[0].Plan)
    const loops = (relations: string[]) =>
      nodes.filter((node) => relations.includes(node["Relation Name"] ?? "")).map((node) => node["Actual Loops"])
    return {
      statements: captured.length,
      prepared: loops(["common_group_search_prepared"]),
      /** The label lookups of the groups derived live (and of the live query, when comparing): one loop per group. */
      derived: loops(["tg_group_label_relations", "wa_group_label_relations"]),
      jit: plan[0].JIT !== undefined,
      cost: plan[0].Plan["Total Cost"],
    }
  }
  const executed = (loops: number[]) => loops.length > 0 && loops.every((n) => n > 0)
  const skipped = (loops: number[]) => loops.length > 0 && loops.every((n) => n === 0)
  const sum = (loops: number[]) => loops.reduce((a, b) => a + b, 0)
  // Ready, nothing pending: one statement, the prepared branch only. The live derivation is there for named groups, but
  // never runs, and the live query is not in it at all (so its cost never triggers JIT).
  const whenReady = await explain("prepared", web("ingegneria informatica"))
  assert.ok(whenReady.statements === 1 && executed(whenReady.prepared), JSON.stringify(whenReady))
  assert.ok(skipped(whenReady.derived) && !whenReady.jit, JSON.stringify(whenReady))
  const comparing = await explain("compare", web("informatica"))
  assert.ok(comparing.statements === 1 && executed(comparing.prepared) && sum(comparing.derived) > 0)

  // --- Hidden groups and invite links
  const hiddenTitles = [
    "Ingegneria Informatica 26/27 [OLD]",
    "Gruppo Segreto Informatica",
    "Gruppo Nascosto Informatica",
  ]
  for (const search of [web("informatica", { limit: 20 }), bot("informatica", { limit: 20 }), web("gruppo segreto")]) {
    const found = await run("prepared", search)
    assert.ok(found.every((group) => !group.hide && !hiddenTitles.includes(group.title)))
  }
  for (const fragment of ["zqinvite", "zqinvitem1001", "WAzqcode7", "chat whatsapp", "t me"])
    assert.deepEqual(await run("prepared", web(fragment, { limit: 20 })), [], fragment)
  const [{ leaked }] = await connection`SELECT count(*)::int AS leaked FROM common_group_search_prepared
    WHERE words ~* 'zqinvite|zqcode|whatsapp' OR array_to_string(other_words, ' ') ~* 'zqinvite|zqcode|whatsapp'`
  assert.equal(leaked, 0)
  const columns = await connection`SELECT column_name FROM information_schema.columns
    WHERE table_name = 'common_group_search_prepared' ORDER BY ordinal_position`
  assert.ok(!columns.some((c: { column_name: string }) => /link|hide/.test(c.column_name)))
  checked.push(
    "at rest one statement runs the prepared branch only (and the live query too when comparing), without JIT; hidden groups never come back, and invite links are never indexed"
  )

  // --- Both procedures, served from the prepared text: the same keys, in the same order, as the live search maps
  const { search: websiteRouter } = await import("@/routers/groups/search")
  const botRouter = (await import("@/routers/tg/groups")).default
  const website = websiteRouter.createCaller({
    auth: { kind: "token", actor: { kind: "service", client: "website" }, scopes: new Set(["backend:public:read"]) },
  } satisfies Context)
  const telegram = botRouter.createCaller({
    auth: {
      kind: "token",
      actor: { kind: "service", client: "telegram-bot" },
      scopes: new Set(["backend:tg:read", "backend:public:read"]),
    },
  } satisfies Context)
  const servedBefore = counters().prepared
  const site = await website.search({ query: "informatica", showHidden: true })
  const liveSite = await searchGroups(web("informatica"), { serving: { mode: "live", percent: 0 } })
  assert.deepEqual(
    site,
    {
      groups: liveSite.map((g) => ({
        telegramId: g.id,
        title: g.title,
        type: g.type,
        link: g.link,
        hide: g.hide,
        labels: g.labels,
      })),
      count: liveSite.length,
    },
    "website"
  )
  for (const group of site.groups)
    assert.deepEqual(Object.keys(group), ["telegramId", "title", "type", "link", "hide", "labels"])
  assert.deepEqual(Object.keys(site), ["groups", "count"])
  const botResult = await telegram.search({ query: "informatica", limit: 9, showHidden: true })
  const liveBot = await searchGroups(bot("informatica"), { serving: { mode: "live", percent: 0 } })
  assert.deepEqual(botResult, {
    groups: liveBot.map((g) => ({ telegramId: g.id, title: g.title, tag: g.tag, link: g.link, hide: g.hide })),
    count: liveBot.length,
  })
  for (const group of botResult.groups)
    assert.deepEqual(Object.keys(group), ["telegramId", "title", "tag", "link", "hide"])
  assert.ok([...site.groups, ...botResult.groups].every((group) => !group.hide))
  assert.equal(counters().prepared - servedBefore, 2)
  checked.push("both procedures served from the prepared text keep their output keys, key order and hidden-group rules")

  // --- Writers, readers and the refresh on several connections
  const writer = await connection.reserve()
  const second = await connection.reserve()
  const worker = await connection.reserve()
  const churn = ["informatica", "basi di dati", "analisi 1", "tutorato a", "poli informatica", "citta studi"]
  const titleOf = async (id: number, query = "informatica") =>
    (await run("prepared", web(query, { limit: 20 }))).find((g) => g.id === id)?.title
  /** The groups pending invalidations name. */
  const named = async () => {
    const [{ n }] = await connection`SELECT count(DISTINCT (platform, source_id))::int AS n
      FROM common_group_search_invalidations WHERE source_id IS NOT NULL`
    return n as number
  }
  /** Servable per group, deriving `stale` groups live. */
  const expectStale = async (stale: number) => {
    const { counters: _, lastDifference: __, ...status } = await groupSearchStatus()
    assert.ok(status.servable && status.stale === stale, JSON.stringify({ stale, status }))
  }
  /** Searches pinned to one REPEATABLE READ snapshot, the one of the transaction's first statement. */
  const inSnapshot = (body: (search: (mode: Mode, s: Search) => ReturnType<typeof searchGroups>) => Promise<void>) =>
    DB.transaction(
      (tx) => body((mode, s) => searchGroups(s, { now, signals, db: tx, serving: { mode, percent: 100 } })),
      {
        isolationLevel: "repeatable read",
        accessMode: "read only",
      }
    )
  try {
    // A rename is invisible until it commits. Then only that group is derived live: one label lookup in the plan.
    await writer.unsafe("BEGIN")
    await writer`UPDATE tg_groups SET title = 'Ingegneria Informatica Rinominata' WHERE telegram_id = -1003`
    assert.equal(await ready(), true)
    await battery("prepared", churn)
    assert.equal(await titleOf(-1003), "Ingegneria Informatica")
    // A reader whose snapshot predates the commit keeps the prepared text, as the live query does in that snapshot.
    await inSnapshot(async (search) => {
      const before = await search("prepared", web("informatica", { limit: 20 }))
      await writer.unsafe("COMMIT")
      assert.deepEqual(await search("prepared", web("informatica", { limit: 20 })), before)
      assert.deepEqual(await search("live", web("informatica", { limit: 20 })), before)
      assert.equal(before.find((g) => g.id === -1003)?.title, "Ingegneria Informatica")
    })
    assert.equal(await ready(), false)
    await expectStale(1)
    const renamed = await explain("prepared", web("informatica"))
    assert.ok(renamed.statements === 1 && executed(renamed.prepared) && !renamed.jit, JSON.stringify(renamed))
    assert.equal(sum(renamed.derived), 1, JSON.stringify(renamed))
    await battery("partial", churn)
    await parity(web("rinominata"), "partial")
    assert.equal(await titleOf(-1003), "Ingegneria Informatica Rinominata")
    assert.equal((await refreshOnce()).status, "refreshed")
    await expectStale(0)
    await battery("prepared", churn)
    assert.equal(await titleOf(-1003), "Ingegneria Informatica Rinominata")
    checked.push(
      "a rename is derived live for that group alone once committed (an older snapshot keeps the prepared text, as live does), and prepared again after the refresh"
    )

    // Out-of-order commits: the first writer commits after the second one and after a refresh.
    await writer.unsafe("BEGIN")
    await writer`UPDATE tg_groups SET title = 'Fondamenti di Informatica (prima)' WHERE telegram_id = -1007`
    await second.unsafe("BEGIN")
    await second`DELETE FROM tg_group_label_relations WHERE group_id = -1002`
    await second.unsafe("COMMIT")
    await expectStale(1)
    await battery("partial", churn)
    assert.equal((await refreshOnce()).status, "refreshed")
    await battery("prepared", churn)
    await writer.unsafe("COMMIT")
    // Committed after the refresh's snapshot: its invalidation survived the refresh, and still names its group.
    await expectStale(1)
    assert.equal(await titleOf(-1007), "Fondamenti di Informatica (prima)")
    await battery("partial", churn)
    assert.equal((await refreshOnce()).status, "refreshed")
    await battery("prepared", churn)
    // A rolled-back write changes nothing and names nothing.
    await writer.unsafe("BEGIN")
    await writer`UPDATE tg_groups SET title = 'Annullato' WHERE telegram_id = -1001`
    await writer`DELETE FROM wa_groups WHERE group_id = 1`
    await writer.unsafe("ROLLBACK")
    assert.equal(await ready(), true)
    await expectStale(0)
    await battery("prepared", churn)
    checked.push(
      "out-of-order commits and rollbacks: a write committed after the refresh's snapshot keeps naming its group, which alone is derived live"
    )

    // Writes committed while a refresh is running: untagging, deleting, a label rename carried by many groups on both
    // platforms, and new groups on both platforms.
    await worker.unsafe("BEGIN ISOLATION LEVEL REPEATABLE READ")
    const [{ result: running }] = await worker`SELECT common_group_search_refresh() AS result`
    assert.equal(running.status, "refreshed")
    assert.equal((await refreshOnce({ force: true })).status, "busy")
    await writer`UPDATE tg_groups SET tag = NULL WHERE telegram_id = -1010`
    await writer`DELETE FROM tg_groups WHERE telegram_id = -1012`
    await writer`DELETE FROM wa_group_label_relations WHERE group_id = 7`
    await writer`UPDATE common_group_labels SET label = 'leonardo-campus' WHERE label = 'leonardo'`
    await writer`INSERT INTO tg_groups (telegram_id, title, tag, link)
      VALUES (-1060, 'Ingegneria Informatica Nuovissima', 'NuovoGruppo', 'https://t.me/+zqnew')`
    await label("tg", -1060, "cremona", "ita")
    await writer`INSERT INTO wa_groups (group_id, title, link) OVERRIDING SYSTEM VALUE
      VALUES (11, 'Basi di Dati Nuovo', 'https://chat.whatsapp.com/WAzqnew')`
    const pendingNow = await named()
    // The label alone names 32 groups: -1001, the 30 odd "Tutorato" groups and WhatsApp's 1.
    assert.ok(pendingNow >= 37, String(pendingNow))
    await expectStale(pendingNow)
    await battery("partial", churn)
    await worker.unsafe("COMMIT")
    // The refresh's snapshot saw none of these writes: they all stay named.
    await expectStale(pendingNow)
    // Every query and shape of the fixture, with a third of the groups derived live.
    await battery("partial")
    await battery("partial", ["leonardo", "leonardo campus", "nuovissima", "nuovo gruppo", "basi di dati nuovo", "sez"])
    assert.ok(!(await run("prepared", web("basi", { limit: 20 }))).some((g) => g.id === -1012))
    const untagged = (await run("prepared", bot("basi di dati", { limit: 20 }))).find((g) => g.id === -1010)
    assert.ok(untagged && untagged.tag === null && untagged.searchText?.otherWords.length === 0)
    const campus = await run("prepared", web("leonardo", { limit: 20 }))
    assert.ok(campus.length === 20 && campus.every((g) => !g.labels.includes("leonardo")))
    assert.ok(campus.some((g) => g.labels.includes("leonardo-campus")))
    assert.ok((await run("prepared", web("nuovissima"))).some((g) => g.id === -1060))
    assert.ok((await run("prepared", web("basi dati nuovo"))).some((g) => g.type === "wa" && g.id === 11))
    const many = await explain("prepared", web("informatica"))
    assert.ok(many.statements === 1 && executed(many.prepared) && !many.jit, JSON.stringify(many))
    assert.ok(sum(many.derived) >= 30 && sum(many.derived) <= pendingNow, JSON.stringify(many))
    const after = await refreshOnce()
    assert.equal(after.status, "refreshed")
    assert.ok((after.cleared ?? 0) >= pendingNow)
    await expectStale(0)
    await battery("prepared", [...churn, "leonardo campus", "nuovissima", "basi di dati nuovo", "sez"])
    checked.push(
      "writes committed during a refresh (untag, delete, a label rename carried by 32 groups, new groups on both platforms) are derived live, every query and shape equal to live, until the next refresh"
    )

    // A relation added to a label while the label is renamed waits for the rename to commit (the label is unique, so the
    // rename locks its row against the relation's foreign key check), then names its group itself: a refresh between the
    // two commits never builds the relation with the old name.
    const cremonaRelation = (sql: typeof second) =>
      sql`INSERT INTO tg_group_label_relations (group_id, label_id)
        SELECT -1005, id FROM common_group_labels WHERE label = 'cremona'`
    await writer.unsafe("BEGIN")
    await writer`UPDATE common_group_labels SET label = 'cremona-campus' WHERE label = 'cremona'`
    await second.unsafe("BEGIN")
    await second.unsafe("SET LOCAL lock_timeout = '200ms'")
    await assert.rejects(cremonaRelation(second), (error) => sqlState(error) === "55P03")
    await second.unsafe("ROLLBACK")
    await second.unsafe("BEGIN")
    const relating = cremonaRelation(second).execute()
    for (let waited = 0; ; waited++) {
      const [{ waiting }] = await connection`SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`
      if (waiting > 0) break
      assert.ok(waited < 200, "the relation never waited for the rename")
      await Bun.sleep(10)
    }
    await writer.unsafe("COMMIT")
    await relating
    assert.equal((await refreshOnce()).status, "refreshed")
    await expectStale(0)
    await second.unsafe("COMMIT")
    await expectStale(1)
    const relabelled = (await run("prepared", web("informatica a", { limit: 20 }))).find((g) => g.id === -1005)
    assert.deepEqual(relabelled?.labels, ["cremona-campus"])
    await battery("partial", ["informatica a", "cremona campus", "cremona"])
    assert.equal((await refreshOnce()).status, "refreshed")
    checked.push(
      "a relation added to a label during its rename waits for it, and names its group: a refresh between the commits leaves nothing stale"
    )

    // Hiding is read live: no invalidation, and the group disappears at once, whether its text is prepared or derived.
    await writer`UPDATE tg_groups SET hide = true WHERE telegram_id = -1001`
    await writer`UPDATE wa_groups SET hide = true WHERE group_id = 1`
    assert.equal(await ready(), true)
    await expectStale(0)
    await battery("prepared", ["informatica", "ingegneria informatica 2026"])
    const hiddenNow = await run("prepared", web("ingegneria informatica", { limit: 20 }))
    assert.ok(!hiddenNow.some((g) => (g.type === "tg" && g.id === -1001) || (g.type === "wa" && g.id === 1)))
    await writer`UPDATE tg_groups SET title = 'Ingegneria Informatica 2026/2027 Nascosto' WHERE telegram_id = -1001`
    await expectStale(1)
    await battery("partial", ["informatica", "ingegneria informatica 2026", "nascosto"])
    assert.ok(!(await run("prepared", web("nascosto", { limit: 20 }))).some((g) => g.id === -1001))
    await writer`UPDATE tg_groups SET hide = false, title = 'Ingegneria Informatica 2026/2027' WHERE telegram_id = -1001`
    await writer`UPDATE wa_groups SET hide = false WHERE group_id = 1`
    assert.ok((await run("prepared", web("ingegneria informatica", { limit: 20 }))).some((g) => g.id === -1001))
    // A new invite link is read live too.
    await writer`UPDATE tg_groups SET link = 'https://t.me/+zqrotated' WHERE telegram_id = -1001`
    const rotated = await run("prepared", web("ingegneria informatica 2026", { limit: 20 }))
    assert.equal(rotated.find((g) => g.id === -1001)?.link, "https://t.me/+zqrotated")
    await battery("partial", ["ingegneria informatica 2026"])
    assert.equal((await refreshOnce()).status, "refreshed")
    checked.push(
      "hiding and new invite links are read live from the group's row without invalidating, for prepared and derived groups alike"
    )

    // A group without a prepared row and without an invalidation (written with the triggers bypassed, or a lost row) is
    // derived live too.
    await writer.unsafe("SET session_replication_role = replica")
    await writer`INSERT INTO tg_groups (telegram_id, title, link) VALUES (-1061, 'Informatica Fantasma', 'https://t.me/+zqghost')`
    await writer.unsafe("RESET session_replication_role")
    await connection`DELETE FROM common_group_search_prepared WHERE platform = 'wa' AND source_id = 9`
    assert.equal(await named(), 0)
    assert.equal(await ready(), true)
    await expectStale(2)
    await battery("partial", ["informatica", "fantasma", "analisi i", "analisi"])
    assert.ok((await run("prepared", web("fantasma"))).some((g) => g.id === -1061))
    assert.ok((await run("prepared", web("analisi i"))).some((g) => g.type === "wa" && g.id === 9))
    assert.equal((await refreshOnce({ force: true })).status, "refreshed")
    await expectStale(0)
    checked.push("groups without a prepared row are derived live even when no invalidation names them")

    // An invalidation of a whole platform sends that platform's searches to the live query, as a second statement;
    // searches of the other platform keep the prepared text. So do another format and a backlog beyond the limits.
    // A group named on the other platform leaves the bot's search (Telegram only) wholly prepared.
    await writer`UPDATE wa_groups SET title = 'Basi di Dati WA' WHERE group_id = 7`
    await parity(bot("basi di dati"), "prepared")
    await parity(web("basi di dati"), "partial")
    assert.equal((await refreshOnce()).status, "refreshed")
    const notServable = async () => assert.equal((await groupSearchStatus()).servable, false)
    await writer`TRUNCATE wa_group_label_relations`
    await notServable()
    const truncated = await explain("prepared", web("basi di dati"))
    assert.ok(truncated.statements === 2 && skipped(truncated.prepared), JSON.stringify(truncated))
    for (const query of ["basi di dati", "tutorato", "analisi 1"]) {
      await parity(web(query), "fallback")
      await parity(web(query, { limit: 20 }), "fallback")
      await parity(bot(query), "prepared")
    }
    assert.equal((await refreshOnce()).status, "refreshed")
    await connection`INSERT INTO common_group_search_invalidations (platform, source_id, reason)
      VALUES ('tg', NULL, 'tg_groups:truncate')`
    await parity(web("basi di dati"), "fallback")
    await parity(bot("basi di dati"), "fallback")
    assert.equal((await refreshOnce()).status, "refreshed")
    await connection`INSERT INTO common_group_search_invalidations (platform, source_id, reason) VALUES (NULL, NULL, 'migration')`
    await parity(bot("tutorato"), "fallback")
    assert.equal((await refreshOnce()).status, "refreshed")
    await connection`UPDATE common_group_search_state SET format_version = ${GROUP_SEARCH_FORMAT_VERSION + 1}`
    await notServable()
    await parity(web("informatica"), "fallback")
    await parity(bot("informatica"), "fallback")
    await connection`UPDATE common_group_search_state SET format_version = ${GROUP_SEARCH_FORMAT_VERSION}`
    // DERIVED_LIMIT named groups are still derived live (these ids do not exist); one more falls back.
    await connection`INSERT INTO common_group_search_invalidations (platform, source_id, reason)
      SELECT 'tg', -900000 - n, 'test' FROM generate_series(1, ${DERIVED_LIMIT}) n`
    await expectStale(DERIVED_LIMIT)
    await parity(web("informatica"), "partial")
    const bounded = await explain("prepared", web("ingegneria informatica"))
    assert.ok(bounded.statements === 1 && !bounded.jit, JSON.stringify(bounded))
    await connection`INSERT INTO common_group_search_invalidations (platform, source_id, reason) VALUES ('wa', 999999, 'test')`
    await notServable()
    await parity(web("informatica"), "fallback")
    assert.equal((await refreshOnce()).status, "refreshed")
    // PENDING_LIMIT invalidations are read, even of a single group; one more falls back.
    await connection`INSERT INTO common_group_search_invalidations (platform, source_id, reason)
      SELECT 'tg', -1005, 'test' FROM generate_series(1, ${PENDING_LIMIT})`
    await expectStale(1)
    await parity(web("informatica"), "partial")
    await connection`INSERT INTO common_group_search_invalidations (platform, source_id, reason) VALUES ('tg', -1005, 'test')`
    await notServable()
    await parity(web("informatica"), "fallback")
    assert.equal((await refreshOnce()).status, "refreshed")
    await expectStale(0)
    checked.push(
      "an invalidation of a whole platform, another format or a backlog beyond the limits sends the search to the live query (only the platforms concerned)"
    )

    // A reader whose snapshot predates a refresh's commit keeps that snapshot's rows and invalidations, equal to the live
    // query in that snapshot: the refresh deletes, never truncates.
    await writer`INSERT INTO tg_groups (telegram_id, title) SELECT -20000 - n, 'Importato ' || n FROM generate_series(1, 400) n`
    await expectStale(400)
    await inSnapshot(async (search) => {
      const before = await search("prepared", web("importato", { limit: 20 }))
      assert.equal(before.length, 20)
      assert.equal((await refreshOnce()).status, "refreshed")
      assert.deepEqual(await search("prepared", web("importato", { limit: 20 })), before)
      assert.deepEqual(await search("live", web("importato", { limit: 20 })), before)
      const informatica = web("informatica", { limit: 20 })
      assert.deepEqual(await search("prepared", informatica), await search("live", informatica))
    })
    await expectStale(0)
    await battery("prepared", ["importato", "importato 12", ...churn])
    checked.push(
      "a bulk import of 400 groups is derived live until refreshed, and a refresh committing under a reader leaves its snapshot whole"
    )
  } finally {
    writer.release()
    second.release()
    worker.release()
  }

  // --- A mismatch is recorded without data and stops prepared reads at once
  await connection`UPDATE common_group_search_prepared SET search_title = 'manomesso', other_words = '{}'
    WHERE platform = 'tg' AND source_id = -1003`
  assert.equal(await ready(), true)
  const liveNow = await run("live", web("informatica"))
  assert.deepEqual(await run("compare", web("informatica")), liveNow)
  const { counters: tripped, breaker, lastDifference } = preparedSearchState()
  assert.ok(tripped.mismatches >= 1 && breaker?.reason === "mismatch")
  assert.ok(lastDifference && lastDifference.changed + lastDifference.missing + lastDifference.extra >= 1)
  assert.doesNotMatch(JSON.stringify(lastDifference), /informatica|manomesso|ingegneria|-1003|zq/i)
  const servedPrepared = counters().prepared
  assert.deepEqual(await run("prepared", web("informatica")), liveNow)
  assert.equal(counters().prepared, servedPrepared, "no prepared read after a mismatch")
  resetPreparedSearch()
  assert.equal((await refreshOnce({ force: true })).status, "refreshed")
  await parity(web("informatica"), "prepared")
  checked.push("a difference is recorded as counts only and stops this process's prepared reads at once")

  console.log(JSON.stringify({ checked }))
} finally {
  try {
    await Promise.all([closeBackend?.(), connection.close()])
  } finally {
    await admin.unsafe(`DROP DATABASE ${database} WITH (FORCE)`)
    await admin.close()
  }
}
