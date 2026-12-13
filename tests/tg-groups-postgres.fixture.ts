import assert from "node:assert/strict"
import { SQL } from "bun"
import type { Context } from "@/trpc"

// The router imports the WebSocket server for leaveChat, which would start the whole backend: create does not use it.
Bun.plugin({
  name: "no-server",
  setup: (build) => {
    build.module("@/server", () => ({ loader: "object", exports: { WSS: {} } }))
  },
})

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
  const { DB } = await import("@/db") // Applies every migration.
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

  console.log(JSON.stringify({ checked }))
} finally {
  await closeBackend?.()
  await connection.close()
  await admin.unsafe(`DROP DATABASE ${database} WITH (FORCE)`)
  await admin.close()
}
