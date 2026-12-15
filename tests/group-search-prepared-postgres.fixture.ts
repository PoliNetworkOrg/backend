import assert from "node:assert/strict"
import type { SQL } from "bun"
import { rejection, withMigrationDatabase } from "./fixtures/migration-postgres"

const MIGRATION = "0076_group_search_prepared"
const checked: string[] = []
const measured: Record<string, unknown> = {}

type Invalidation = [platform: string | null, sourceId: number | null]

await withMigrationDatabase("group_search_prepared", async (db) => {
  const { sql } = db
  await db.migrateBefore(MIGRATION)
  // Groups from before the migration: accents, ligatures, camel-case tags, labels on both platforms, a hidden group.
  await sql`INSERT INTO common_group_labels (label, created_by_sub) VALUES
    ('didattica.ing-ind-inf.lt.ingegneria-informatica.26-27', 'fixture'), ('leonardo', 'fixture'), ('ita', 'fixture'),
    ('Città-Studi', 'fixture')`
  const labelId = async (label: string) =>
    (await sql`SELECT id FROM common_group_labels WHERE label = ${label}`)[0].id as number
  await sql`INSERT INTO tg_groups (telegram_id, title, tag, link, hide) VALUES
    (-1001, 'Ingegneria Informatica 2026/2027', 'IngInf2627', 'https://t.me/+a', false),
    (-1002, 'Lab Süd – Prof. Groß', NULL, NULL, false),
    (-1003, 'Ægis ﬁnance', 'PoliÆgis', NULL, true),
    (-1004, '???', NULL, NULL, false),
    (7, 'Basi di Dati', 'basiDiDati', NULL, false)`
  await sql`INSERT INTO wa_groups (group_id, title, link) OVERRIDING SYSTEM VALUE VALUES
    (7, 'Basi di Dati (WhatsApp)', 'https://chat.whatsapp.com/x'), (8, 'Analisi I', NULL)`
  const [informatica, leonardo, ita, cittaStudi] = await Promise.all(
    ["didattica.ing-ind-inf.lt.ingegneria-informatica.26-27", "leonardo", "ita", "Città-Studi"].map(labelId)
  )
  await sql`INSERT INTO tg_group_label_relations (group_id, label_id) VALUES
    (-1001, ${informatica}), (-1001, ${leonardo}), (-1001, ${ita}), (7, ${cittaStudi})`
  await sql`INSERT INTO wa_group_label_relations (group_id, label_id) VALUES (7, ${leonardo}), (8, ${ita})`

  await db.migrateAll()
  const ready = async (version = 1) => (await sql`SELECT common_group_search_ready(${version}) AS ok`)[0].ok as boolean
  const invalidations = async (): Promise<Invalidation[]> =>
    (
      await sql`SELECT platform, source_id FROM common_group_search_invalidations ORDER BY platform NULLS FIRST, source_id NULLS FIRST, id`
    ).map((row: { platform: string | null; source_id: string | null }) => [
      row.platform,
      row.source_id === null ? null : Number(row.source_id),
    ])
  assert.equal(await ready(), false)
  assert.deepEqual(await invalidations(), [[null, null]])
  assert.equal((await sql`SELECT count(*)::int AS n FROM common_group_search_prepared`)[0].n, 0)
  checked.push("the upgrade starts dirty and not ready, with nothing prepared")

  assert.match(await rejection(sql`SELECT common_group_search_refresh()`), /REPEATABLE READ/)
  const refresh = async (connection: SQL = sql) => {
    const reserved = await connection.reserve()
    try {
      await reserved.unsafe("BEGIN ISOLATION LEVEL REPEATABLE READ")
      const [{ result }] = await reserved`SELECT common_group_search_refresh() AS result`
      await reserved.unsafe("COMMIT")
      return result
    } catch (error) {
      await reserved.unsafe("ROLLBACK")
      throw error
    } finally {
      reserved.release()
    }
  }
  assert.deepEqual(await refresh(), { status: "refreshed", formatVersion: 1, rows: 7, invalidations: 1 })
  assert.equal(await ready(), true)
  assert.equal(await ready(2), false)
  const prepared = await sql`
    SELECT platform, source_id::float8 AS id, format_version, labels, search_title, words, other_words
    FROM common_group_search_prepared ORDER BY platform, source_id`
  const source = await sql`
    SELECT platform, source_id::float8 AS id, 1 AS format_version, labels, search_title, words, other_words
    FROM common_group_search_source ORDER BY platform, source_id`
  assert.deepEqual(prepared, source)
  const row = (platform: string, id: number) =>
    prepared.find((r: { platform: string; id: number }) => r.platform === platform && r.id === id)
  assert.deepEqual(row("tg", -1001), {
    platform: "tg",
    id: -1001,
    format_version: 1,
    labels: ["didattica.ing-ind-inf.lt.ingegneria-informatica.26-27", "ita", "leonardo"],
    search_title: "ingegneria informatica 2026/2027",
    words:
      "ingegneria informatica 2026 2027 ing inf2627 didattica ing ind inf lt ingegneria informatica 26 27 ita leonardo",
    other_words: [
      "ing",
      "inf2627",
      "didattica",
      "ing",
      "ind",
      "inf",
      "lt",
      "ingegneria",
      "informatica",
      "26",
      "27",
      "ita",
      "leonardo",
    ],
  })
  assert.equal(row("tg", -1002).search_title, "lab sud - prof. gross")
  assert.equal(row("tg", -1003).words, "aegis finance poli aegis")
  assert.deepEqual([row("tg", -1004).words, row("tg", -1004).other_words], ["", []])
  assert.deepEqual(row("wa", 7).labels, ["leonardo"])
  assert.deepEqual(row("tg", 7).other_words, ["basi", "di", "dati", "citta", "studi"])
  // Every word list is the words of the title followed by the other words, as the live query builds them.
  for (const r of prepared) {
    const titleWords = r.search_title.replace(/[^\p{L}\p{N}]+/gu, " ").trim()
    assert.equal(r.words, [titleWords, ...r.other_words].filter(Boolean).join(" "), `${r.platform} ${r.id}`)
  }
  checked.push("a refresh in REPEATABLE READ builds the derived rows of both platforms and clears the dirty marker")

  // The live search's own derivation, run on this database (src/groups/search.ts with the injected executor).
  Object.assign(process.env, {
    NODE_ENV: "test",
    LOG_LEVEL: "silent",
    DB_HOST: "127.0.0.1",
    DB_PORT: process.env.SEED_TEST_DB_PORT,
    DB_USER: "seed_test",
    DB_PASS: "seed_test",
    DB_NAME: db.name,
    ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  })
  const { DB } = await import("@/db")
  try {
    const { searchGroups } = await import("@/groups/search")
    for (const query of ["ingegneria", "basi", "lab", "aegis", "analisi"]) {
      const found = await searchGroups({ query, limit: 50, includeHidden: true, platforms: ["tg", "wa"] }, { db: DB })
      assert.ok(found.length > 0, query)
      for (const group of found) {
        const p = row(group.type, group.id)
        assert.deepEqual(
          { labels: group.labels, title: group.searchText?.title, otherWords: group.searchText?.otherWords },
          { labels: p.labels, title: p.search_title, otherWords: p.other_words },
          `${query}: ${group.type} ${group.id}`
        )
      }
    }
  } finally {
    await DB.$client.close()
  }
  checked.push("prepared labels, folded titles and other words equal what the live search derives")

  // Trigger coverage. Each step starts from an empty invalidation set and lists what it appended.
  const appended = async (change: () => Promise<unknown>) => {
    await sql`DELETE FROM common_group_search_invalidations`
    await change()
    return invalidations()
  }
  const cases: [string, () => Promise<unknown>, Invalidation[]][] = [
    ["tg insert", () => sql`INSERT INTO tg_groups (telegram_id, title) VALUES (-2001, 'Nuovo')`, [["tg", -2001]]],
    ["tg title", () => sql`UPDATE tg_groups SET title = 'Nuovo gruppo' WHERE telegram_id = -2001`, [["tg", -2001]]],
    ["tg tag", () => sql`UPDATE tg_groups SET tag = 'NuovoTag' WHERE telegram_id = -2001`, [["tg", -2001]]],
    ["tg same title", () => sql`UPDATE tg_groups SET title = title, tag = tag WHERE telegram_id = -2001`, []],
    [
      "tg link, visibility and timestamps",
      () =>
        sql`UPDATE tg_groups SET link = 'https://t.me/+n', hide = true, updated_at = now() WHERE telegram_id = -2001`,
      [],
    ],
    ["tg update of nothing", () => sql`UPDATE tg_groups SET title = 'x' WHERE telegram_id = 0`, []],
    [
      "tg key change",
      () => sql`UPDATE tg_groups SET telegram_id = -2002 WHERE telegram_id = -2001`,
      [
        ["tg", -2002],
        ["tg", -2001],
      ],
    ],
    [
      "tg bulk insert",
      () => sql`INSERT INTO tg_groups (telegram_id, title) SELECT -3000 - n, 'Bulk ' || n FROM generate_series(1, 3) n`,
      [
        ["tg", -3003],
        ["tg", -3002],
        ["tg", -3001],
      ],
    ],
    // One from the group, one from its cascaded label rows.
    [
      "tg delete cascading to labels",
      () => sql`DELETE FROM tg_groups WHERE telegram_id = 7`,
      [
        ["tg", 7],
        ["tg", 7],
      ],
    ],
    [
      "wa insert",
      () => sql`INSERT INTO wa_groups (group_id, title) OVERRIDING SYSTEM VALUE VALUES (20, 'Fisica')`,
      [["wa", 20]],
    ],
    ["wa title", () => sql`UPDATE wa_groups SET title = 'Fisica I' WHERE group_id = 20`, [["wa", 20]]],
    [
      "wa link and visibility",
      () => sql`UPDATE wa_groups SET link = 'https://chat.whatsapp.com/y', hide = true WHERE group_id = 20`,
      [],
    ],
    [
      "label added",
      () => sql`INSERT INTO wa_group_label_relations (group_id, label_id) VALUES (20, ${ita})`,
      [["wa", 20]],
    ],
    [
      "label relation touched",
      () => sql`UPDATE wa_group_label_relations SET updated_at = now() WHERE group_id = 20`,
      [],
    ],
    [
      "label moved to another group",
      () => sql`UPDATE wa_group_label_relations SET group_id = 7 WHERE group_id = 20 AND label_id = ${ita}`,
      [
        ["wa", 7],
        ["wa", 20],
      ],
    ],
    [
      "label removed",
      () => sql`DELETE FROM tg_group_label_relations WHERE group_id = -1001 AND label_id = ${ita}`,
      [["tg", -1001]],
    ],
    [
      "label renamed",
      () => sql`UPDATE common_group_labels SET label = 'leonardo-campus' WHERE id = ${leonardo}`,
      [
        ["tg", -1001],
        ["wa", 7],
      ],
    ],
    [
      "label recolored",
      () => sql`UPDATE common_group_labels SET color = '#000000', description = 'x' WHERE id = ${leonardo}`,
      [],
    ],
    ["new label", () => sql`INSERT INTO common_group_labels (label, created_by_sub) VALUES ('nuova', 'fixture')`, []],
    ["wa delete", () => sql`DELETE FROM wa_groups WHERE group_id = 20`, [["wa", 20]]],
  ]
  for (const [name, change, expected] of cases) {
    const got = await appended(change)
    assert.deepEqual(
      got.sort(([a, x], [b, y]) => String(a).localeCompare(String(b)) || Number(x) - Number(y)),
      expected.sort(([a, x], [b, y]) => String(a).localeCompare(String(b)) || Number(x) - Number(y)),
      name
    )
  }
  assert.deepEqual(
    await appended(() =>
      sql
        .begin(async (tx) => {
          await tx`UPDATE tg_groups SET title = 'Annullato' WHERE telegram_id = -1002`
          await tx`SELECT 1/0`
        })
        .catch(() => undefined)
    ),
    []
  )
  checked.push(
    "inserts, deletes, key, title, tag, label and relationship changes append an invalidation; link, visibility, timestamps, unchanged text and rollbacks do not"
  )

  assert.deepEqual(await appended(() => sql`TRUNCATE wa_group_label_relations`), [["wa", null]])
  const truncated = await appended(() => sql`TRUNCATE tg_groups CASCADE`)
  assert.deepEqual(truncated, [
    ["tg", null],
    ["tg", null],
  ])
  checked.push("truncation, cascades included, invalidates the whole platform")

  // Refresh races, on two connections.
  await refresh()
  await sql`INSERT INTO tg_groups (telegram_id, title) VALUES (-4001, 'Prima')`
  await refresh()
  assert.equal(await ready(), true)
  const worker = await sql.reserve()
  const other = await sql.reserve()
  try {
    // A change committed after the refresh's snapshot: its invalidation survives the refresh.
    await worker.unsafe("BEGIN ISOLATION LEVEL REPEATABLE READ")
    await worker`SELECT 1`
    await sql`UPDATE tg_groups SET title = 'Dopo' WHERE telegram_id = -4001`
    const [{ result: late }] = await worker`SELECT common_group_search_refresh() AS result`
    await worker.unsafe("COMMIT")
    assert.equal(late.invalidations, 0)
    assert.equal(await ready(), false)
    assert.equal(
      (await sql`SELECT search_title FROM common_group_search_prepared WHERE source_id = -4001`)[0].search_title,
      "prima"
    )
    await refresh()
    assert.equal(
      (await sql`SELECT search_title FROM common_group_search_prepared WHERE source_id = -4001`)[0].search_title,
      "dopo"
    )
    assert.equal(await ready(), true)
    checked.push("an invalidation committed after the refresh's snapshot survives it and keeps the search not ready")

    // A writer that started before the refresh and commits after it.
    await other.unsafe("BEGIN")
    await other`UPDATE tg_groups SET title = 'Lento' WHERE telegram_id = -4001`
    await refresh()
    assert.equal(await ready(), true)
    await other.unsafe("COMMIT")
    assert.equal(await ready(), false)
    await refresh()
    checked.push("a writer committing after a refresh leaves its invalidation for the next one")

    // One worker at a time, and a refresh from an older snapshot fails instead of writing older rows.
    await worker.unsafe("BEGIN ISOLATION LEVEL REPEATABLE READ")
    assert.equal((await worker`SELECT common_group_search_refresh() AS result`)[0].result.status, "refreshed")
    assert.deepEqual(await refresh(), { status: "busy" })
    await worker.unsafe("COMMIT")
    await sql`UPDATE tg_groups SET title = 'Ancora' WHERE telegram_id = -4001`
    await worker.unsafe("BEGIN ISOLATION LEVEL REPEATABLE READ")
    await worker`SELECT 1`
    await refresh()
    const stale = await rejection(worker`SELECT common_group_search_refresh()`)
    await worker.unsafe("ROLLBACK")
    assert.match(stale, /could not serialize/)
    assert.equal(
      (await sql`SELECT search_title FROM common_group_search_prepared WHERE source_id = -4001`)[0].search_title,
      "ancora"
    )
    checked.push("a second worker is told busy, and a refresh from a stale snapshot fails with a serialization error")
  } finally {
    worker.release()
    other.release()
  }

  // Write cost of the triggers, and the full refresh, on 2,000 groups with two labels each.
  const started = performance.now()
  await sql`INSERT INTO tg_groups (telegram_id, title, tag) SELECT -10000 - n, 'Corso ' || n, 'Tag' || n FROM generate_series(1, 2000) n`
  await sql`INSERT INTO tg_group_label_relations (group_id, label_id) SELECT -10000 - n, l FROM generate_series(1, 2000) n, unnest(ARRAY[${informatica}, ${ita}]::int[]) l`
  measured.bulkInsertMs = Math.round(performance.now() - started)
  const timed = performance.now()
  const result = await refresh()
  measured.refresh = { ms: Math.round(performance.now() - timed), rows: result.rows }
  const perUpdate = async () => {
    const updates = performance.now()
    for (let n = 1; n <= 200; n++) await sql`UPDATE tg_groups SET updated_at = now() WHERE telegram_id = ${-10000 - n}`
    return +((performance.now() - updates) / 200).toFixed(3)
  }
  await perUpdate() // warm-up
  await sql`ALTER TABLE tg_groups DISABLE TRIGGER common_group_search_update`
  const withoutTrigger = await perUpdate()
  await sql`ALTER TABLE tg_groups ENABLE TRIGGER common_group_search_update`
  measured.unrelatedUpdateMs = { withoutTrigger, withTrigger: await perUpdate() }
  assert.equal(await ready(), true)
})

await withMigrationDatabase("group_search_prepared_fresh", async (db) => {
  await db.migrateAll()
  const [state] = await db.sql`SELECT format_version, refreshed_at, rows FROM common_group_search_state`
  assert.deepEqual(state, { format_version: null, refreshed_at: null, rows: 0 })
  const [{ n }] = await db.sql`SELECT count(*)::int AS n FROM pg_trigger WHERE tgname LIKE 'common_group_search_%'`
  assert.equal(n, 19)
  assert.equal((await db.sql`SELECT common_group_search_ready(1) AS ok`)[0].ok, false)
  checked.push("a fresh install has the tables, 19 triggers and a dirty marker")
})

console.log(JSON.stringify({ checked, measured }))
