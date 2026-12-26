import assert from "node:assert/strict"
import { SQL } from "bun"
import { migratedDb } from "./fixtures/migrated-db"

// A disposable database on the integration server, with the fixed test credentials used in CI.
const config = { hostname: "127.0.0.1", port: Number(process.env.SEED_TEST_DB_PORT), username: "seed_test" }
const password = "seed_test"
const database = `group_clicks_test_${process.pid}`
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
  })
  const { DB, SCHEMA } = await migratedDb()
  closeBackend = () => DB.$client.close()
  const { loadClickData } = await import("@/groups/clicks-store")
  const { createClickSignals, groupSignals } = await import("@/groups/signals")
  const { searchGroups } = await import("@/groups/search")
  const { switches } = await import("@/switches")

  // Just after midnight of 21 August in Rome, still the 20th in UTC: the last complete day is 20 August.
  const now = new Date("2027-08-20T22:30:00Z")
  const COURSE = "didattica.ing-ind-inf.lt.ingegneria-informatica"
  await connection`INSERT INTO common_group_labels ${connection(
    [`${COURSE}.27-28`, `${COURSE}.26-27`, "leonardo"].map((label) => ({ label, created_by_sub: "clicks-fixture" }))
  )}`
  await connection`INSERT INTO tg_groups (telegram_id, title, link, created_at) VALUES
    (7, 'Informatica 27/28', 'https://t.me/+c7', '2027-08-18T22:30:00Z'),
    (8, 'Informatica 26/27', 'https://t.me/+c8', '2026-07-01T10:00:00Z'),
    (9, 'Fisica Tecnica', 'https://t.me/+c9', '2027-08-20T22:10:00Z'),
    (10, 'Fisica Tecnica', 'https://t.me/+c10', '2025-01-01T10:00:00Z'),
    (12, 'Meccanica', 'https://t.me/+c12', '2025-01-01T10:00:00Z'),
    (13, 'Meccanica', 'https://t.me/+c13', '2025-01-01T10:00:00Z')`
  await connection`INSERT INTO wa_groups (group_id, title, link, created_at) OVERRIDING SYSTEM VALUE
    VALUES (7, 'Analisi', 'https://chat.whatsapp.com/c7', '2025-01-01T10:00:00Z')`
  const label = (id: number, name: string) =>
    connection`INSERT INTO tg_group_label_relations (group_id, label_id)
      SELECT ${id}, id FROM common_group_labels WHERE label = ${name}`
  await label(7, `${COURSE}.27-28`)
  await label(7, "leonardo")
  await label(8, `${COURSE}.26-27`)
  await connection`INSERT INTO common_group_signals_daily (platform, group_id, day, clicks) VALUES
    ('tg', 8, '2026-08-21', 30), ('tg', 8, '2026-08-22', 99), ('tg', 8, '2026-07-22', 98), ('tg', 8, '2026-07-23', 31),
    ('tg', 10, '2027-08-21', 97), ('tg', 10, '2027-08-20', 4), ('tg', 10, '2027-08-19', 3), ('tg', 10, '2027-07-22', 2),
    ('tg', 10, '2027-07-21', 96), ('wa', 7, '2027-08-20', 1), ('tg', 404, '2027-08-20', 5)`

  const data = await loadClickData(now, new AbortController().signal)
  assert.deepEqual(data.groups.get("tg:7"), { listedDays: 2, cohorts: [`${COURSE}.27-28`], recent: [], lastYear: [] })
  assert.deepEqual(data.groups.get("tg:8")?.lastYear, [
    { age: 0, clicks: 30 },
    { age: 29, clicks: 31 },
  ])
  assert.equal(data.groups.get("tg:9")?.listedDays, 0)
  assert.deepEqual(data.groups.get("tg:10")?.recent, [
    { age: 0, clicks: 4 },
    { age: 1, clicks: 3 },
    { age: 29, clicks: 2 },
  ])
  assert.equal(data.collectedDays, 395)
  checked.push("the window is the last 30 complete days in Rome, and the same days a year earlier")

  assert.deepEqual(data.groups.get("wa:7")?.recent, [{ age: 0, clicks: 1 }])
  assert.equal(data.groups.size, 7)
  checked.push("equal ids stay apart by platform, and a deleted group's clicks are left out")

  // Two equal titles: the order is by platform and id until the clicks tell them apart.
  const signals = createClickSignals({ now: () => now })
  const search = (query: string, extra: Parameters<typeof searchGroups>[1] = {}) =>
    searchGroups({ query, limit: 20, includeHidden: false, platforms: ["tg", "wa"] }, { now, ...extra })
  await connection`INSERT INTO common_group_signals_daily (platform, group_id, day, clicks)
    SELECT 'tg', 13, '2027-08-20'::date - n, 40 FROM generate_series(0, 4) n`
  assert.equal(switches.isOn("groups-click-signals"), false)
  const off = await search("meccanica")
  assert.deepEqual(
    off.map((group) => [group.id, group.score.signals, "badges" in group]),
    [
      [12, 0, false],
      [13, 0, false],
    ]
  )
  for (const mode of ["live", "prepared", "compare"] as const) {
    const on = await search("meccanica", { signals, serving: { mode, percent: 100 } })
    assert.deepEqual(
      on.map((group) => [group.id, group.badges]),
      [
        [13, ["popular"]],
        [12, undefined],
      ],
      mode
    )
  }
  checked.push("off ignores what is stored; on ranks equal matches by clicks and marks the popular ones")

  const cohorts = await signals.features(["tg:7", "tg:8", "tg:9", "wa:7"])
  assert.ok((cohorts.get("tg:7")?.clicks ?? 0) > (cohorts.get("tg:9")?.clicks ?? 0), JSON.stringify([...cohorts]))
  checked.push("a new cohort's group starts from the previous one's clicks a year earlier")

  assert.equal((await groupSignals().features(["tg:13"])).size, 0)
  await DB.insert(SCHEMA.COMMON.switches).values({
    name: "groups-click-signals",
    on: true,
    changedBy: "usr_ada",
    changedAt: new Date(),
  })
  await switches.refresh()
  assert.notEqual((await groupSignals().features(["tg:13"])).size, 0)
  await connection`ALTER TABLE common_group_signals_daily RENAME TO signals_away`
  const broken = createClickSignals({ now: () => now })
  assert.deepEqual(
    (await search("meccanica", { signals: broken })).map((group) => group.id),
    [12, 13]
  )
  await connection`ALTER TABLE signals_away RENAME TO common_group_signals_daily`
  checked.push("a search still answers when the clicks can't be read")

  for (const values of [`('fb', 1, '2027-01-01', 1)`, `('tg', 1, '2027-01-01', -1)`])
    await assert.rejects(connection.unsafe(`INSERT INTO common_group_signals_daily VALUES ${values}`), /check/)
  const columns = await connection`SELECT column_name AS name FROM information_schema.columns
    WHERE table_name = 'common_group_signals_daily' ORDER BY ordinal_position`
  assert.deepEqual(
    columns.map((column: { name: string }) => column.name),
    ["platform", "group_id", "day", "clicks"]
  )
  checked.push("the table holds one total per group and day, and nothing else")

  console.log(JSON.stringify({ checked }))
} finally {
  await closeBackend?.()
  await connection.close()
  await admin.unsafe(`DROP DATABASE ${database} WITH (FORCE)`)
  await admin.close()
}
