/**
 * Measures the prepared group search on synthetic data, in a disposable database on a PostgreSQL server for tests
 * (CONTRIBUTING.md, "PostgreSQL integration tests"):
 *
 *   SEED_TEST_DB_PORT=<port> bun --no-env-file scripts/group-search-replay.ts [--groups 2000] [--seconds 20] [--rounds 5]
 *
 * It creates and drops its own database. It prints, as JSON: the p50/p95 of the website's search (both platforms,
 * limit 6) and the bot's (Telegram, limit 9) before (live) and after (prepared); the same while committed renames name
 * some groups, which are then derived live; the plans of the served statement (estimated cost, JIT) at rest and with the
 * most groups derived live; the cost of a search that finds the prepared text not ready (an invalidation of a whole
 * platform); the triggers' cost on writes; and a normal and a churn-heavy replay, with concurrent readers, writers and
 * the refresher, that report the share of searches served prepared and every difference found by compare mode on the
 * same snapshot. Never point it at a database with real data.
 */
import { parseArgs } from "node:util"
import { SQL as Client } from "bun"
import type { SQL } from "drizzle-orm"

const { values: args } = parseArgs({
  options: {
    groups: { type: "string", default: "2000" },
    seconds: { type: "string", default: "20" },
    rounds: { type: "string", default: "5" },
  },
})
const GROUPS = Number(args.groups)
const SECONDS = Number(args.seconds)
const ROUNDS = Number(args.rounds)
const port = Number(process.env.SEED_TEST_DB_PORT)
if (!port) throw new Error("Set SEED_TEST_DB_PORT to a disposable PostgreSQL test server")

const config = { hostname: "127.0.0.1", port, username: "seed_test", password: "seed_test" }
const database = `group_search_replay_${process.pid}`
const admin = new Client({ ...config, database: "postgres" })
await admin.unsafe(`CREATE DATABASE ${database}`)
const writer = new Client({ ...config, database, max: 1 })
let closeBackend: (() => Promise<void>) | undefined

const percentile = (values: number[], p: number) => {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  return Math.round(sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] * 100) / 100
}
const summary = (values: number[]) => ({
  n: values.length,
  p50: percentile(values, 50),
  p95: percentile(values, 95),
  mean: values.length ? Math.round((values.reduce((a, b) => a + b, 0) / values.length) * 100) / 100 : null,
})
const time = async <T>(run: () => Promise<T>) => {
  const started = performance.now()
  const result = await run()
  return { ms: performance.now() - started, result }
}

