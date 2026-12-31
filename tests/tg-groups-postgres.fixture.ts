import assert from "node:assert/strict"
import { SQL } from "bun"
import type { Context } from "@/trpc"
import { migratedDb } from "./fixtures/migrated-db"

// A disposable database on the integration server, with the fixed test credentials used in CI.
const config = { hostname: "127.0.0.1", port: Number(process.env.SEED_TEST_DB_PORT), username: "seed_test" }
const password = "seed_test"
const database = `tg_groups_test_${process.pid}`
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
  const { DB } = await migratedDb() // Applies every migration first.
  closeBackend = () => DB.$client.close()

  const groups = (await import("@/routers/tg/groups")).default
  const bot = groups.createCaller({
    auth: {
      kind: "token",
      actor: { kind: "service", client: "telegram-bot" },
      scopes: new Set(["backend:tg:groups:sync"]),
    },
  } satisfies Context)

  const [{ id: exams }] = await connection`INSERT INTO common_group_labels (label, legacy_created_by_tg_id)
    VALUES ('Esami', 1) RETURNING id`
  const [{ id: course }] = await connection`INSERT INTO common_group_labels (label, legacy_created_by_tg_id)
    VALUES ('Corso', 1) RETURNING id`
  const group = async (telegramId: number, link: string, labelIds: number[]) => {
    await connection`INSERT INTO tg_groups (telegram_id, title, link) VALUES (${telegramId}, ${link}, ${link})`
    for (const labelId of labelIds)
      await connection`INSERT INTO tg_group_label_relations (group_id, label_id) VALUES (${telegramId}, ${labelId})`
  }
  const labelsOf = async (telegramId: number) =>
    (
      await connection`SELECT label_id FROM tg_group_label_relations WHERE group_id = ${telegramId} ORDER BY label_id`
    ).map((row: { label_id: number }) => row.label_id)
  const exists = async (telegramId: number) =>
    (await connection`SELECT 1 FROM tg_groups WHERE telegram_id = ${telegramId}`).length === 1
  // The router is called on its own here, so the action is the procedure name without the `tg.groups.` prefix.
  const lastEvent = async () => {
    const [event] = await connection`SELECT target_id, before #>> '{}' AS before, after #>> '{}' AS after
      FROM common_audit_events WHERE action = 'create' ORDER BY id DESC LIMIT 1`
    return { targetId: event.target_id, before: JSON.parse(event.before), after: JSON.parse(event.after) }
  }
  const pick = (states: { telegramId: number; labelIds?: number[] }[]) =>
    states.map(({ telegramId, labelIds }) => ({ telegramId, labelIds: labelIds?.sort((a, b) => a - b) }))

  // Another group with a label that must stay where it is.
  await group(-1, "https://t.me/other", [exams])
  await group(-2, "https://t.me/analisi", [exams, course])
  assert.deepEqual(await bot.create([{ title: "Analisi 1", telegramId: -1002, link: "https://t.me/analisi" }]), [-1002])
  assert.equal(await exists(-2), false)
  assert.deepEqual(await labelsOf(-2), [])
  assert.deepEqual(await labelsOf(-1002), [exams, course])
  assert.deepEqual(await labelsOf(-1), [exams])
  const migrated = await lastEvent()
  assert.equal(migrated.targetId, "-1002")
  assert.deepEqual(pick(migrated.before), [{ telegramId: -2, labelIds: [exams, course] }])
  assert.deepEqual(pick(migrated.after), [{ telegramId: -1002, labelIds: [exams, course] }])
  checked.push("a group that migrates to a supergroup keeps its labels, and the event names them")

  await group(-3, "https://t.me/fisica", [])
  assert.deepEqual(await bot.create([{ title: "Fisica", telegramId: -1003, link: "https://t.me/fisica" }]), [-1003])
  assert.equal(await exists(-3), false)
  assert.equal(await exists(-1003), true)
  assert.deepEqual(await labelsOf(-1003), [])
  const unlabelled = await lastEvent()
  assert.deepEqual(pick(unlabelled.before), [{ telegramId: -3, labelIds: [] }])
  assert.deepEqual(pick(unlabelled.after), [{ telegramId: -1003, labelIds: [] }])
  checked.push("a group without labels migrates without any")

  await group(-4, "https://t.me/chimica", [course])
  await group(-5, "https://t.me/geometria", [exams])
  assert.deepEqual(
    await bot.create([
      { title: "Chimica", telegramId: -1004, link: "https://t.me/chimica" },
      { title: "Geometria", telegramId: -1005, link: "https://t.me/geometria" },
      { title: "Nuovo", telegramId: -1006, link: "https://t.me/nuovo" },
    ]),
    [-1004, -1005, -1006]
  )
  assert.equal(await exists(-4), false)
  assert.equal(await exists(-5), false)
  assert.deepEqual(await labelsOf(-1004), [course])
  assert.deepEqual(await labelsOf(-1005), [exams])
  assert.deepEqual(await labelsOf(-1006), [])
  const batch = await lastEvent()
  assert.equal(batch.targetId, null)
  assert.deepEqual(pick(batch.before), [
    { telegramId: -4, labelIds: [course] },
    { telegramId: -5, labelIds: [exams] },
  ])
  // A group that did not migrate keeps the event's usual shape, without labels.
  assert.deepEqual(pick(batch.after), [
    { telegramId: -1004, labelIds: [course] },
    { telegramId: -1005, labelIds: [exams] },
    { telegramId: -1006, labelIds: undefined },
  ])
  checked.push("several groups migrating in one call each keep their own labels")

  assert.deepEqual(await bot.create([{ title: "Analisi I", telegramId: -1002, link: "https://t.me/analisi" }]), [-1002])
  assert.deepEqual(await labelsOf(-1002), [exams, course])
  const renamed = await lastEvent()
  assert.deepEqual(pick(renamed.before), [{ telegramId: -1002, labelIds: undefined }])
  assert.deepEqual(pick(renamed.after), [{ telegramId: -1002, labelIds: undefined }])
  checked.push("a group that only changed its title keeps its labels and the usual event")

  // The promotions confirmed in a group follow it: `both` was also confirmed in the new one already.
  const association = crypto.randomUUID()
  const [alone, both] = [crypto.randomUUID(), crypto.randomUUID()]
  await connection`INSERT INTO web_association_registry (id, state, creation_key) VALUES (${association}, '{}', 'k')`
  const promotion = async (id: string, telegramIds: number[]) => {
    const groups = telegramIds.map((telegramId) => ({ targetIndex: 0, telegramId, title: "Reti" }))
    const content = { targets: [{ kind: "courseAll", courseCode: 531 }], desiredAt: "2030-01-01T10:00:00.000Z" }
    await connection`INSERT INTO web_association_promotion
      (id, association_id, author_sub, author_name, status, content, resolution, desired_at, created_at, updated_at)
      SELECT ${id}, ${association}, 'a', 'A', 'approved', ${JSON.stringify(content)}::text::jsonb,
        ${JSON.stringify({ groups })}::text::jsonb, '2030-01-01T10:00Z', now(), now()`
    for (const telegramId of telegramIds)
      await connection`INSERT INTO web_association_promotion_group VALUES (${id}, ${telegramId}, '2030-01-01T10:00Z')`
  }
  await group(-7, "https://t.me/reti", [])
  await promotion(alone, [-7, -8])
  await promotion(both, [-7, -1007])
  await bot.create([{ title: "Reti", telegramId: -1007, link: "https://t.me/reti" }])
  const held = async (id: string) => ({
    groups: (
      await connection`SELECT telegram_id::int AS id FROM web_association_promotion_group
        WHERE promotion_id = ${id} AND at = '2030-01-01T10:00Z' ORDER BY 1`
    ).map((row: { id: number }) => row.id),
    confirmed: (
      await connection`SELECT (g->>'telegramId')::int AS id
        FROM web_association_promotion, jsonb_array_elements(resolution->'groups') g WHERE id = ${id}`
    ).map((row: { id: number }) => row.id),
  })
  assert.deepEqual(await held(alone), { groups: [-1007, -8], confirmed: [-1007, -8] })
  assert.deepEqual(await held(both), { groups: [-1007], confirmed: [-1007, -1007] })
  checked.push("the promotions confirmed in a group that migrates follow it")

  // The daily clicks follow it too: a day that both ids have is added up, and an equal WhatsApp id keeps its own.
  await group(-9, "https://t.me/logica", [])
  await connection`INSERT INTO common_group_signals_daily (platform, group_id, day, clicks) VALUES
    ('tg', -9, '2026-10-01', 4), ('tg', -9, '2026-10-02', 7), ('tg', -1009, '2026-10-02', 3), ('tg', -1, '2026-10-01', 5),
    ('wa', -9, '2026-10-01', 6)`
  await connection`INSERT INTO common_group_signals_daily (platform, group_id, day, clicks)
    SELECT 'tg', -9, '2010-01-01'::date + n, 1 FROM generate_series(1, 2500) n`
  await bot.create([{ title: "Logica", telegramId: -1009, link: "https://t.me/logica" }])
  const clicks =
    await connection`SELECT platform, group_id::int AS id, day::text, clicks FROM common_group_signals_daily
    WHERE day > '2026-01-01' ORDER BY platform, group_id, day`
  assert.deepEqual(
    clicks.map((row: Record<string, unknown>) => [row.platform, row.id, row.day, row.clicks]),
    [
      ["tg", -1009, "2026-10-01", 4],
      ["tg", -1009, "2026-10-02", 10],
      ["tg", -1, "2026-10-01", 5],
      ["wa", -9, "2026-10-01", 6],
    ]
  )
  const [years] = await connection`SELECT count(*)::int AS days FROM common_group_signals_daily
    WHERE platform = 'tg' AND group_id = -1009 AND day < '2026-01-01'`
  assert.equal(years.days, 2500)
  checked.push("the daily clicks of a group that migrates move to its new id")

  // It also keeps the date it was listed, even if the bot already knew the new id, and isn't counted as removed.
  await group(-10, "https://t.me/statistica", [])
  await group(-11, "https://t.me/ricerca", [])
  await group(-1011, "https://t.me/ricerca-nuovo", [])
  await connection`UPDATE tg_groups SET created_at = '2026-01-15T10:00:00Z' WHERE telegram_id IN (-10, -11)`
  await connection`INSERT INTO tg_removed_groups (telegram_id, added_at, removed_at)
    VALUES (-10, '2025-01-01T10:00:00Z', '2025-02-01T10:00:00Z')`
  await bot.create([
    { title: "Statistica", telegramId: -1010, link: "https://t.me/statistica" },
    { title: "Ricerca", telegramId: -1011, link: "https://t.me/ricerca" },
    { title: "Altro", telegramId: -1012, link: "https://t.me/altro" },
  ])
  const listed = await connection`SELECT telegram_id::int AS id, created_at < '2026-02-01' AS kept FROM tg_groups
    WHERE telegram_id IN (-1010, -1011, -1012) ORDER BY telegram_id DESC`
  assert.deepEqual(
    listed.map((row: { id: number; kept: boolean }) => [row.id, row.kept]),
    [
      [-1010, true],
      [-1011, true],
      [-1012, false],
    ]
  )
  const removals = await connection`SELECT telegram_id::int AS id, removed_at < '2025-03-01' AS earlier
    FROM tg_removed_groups WHERE telegram_id IN (-10, -11)`
  assert.deepEqual([...removals], [{ id: -10, earlier: true }])
  checked.push("a group that migrates keeps the date it was listed, and isn't counted as removed")

  // Exam links and suggestions follow it too. The new row was matched already: the old one's decision still counts.
  await group(-19, "https://t.me/algebra", [])
  await group(-1019, "https://t.me/algebra-new", [])
  await connection`INSERT INTO wa_groups (group_id, title) OVERRIDING SYSTEM VALUE VALUES (9, 'Algebra')`
  await connection`INSERT INTO tg_group_exam_links (group_id, exam_code, course_code, source, created_by_sub)
    VALUES (-19, '100001', 531, 'manual', 'usr_a'), (-19, '100002', null, 'matcher', null)`
  const suggest = (telegramId: number, value: string, status: string) =>
    connection`INSERT INTO common_group_suggestions
      (kind, platform, group_id, value, confidence, source, reason, status, decided_by, decided_at)
      VALUES ('exam', 'tg', ${telegramId}, ${value}, 'high', 'matcher', 'test', ${status},
        ${status === "pending" ? null : "usr_a"}, ${status === "pending" ? null : new Date()})`
  await suggest(-19, "100003", "rejected")
  await suggest(-19, "100004", "pending")
  await suggest(-19, "100005", "pending")
  await suggest(-1019, "100003", "pending")
  await suggest(-1019, "100005", "rejected")
  await bot.create([{ title: "Algebra", telegramId: -1019, link: "https://t.me/algebra" }])
  assert.equal(await exists(-19), false)
  assert.deepEqual(
    [
      ...(await connection`SELECT group_id::int AS id, exam_code, course_code, source, created_by_sub
        FROM tg_group_exam_links ORDER BY exam_code`),
    ],
    [
      { id: -1019, exam_code: "100001", course_code: 531, source: "manual", created_by_sub: "usr_a" },
      { id: -1019, exam_code: "100002", course_code: null, source: "matcher", created_by_sub: null },
    ]
  )
  assert.deepEqual(
    [
      ...(await connection`SELECT tg_group_id::int AS id, value, status, decided_by
        FROM common_group_suggestions ORDER BY value`),
    ],
    [
      { id: -1019, value: "100003", status: "rejected", decided_by: "usr_a" },
      { id: -1019, value: "100004", status: "pending", decided_by: null },
      { id: -1019, value: "100005", status: "rejected", decided_by: "usr_a" },
    ]
  )
  const linked = await lastEvent()
  assert.deepEqual(linked.before[0].examCodes, ["100001", "100002"])
  assert.deepEqual(linked.after[0].examCodes, ["100001", "100002"])
  checked.push("a group that migrates keeps its exam links and suggestions, decided ones first")

  // Both rows were matched. A person's refusal on either one beats what the matcher linked by itself on the other.
  await group(-20, "https://t.me/ottica", [])
  await group(-1020, "https://t.me/ottica-new", [])
  await connection`INSERT INTO tg_group_exam_links (group_id, exam_code, source, created_by_sub)
    VALUES (-20, '200002', 'matcher', null), (-1020, '200001', 'matcher', null), (-1020, '200003', 'matcher', null),
           (-1020, '200004', 'manual', 'usr_b')`
  const decided = (telegramId: number, value: string, status: string, by: string | null) =>
    connection`INSERT INTO common_group_suggestions
      (kind, platform, group_id, value, confidence, source, reason, status, decided_by, decided_at)
      VALUES ('exam', 'tg', ${telegramId}, ${value}, 'exact', 'matcher', 'test', ${status}, ${by}, now())`
  await decided(-20, "200001", "rejected", "usr_a")
  await decided(-1020, "200001", "accepted", null)
  await decided(-20, "200002", "accepted", null)
  await decided(-1020, "200002", "rejected", "usr_b")
  await decided(-1020, "200003", "accepted", null)
  await decided(-20, "200004", "rejected", "usr_a")
  await decided(-1020, "200004", "accepted", "usr_b")
  await bot.create([{ title: "Ottica", telegramId: -1020, link: "https://t.me/ottica" }])
  assert.deepEqual(
    [...(await connection`SELECT exam_code FROM tg_group_exam_links WHERE group_id = -1020 ORDER BY 1`)].map(
      (row) => row.exam_code
    ),
    ["200003", "200004"]
  )
  assert.deepEqual(
    [
      ...(await connection`SELECT value, status, decided_by AS by FROM common_group_suggestions
        WHERE tg_group_id = -1020 ORDER BY value`),
    ],
    [
      { value: "200001", status: "rejected", by: "usr_a" },
      { value: "200002", status: "rejected", by: "usr_b" },
      { value: "200003", status: "accepted", by: null },
      { value: "200004", status: "accepted", by: "usr_b" },
    ]
  )
  assert.deepEqual((await lastEvent()).after[0].examCodes, ["200003", "200004"])
  checked.push("a person's refusal on either row outlives an automatic link when a group migrates")

  // The same for labels: a refusal on either row takes away what the matcher gave, but not what a person did.
  const labelIds: number[] = []
  for (const name of ["old-auto", "new-auto", "by-hand", "agreed"])
    labelIds.push(
      (
        await connection`INSERT INTO common_group_labels (label, color, created_by_sub)
          VALUES (${`moving.${name}`}, '#ffffff', 'test') RETURNING id`
      )[0].id
    )
  const [oldAuto, newAuto, byHand, agreed] = labelIds
  await group(-25, "https://t.me/label-move", [oldAuto, byHand, agreed])
  await group(-1025, "https://t.me/label-move-new", [newAuto])
  const labelDecided = (telegramId: number, value: string, status: string, by: string | null) =>
    connection`INSERT INTO common_group_suggestions
      (kind, platform, group_id, value, confidence, source, reason, status, decided_by, decided_at)
      VALUES ('label', 'tg', ${telegramId}, ${value}, 'exact', 'matcher', 'test', ${status}, ${by}, now())`
  await labelDecided(-25, "moving.old-auto", "accepted", null)
  await labelDecided(-1025, "moving.old-auto", "rejected", "usr_b")
  await labelDecided(-1025, "moving.new-auto", "accepted", null)
  await labelDecided(-25, "moving.new-auto", "rejected", "usr_a")
  await labelDecided(-1025, "moving.by-hand", "rejected", "usr_b")
  await labelDecided(-25, "moving.agreed", "accepted", null)
  await bot.create([{ title: "Etichette", telegramId: -1025, link: "https://t.me/label-move" }])
  assert.deepEqual(
    [...(await connection`SELECT label_id AS id FROM tg_group_label_relations WHERE group_id = -1025 ORDER BY 1`)].map(
      (row) => row.id
    ),
    [byHand, agreed]
  )
  assert.deepEqual((await lastEvent()).after[0].labelIds, [byHand, agreed])
  checked.push("a person's refusal on either row outlives an automatic label when a group migrates")

  // The links follow the same rule, with or without a suggestion next to them.
  await group(-30, "https://t.me/statica", [])
  await group(-1030, "https://t.me/statica-new", [])
  await connection`INSERT INTO tg_group_exam_links (group_id, exam_code, course_code, source, created_by_sub)
    VALUES (-30, '300001', 531, 'manual', 'usr_a'), (-1030, '300001', null, 'matcher', null),
           (-30, '300002', null, 'manual', 'usr_a'),
           (-1030, '300003', null, 'manual', 'usr_b'),
           (-30, '300004', 531, 'manual', 'usr_a'), (-1030, '300004', 532, 'manual', 'usr_b'),
           (-30, '300005', 531, 'manual', 'usr_a')`
  await suggest(-1030, "300005", "pending") // The matcher proposed on the new row what a person linked on the old one.
  await suggest(-1030, "300006", "pending")
  await decided(-1030, "300002", "rejected", "usr_b")
  await decided(-30, "300003", "rejected", "usr_a")
  await bot.create([{ title: "Statica", telegramId: -1030, link: "https://t.me/statica" }])
  assert.deepEqual(
    [
      ...(await connection`SELECT exam_code AS exam, course_code AS course, source, created_by_sub AS by
        FROM tg_group_exam_links WHERE group_id = -1030 ORDER BY 1`),
    ],
    [
      { exam: "300001", course: 531, source: "manual", by: "usr_a" },
      { exam: "300003", course: null, source: "manual", by: "usr_b" },
      { exam: "300004", course: 532, source: "manual", by: "usr_b" },
      { exam: "300005", course: 531, source: "manual", by: "usr_a" },
    ]
  )
  assert.deepEqual(
    [
      ...(await connection`SELECT value, status, decided_by AS by FROM common_group_suggestions
        WHERE tg_group_id = -1030 ORDER BY 1`),
    ],
    [
      { value: "300002", status: "rejected", by: "usr_b" },
      { value: "300005", status: "accepted", by: "usr_a" },
      { value: "300006", status: "pending", by: null },
    ]
  )
  checked.push("a person's link beats an automatic one when a group migrates, and the new group's people the old one's")

  // A refusal while the group migrates either moves with it or is refused: it never gets lost.
  const { decide } = await import("@/groups/suggestions")
  for (let id = 40; id < 60; id++) {
    await group(-id, `https://t.me/moving${id}`, [])
    await suggest(-id, "400001", "pending")
    const [{ id: suggestion }] = await connection`SELECT id FROM common_group_suggestions WHERE tg_group_id = ${-id}`
    const [decision] = await Promise.all([
      decide(DB, { can: () => true, sub: "usr_a" }, suggestion, "rejected"),
      bot.create([{ title: "Moving", telegramId: -1000 - id, link: `https://t.me/moving${id}` }]),
    ])
    const [{ status }] = await connection`SELECT status FROM common_group_suggestions WHERE tg_group_id = ${-1000 - id}`
    assert.equal(status, decision.status === "done" ? "rejected" : "pending")
    assert.ok(decision.status === "done" || decision.reason === "not_found", String(decision.reason))
  }
  checked.push("a refusal during the migration is not lost")

  console.log(JSON.stringify({ checked }))
} finally {
  await closeBackend?.()
  await connection.close()
  await admin.unsafe(`DROP DATABASE ${database} WITH (FORCE)`)
  await admin.close()
}
