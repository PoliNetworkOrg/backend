import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { SQL } from "bun"
import type { Context } from "@/trpc"
import { migratedDb } from "./fixtures/migrated-db"
import { REGISTRY, recordingLog } from "./switches-fixtures"

// A disposable database on the integration server, with the fixed test credentials used in CI. Synthetic data only.
const config = { hostname: "127.0.0.1", port: Number(process.env.SEED_TEST_DB_PORT), username: "seed_test" }
const password = "seed_test"
const database = `switches_test_${process.pid}`
const admin = new SQL({ ...config, password, database: "postgres" })
await admin.unsafe(`CREATE DATABASE ${database}`)
const checked: string[] = []
let closeBackend: (() => Promise<void>) | undefined

const NAME = "tg-dashboard-actions"
const VARIABLE = "TG_DASHBOARD_ACTIONS"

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
  const { DB, SCHEMA } = await migratedDb()
  closeBackend = () => DB.$client.close()
  const { drizzle } = await import("drizzle-orm/bun-sql")
  const { appRouter } = await import("@/routers")
  const { switches } = await import("@/switches")
  const { SWITCHES } = await import("@/switches/registry")
  const { createSwitches } = await import("@/switches/service")
  const { createSwitchPgStore } = await import("@/switches/store-pg")
  const TABLE = SCHEMA.COMMON.switches

  const caller = (sub: string) =>
    appRouter.createCaller({
      auth: {
        kind: "token",
        actor: { kind: "user", sub, client: "admin", telegramId: null },
        scopes: new Set(["backend:admin"]),
      },
      access: {
        has: (_, permission) => ["audit:read", "switches:manage"].includes(permission),
        current: () => null,
        subjectBySub: () => undefined,
        subjectByTelegramId: () => undefined,
        status: () => ({ lastSyncAt: 1, fresh: true, generation: 1, subjects: 1 }),
      },
    } satisfies Context).switches
  /** Another process: its own memory, on the same database. */
  const another = () => {
    const { lines, log } = recordingLog()
    const store = createSwitchPgStore(DB)
    return { lines, service: createSwitches({ registry: SWITCHES, deletions: {}, store, log, now: () => new Date() }) }
  }
  /** One start with these variables: what is stored afterwards, and what the process answers. */
  const start = async (env: Record<string, string>) => {
    const { lines, service } = another()
    await (await service.start({ env })).stop()
    const [row] = await DB.select().from(TABLE)
    return { row, lines, on: service.isOn(NAME) }
  }

  assert.deepEqual(await start({}), { row: undefined, lines: [], on: true })
  checked.push("an unset variable stores nothing: the default counts")

  const first = await start({ [VARIABLE]: "off" })
  assert.deepEqual(
    [first.on, first.row?.on, first.row?.changedBy, first.row?.reason],
    [false, false, null, `Copied from ${VARIABLE}`]
  )
  const restarted = await start({ [VARIABLE]: "off" })
  assert.deepEqual(restarted.row, first.row)
  const flipped = await start({ [VARIABLE]: "on" })
  assert.deepEqual([flipped.on, flipped.row?.on, flipped.row?.changedBy], [true, true, null])
  await start({ [VARIABLE]: "off" })
  assert.equal((await start({})).on, false)
  checked.push("a variable keeps deciding at each start, and its last value stays once it is gone")

  const other = another()
  const running = await other.service.start({ env: {}, everyMs: 20 })
  await switches.refresh()
  assert.equal(switches.isOn(NAME), false)
  const change = { name: NAME, on: true, expected: false, reason: "The bot answers again" }
  const saved = await caller("usr_ada").set(change)
  assert.equal(switches.isOn(NAME), true)
  assert.deepEqual([saved.on, saved.changed?.bySub, saved.changed?.reason], [true, "usr_ada", change.reason])
  const until = Date.now() + 5_000
  while (!other.service.isOn(NAME) && Date.now() < until) await Bun.sleep(5)
  assert.equal(other.service.isOn(NAME), true)
  await running.stop()
  checked.push("a change counts at once in its own process, and in another one at its next read")

  const ignored = await start({ [VARIABLE]: "off" })
  assert.deepEqual([ignored.on, ignored.row?.changedBy], [true, "usr_ada"])
  assert.deepEqual(ignored.lines, ["info [SWITCHES] ignoring a variable: a person set the switch"])
  checked.push("a person's decision wins over the variable")

  const [event] = await DB.select().from(SCHEMA.COMMON.auditEvents)
  assert.deepEqual(
    [event?.action, event?.targetType, event?.targetId, event?.targetLabel, event?.reason, event?.input],
    ["switches.set", "switches.switch", NAME, "Telegram actions from Admin", change.reason, { name: NAME, on: true }]
  )
  assert.deepEqual([event?.before, event?.after], [{ on: false }, { on: true, wouldDelete: null }])
  checked.push("the audit log keeps the switch, both states and the reason")

  // Two people act on what they both saw, first on a stored value, then on a switch nobody ever changed.
  for (const stored of [true, false]) {
    if (!stored) await DB.delete(TABLE)
    for (let round = 0; round < 10; round++) {
      const expected = (await caller("usr_ada").list())[0]?.on ?? true
      const both = await Promise.allSettled(
        ["usr_ada", "usr_bob"].map((sub) => caller(sub).set({ ...change, on: !expected, expected }))
      )
      const refused = both.filter((result) => result.status === "rejected")
      assert.equal(refused.length, 1)
      assert.equal(refused[0]?.reason.code, "CONFLICT")
      assert.equal((await DB.select().from(TABLE))[0]?.on, !expected)
      if (!stored) await DB.delete(TABLE)
    }
  }
  checked.push("of two changes made on the same state one is refused, also when nothing was stored")

  // The runbook's statement, as written, on a switch without a row and on one a person turned on.
  const runbook = readFileSync("docs/operations/incident-runbook.md", "utf8")
  const statement = /```sql\n(INSERT INTO common_switches[\s\S]*?)```/.exec(runbook)?.[1] ?? assert.fail("no statement")
  for (const stored of [false, true]) {
    await DB.delete(TABLE)
    if (stored) await caller("usr_ada").set({ ...change, expected: true })
    await DB.$client.unsafe(statement)
    const after = await start({ [VARIABLE]: "on" })
    assert.deepEqual([after.on, after.row?.changedBy], [false, "database"])
  }
  checked.push("the runbook's SQL turns a switch off with or without a row, and a restart keeps it")

  // A table that can't be read: the late reads and the late copy fail, and none stays behind on its connection.
  const holder = new SQL({ ...config, password, database, max: 1 })
  const waiting = async () =>
    Number(
      (
        await admin.unsafe(
          `SELECT count(*) AS n FROM pg_stat_activity WHERE datname = '${database}' AND wait_event_type = 'Lock'`
        )
      )[0].n
    )
  await holder.begin(async (tx) => {
    await tx.unsafe("LOCK TABLE common_switches IN ACCESS EXCLUSIVE MODE")
    const blocked = createSwitches({
      registry: SWITCHES,
      deletions: {},
      store: createSwitchPgStore(DB),
      log: recordingLog().log,
      now: () => new Date(),
      limitMs: 200,
    })
    for (let round = 0; round < 3; round++) assert.equal(await blocked.isOnNow(NAME), false)
    await blocked.refresh()
    assert.equal(blocked.isOn(NAME), true)
    // Well before the 2 seconds PostgreSQL itself allows a statement.
    const deadline = Date.now() + 1_000
    while ((await waiting()) > 0 && Date.now() < deadline) await Bun.sleep(10)
    assert.equal(await waiting(), 0)
    await assert.rejects(blocked.start({ env: { [VARIABLE]: "on" } }), /no answer in 200 ms/)
    // The copy can't be cancelled from here: PostgreSQL ends it.
    const ended = Date.now() + 5_000
    while ((await waiting()) > 0 && Date.now() < ended) await Bun.sleep(50)
    assert.equal(await waiting(), 0)
  })
  await holder.close()
  checked.push("late reads are cancelled on the database, and a late copy fails the startup")

  // A database that stops answering: the pool is closed under a service that has read its values.
  const connection = new SQL({ ...config, password, database, max: 1 })
  const { log } = recordingLog()
  const lost = createSwitches({
    registry: { ...REGISTRY, [NAME]: SWITCHES[NAME] },
    deletions: {},
    store: createSwitchPgStore(drizzle({ client: connection }) as never),
    log,
    now: () => new Date(),
  })
  await caller("usr_ada").set({ ...change, expected: false })
  await DB.insert(TABLE).values({ name: "purge", on: true, changedBy: "usr_ada", changedAt: new Date() })
  await lost.refresh()
  assert.deepEqual([lost.isOn("purge"), await lost.isOnNow("purge")], [true, true])
  await connection.close()
  await lost.refresh()
  assert.deepEqual([lost.isOn("purge"), await lost.isOnNow("purge")], [true, false])
  checked.push("without the database the last values stay, and a deleting job's switch is off")

  console.log(JSON.stringify({ checked }))
} finally {
  await closeBackend?.()
  await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`)
  await admin.close()
}