try {
  Object.assign(process.env, {
    NODE_ENV: "test",
    LOG_LEVEL: "silent",
    DB_HOST: config.hostname,
    DB_PORT: String(port),
    DB_USER: config.username,
    DB_PASS: config.password,
    DB_NAME: database,
    ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  })
  await (await import("@/db/migrations")).runMigrations({ applicationName: "group-search-replay" })
  const { DB } = await import("@/db")
  closeBackend = () => DB.$client.close()
  const { sql } = await import("drizzle-orm")
  const dialect = new (await import("drizzle-orm/pg-core")).PgDialect()
  const { searchGroups } = await import("@/groups/search")
  const { DERIVED_LIMIT, groupSearchStatus, preparedSearchState, resetPreparedSearch } = await import(
    "@/groups/prepared-search"
  )
  const { createGroupSearchRefresher, refreshOnce } = await import("@/groups/search-refresh")

  // --- ~2,000 synthetic groups with two labels each, modelled on course, exam and section groups.
  const courses = [
    "Analisi Matematica",
    "Analisi",
    "Fisica",
    "Fisica Tecnica",
    "Geometria e Algebra Lineare",
    "Basi di Dati",
    "Fondamenti di Informatica",
    "Informatica",
    "Ingegneria Informatica",
    "Ingegneria Gestionale",
    "Ingegneria Aerospaziale",
    "Ingegneria Biomedica",
    "Ingegneria Meccanica",
    "Chimica",
    "Elettrotecnica",
    "Reti Logiche",
    "Sistemi Operativi",
    "Architettura dei Calcolatori",
    "Probabilità e Statistica",
    "Economia e Organizzazione Aziendale",
    "Meccanica Razionale",
    "Scienza delle Costruzioni",
    "Computer Science and Engineering",
    "Design della Comunicazione",
    "Architettura",
    "Matricole",
    "Tutorato",
    "Città Studi",
    "Ricerca Operativa",
    "Algoritmi e Principi dell'Informatica",
  ]
  const suffixes = [
    "",
    " 1",
    " 2",
    " I",
    " II",
    " - Sez. A-L",
    " - Sez. M-Z",
    " (Prof. Groß)",
    " 26/27",
    " 2025/2026",
    " 24/25",
    " B",
  ]
  const campuses = ["leonardo", "bovisa", "cremona", "lecco", "piacenza", "como", "ita", "eng"]
  await writer`INSERT INTO common_group_labels (label, created_by_sub)
    SELECT 'didattica.ing-ind-inf.lt.corso-' || n || '.' || (20 + n % 7) || '-' || (21 + n % 7), 'replay'
    FROM generate_series(1, 240) n`
  await writer`INSERT INTO common_group_labels ${writer(campuses.map((label) => ({ label, created_by_sub: "replay" })))}`
  const waCount = Math.round(GROUPS * 0.15)
  const title = (i: number) =>
    `${courses[i % courses.length]}${suffixes[Math.floor(i / courses.length) % suffixes.length]}`
  const tgRows = Array.from({ length: GROUPS - waCount }, (_, i) => ({
    telegram_id: -100_000 - i,
    title: title(i),
    tag: i % 3 === 0 ? `Poli${courses[i % courses.length].replace(/[^A-Za-z]/g, "")}${i}` : null,
    link: `https://t.me/+replayinvite${i}`,
    hide: i % 23 === 0,
  }))
  for (let at = 0; at < tgRows.length; at += 500)
    await writer`INSERT INTO tg_groups ${writer(tgRows.slice(at, at + 500))}`
  await writer`INSERT INTO wa_groups (group_id, title, link, hide) OVERRIDING SYSTEM VALUE
    SELECT n, 'WA ' || n, 'https://chat.whatsapp.com/REPLAY' || n, n % 29 = 0 FROM generate_series(1, ${waCount}) n`
  for (let n = 1; n <= waCount; n++) await writer`UPDATE wa_groups SET title = ${title(n * 7)} WHERE group_id = ${n}`
  await writer`INSERT INTO tg_group_label_relations (group_id, label_id)
    SELECT g.telegram_id, 1 + abs(g.telegram_id) % 240 FROM tg_groups g
    UNION ALL SELECT g.telegram_id, 241 + abs(g.telegram_id) % ${campuses.length} FROM tg_groups g`
  await writer`INSERT INTO wa_group_label_relations (group_id, label_id)
    SELECT g.group_id, 1 + g.group_id % 240 FROM wa_groups g
    UNION ALL SELECT g.group_id, 241 + g.group_id % ${campuses.length} FROM wa_groups g`
  await writer`ANALYZE`

  // --- The searches: what people type, typos and accents included.
  const queries = [
    "analisi 1",
    "analisi I",
    "analisi matematica",
    "fisica",
    "fisica tecnica",
    "geometria",
    "basi di dati",
    "basi dati",
    "informatica",
    "ingegneria informatica",
    "ing gestionale",
    "aerospaziale",
    "biomedica",
    "chimica",
    "elettrotecnica",
    "reti logiche",
    "sistemi operativi",
    "architettura calcolatori",
    "probabilita",
    "probabilità statistica",
    "economia",
    "meccanica razionale",
    "scienza costruzioni",
    "computer science",
    "cse",
    "design comunicazione",
    "matricole 26/27",
    "tutorato",
    "citta studi",
    "Groß",
    "ricerca operativa",
    "algoritmi",
    "informatca",
    "fisca tecnica",
    "matematcia",
    "geometira",
    "leonardo",
    "cremona",
    "sez a",
    "analisi ii",
  ]
  type Shape = "web" | "bot"
  type Mode = "live" | "compare" | "prepared"
  const searchOf = (shape: Shape, query: string) =>
    shape === "web"
      ? { query, limit: 6, includeHidden: false, platforms: ["tg", "wa"] as const }
      : { query, limit: 9, includeHidden: false, platforms: ["tg"] as const }
  const search = (shape: Shape, query: string, mode: Mode) =>
    searchGroups(searchOf(shape, query), { serving: { mode, percent: 100 } })
  const latencies = async (shape: Shape, mode: Mode, rounds: number) => {
    const ms: number[] = []
    for (const query of queries) await search(shape, query, mode) // warm-up
    for (let round = 0; round < rounds; round++)
      for (const query of queries) ms.push((await time(() => search(shape, query, mode))).ms)
    return summary(ms)
  }
  const report: Record<string, unknown> = {
    groups: { tg: tgRows.length, wa: waCount, labelsEach: 2 },
    queries: queries.length,
  }

  // --- Before and after, one client, no writes.
  report.before = { web: await latencies("web", "live", ROUNDS), bot: await latencies("bot", "live", ROUNDS) }
  const first = await refreshOnce()
  report.firstRefresh = { status: first.status, built: first.built, ms: first.durationMs }
  resetPreparedSearch()
  report.after = { web: await latencies("web", "prepared", ROUNDS), bot: await latencies("bot", "prepared", ROUNDS) }
  assert(preparedSearchState().counters.fallback === 0, "the measured prepared searches were all served prepared")
  // Parity of every query and shape on one snapshot.
  for (const query of queries) for (const shape of ["web", "bot"] as const) await search(shape, query, "compare")
  report.parityAtRest = { ...preparedSearchState().counters }

  // --- The served statement's plan: estimated cost, JIT and execution time, for every query and shape.
  type Plan = { Plan: { "Total Cost": number }; JIT?: unknown; "Execution Time": number }
  const plans = async () => {
    const costs: number[] = []
    const executionMs: number[] = []
    let jit = 0
    for (const query of queries)
      for (const shape of ["web", "bot"] as const) {
        const captured: SQL[] = []
        const capture = {
          execute: (query: SQL) => {
            captured.push(query)
            return DB.execute(query)
          },
        }
        await searchGroups(searchOf(shape, query), {
          db: capture as never,
          serving: { mode: "prepared", percent: 100 },
        })
        const gated = captured.find((statement) => dialect.sqlToQuery(statement).sql.includes("gate AS MATERIALIZED"))
        if (!gated) throw new Error("no gated statement")
        const [row] = (await DB.execute(sql`EXPLAIN (ANALYZE, FORMAT JSON) ${gated}`)) as unknown as Record<
          string,
          unknown
        >[]
        const json = row["QUERY PLAN"]
        const [plan] = (typeof json === "string" ? JSON.parse(json) : json) as Plan[]
        costs.push(plan.Plan["Total Cost"])
        executionMs.push(plan["Execution Time"])
        if (plan.JIT !== undefined) jit++
      }
    return { statements: costs.length, maxCost: Math.max(...costs), jit, executionMs: summary(executionMs) }
  }
  report.plans = { atRest: await plans() }

  // --- Committed renames name some groups: the search reads the others' prepared text and derives those live.
  const tgCount = GROUPS - waCount
  const renamed: Record<string, unknown> = {}
  for (const named of [10, 100, 500, Math.min(DERIVED_LIMIT, tgCount)]) {
    // Every 3rd group, so they spread over every title; WhatsApp groups too, in proportion.
    await writer`UPDATE tg_groups SET title = title || ' ' WHERE telegram_id IN (
      SELECT telegram_id FROM tg_groups ORDER BY telegram_id DESC LIMIT ${Math.round(named * 0.85)})`
    await writer`UPDATE wa_groups SET title = title || ' ' WHERE group_id <= ${named - Math.round(named * 0.85)}`
    const { stale, servable } = await groupSearchStatus()
    resetPreparedSearch()
    renamed[named] = {
      stale,
      servable,
      web: await latencies("web", "prepared", ROUNDS),
      bot: await latencies("bot", "prepared", ROUNDS),
      counters: { ...preparedSearchState().counters },
      ...(named === Math.min(DERIVED_LIMIT, tgCount) ? { plans: await plans() } : {}),
    }
    for (const query of queries) for (const shape of ["web", "bot"] as const) await search(shape, query, "compare")
    assert(preparedSearchState().counters.mismatches === 0, "per-group readiness matches the live search")
    await refreshOnce()
  }
  report.renamed = renamed

  // --- Fallback: an invalidation of a whole platform (what TRUNCATE writes), so the live query runs next.
  await writer`INSERT INTO common_group_search_invalidations (platform, source_id, reason) VALUES ('tg', NULL, 'replay')`
  resetPreparedSearch()
  report.fallback = {
    liveAlone: await latencies("web", "live", Math.min(3, ROUNDS)),
    gatedFallback: await latencies("web", "prepared", Math.min(3, ROUNDS)),
    fallbacks: preparedSearchState().counters.fallback,
  }
  await refreshOnce()

  // --- Write overhead of the invalidation triggers.
  const triggers = await writer`SELECT tgrelid::regclass::text AS relation, tgname AS name FROM pg_trigger
    WHERE tgname LIKE 'common_group_search_%'`
  const setTriggers = async (enabled: boolean) => {
    for (const { relation, name } of triggers)
      await writer.unsafe(`ALTER TABLE ${relation} ${enabled ? "ENABLE" : "DISABLE"} TRIGGER ${name}`)
  }
  const writes: Record<string, (n: number) => Promise<unknown>> = {
    unrelatedUpdate: (n) => writer`UPDATE tg_groups SET updated_at = now() WHERE telegram_id = ${-100_001 - (n % 500)}`,
    hideToggle: (n) => writer`UPDATE tg_groups SET hide = NOT hide WHERE telegram_id = ${-100_001 - (n % 500)}`,
    rename: (n) =>
      writer`UPDATE tg_groups SET title = ${`Rinominato ${n}`} WHERE telegram_id = ${-100_001 - (n % 500)}`,
    tagLabel: async (n) => {
      await writer`INSERT INTO tg_group_label_relations (group_id, label_id) VALUES (${-100_001 - (n % 500)}, 248)
        ON CONFLICT DO NOTHING`
      await writer`DELETE FROM tg_group_label_relations WHERE group_id = ${-100_001 - (n % 500)} AND label_id = 248`
    },
    insertDelete: async (n) => {
      await writer`INSERT INTO tg_groups (telegram_id, title) VALUES (${-900_000 - n}, 'Temporaneo')`
      await writer`DELETE FROM tg_groups WHERE telegram_id = ${-900_000 - n}`
    },
  }
  const overhead: Record<string, unknown> = {}
  for (const [name, write] of Object.entries(writes)) {
    const runs = { with: [] as number[], without: [] as number[] }
    for (let n = 0; n < 40; n++) await write(n) // warm-up
    for (let block = 0; block < 6; block++) {
      const enabled = block % 2 === 0
      await setTriggers(enabled)
      for (let n = 0; n < 50; n++) runs[enabled ? "with" : "without"].push((await time(() => write(block * 50 + n))).ms)
    }
    await setTriggers(true)
    overhead[name] = { withTriggers: summary(runs.with), withoutTriggers: summary(runs.without) }
  }
  report.writeOverhead = overhead
  await writer`DELETE FROM common_group_search_invalidations` // The disabled blocks left the text unknown: rebuild it.
  await refreshOnce({ force: true })

  // --- Replays: readers, a writer and the refresher together.
  const replay = async (name: string, writeEveryMs: number) => {
    resetPreparedSearch()
    const refresher = createGroupSearchRefresher({ enabled: true, minIntervalMs: 5000 })
    const refreshes: number[] = []
    const ticker = setInterval(async () => {
      const tick = await refresher.tick()
      if (tick.status === "refreshed") refreshes.push(tick.durationMs)
    }, 1000)
    const until = performance.now() + SECONDS * 1000
    const served: number[] = []
    let writesDone = 0
    const writeKinds = [
      (n: number) =>
        writer`UPDATE tg_groups SET title = ${`${title(n)} ${n % 5}`} WHERE telegram_id = ${-100_000 - (n % 1500)}`,
      (n: number) => writer`UPDATE tg_groups SET tag = ${`PoliTag${n}`} WHERE telegram_id = ${-100_000 - (n % 1500)}`,
      (n: number) => writer`UPDATE tg_groups SET hide = NOT hide WHERE telegram_id = ${-100_000 - (n % 1500)}`,
      (n: number) =>
        writer`UPDATE tg_groups SET link = ${`https://t.me/+rotated${n}`} WHERE telegram_id = ${-100_000 - (n % 1500)}`,
      (n: number) =>
        writer`INSERT INTO tg_group_label_relations (group_id, label_id) VALUES (${-100_000 - (n % 1500)}, ${241 + (n % 8)})
          ON CONFLICT DO NOTHING`,
      (n: number) =>
        writer`DELETE FROM tg_group_label_relations WHERE group_id = ${-100_000 - (n % 1500)} AND label_id > 240`,
      (n: number) => writer`UPDATE wa_groups SET title = ${`${title(n + 3)} WA`} WHERE group_id = ${1 + (n % waCount)}`,
      (n: number) =>
        writer`INSERT INTO tg_groups (telegram_id, title) VALUES (${-800_000 - n}, ${title(n)}) ON CONFLICT DO NOTHING`,
      // The group inserted ten writes ago.
      (n: number) => writer`DELETE FROM tg_groups WHERE telegram_id = ${-800_000 - (n - 11)}`,
      (n: number) =>
        writer`UPDATE common_group_labels SET label = ${`didattica.rinominata-${n}`} WHERE id = ${1 + (n % 240)}`,
    ]
    const writing = (async () => {
      for (let n = 0; performance.now() < until; n++) {
        await writeKinds[n % writeKinds.length](n)
        writesDone++
        await new Promise((resolve) => setTimeout(resolve, writeEveryMs))
      }
    })()
    // Two readers: one served (prepared mode), one comparing on the same snapshot.
    const reading = async (mode: Mode) => {
      for (let n = 0; performance.now() < until; n++) {
        const shape: Shape = n % 10 < 7 ? "web" : "bot"
        const { ms } = await time(() => search(shape, queries[n % queries.length], mode))
        if (mode === "prepared") served.push(ms)
      }
    }
    await Promise.all([writing, reading("prepared"), reading("compare")])
    clearInterval(ticker)
    const counters = preparedSearchState().counters
    // Settle, then check every query once more.
    await refreshOnce()
    for (const query of queries) for (const shape of ["web", "bot"] as const) await search(shape, query, "compare")
    const settled = preparedSearchState()
    report[name] = {
      seconds: SECONDS,
      writes: writesDone,
      writesPerSecond: Math.round((writesDone / SECONDS) * 10) / 10,
      hitShare: Math.round((counters.prepared / Math.max(1, counters.prepared + counters.fallback)) * 1000) / 1000,
      /** The share of served or compared searches that derived some groups live. */
      partialShare: Math.round((counters.partial / Math.max(1, counters.prepared + counters.compared)) * 1000) / 1000,
      servedLatency: summary(served),
      counters,
      refreshes: { n: refreshes.length, ms: summary(refreshes) },
      parity: {
        compared: settled.counters.compared,
        notReady: settled.counters.notReady,
        mismatches: settled.counters.mismatches,
      },
      breaker: settled.breaker,
    }
  }
  await replay("normalReplay", 3000)
  await replay("churnReplay", 25)

  console.log(JSON.stringify(report, null, 2))
} finally {
  try {
    await Promise.all([closeBackend?.(), writer.close()])
  } finally {
    await admin.unsafe(`DROP DATABASE ${database} WITH (FORCE)`)
    await admin.close()
  }
}

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message)
}
