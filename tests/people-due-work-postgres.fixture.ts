import assert from "node:assert/strict"
import { SQL } from "bun"
import { eq } from "drizzle-orm"
import { drizzle } from "drizzle-orm/bun-sql"
import { migrate } from "drizzle-orm/bun-sql/migrator"
import { schema } from "@/db/schema"
import { counters, invites, mail, roleCommands } from "@/db/schema/people"
import { createPeopleService } from "@/people/service"
import { createPeoplePgStore } from "@/people/store-pg"
import type { Viewer } from "@/people/types"
import { fakeAuth } from "./people-auth"

const connection = {
  hostname: "127.0.0.1",
  port: Number(process.env.SEED_TEST_DB_PORT),
  username: "seed_test",
  password: "seed_test",
}
const admin = new SQL({ ...connection, database: "postgres" })
const databaseName = `people_due_work_test_${process.pid}`
await admin.unsafe(`CREATE DATABASE ${databaseName}`)
const client = new SQL({ ...connection, database: databaseName })
/** Every statement Drizzle sends, in order. */
const queries: string[] = []
const db = drizzle({ client, schema, logger: { logQuery: (query) => queries.push(query) } })
/** Another session, to hold People's lock while this one reads. */
const holder = new SQL({ ...connection, database: databaseName, max: 1 })
const checked: string[] = []

const hr: Viewer = {
  sub: "hr",
  telegramId: null,
  can: () => true,
  holdsRole: () => false,
  access: () => null,
  linkedTelegram: () => null,
  entraObjectId: () => null,
}
let clock = new Date("2026-10-18T10:00:00Z")
const advance = (ms: number) => {
  clock = new Date(clock.getTime() + ms)
}
const timeout = <T>(promise: Promise<T>, ms: number, what: string) =>
  Promise.race([
    promise,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${what} took over ${ms} ms`)), ms)),
  ])
/** Holds People's lock in another session, after running `before` in its transaction, until the returned release. */
async function holdLock(before = "") {
  let release = () => {}
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  let locked = () => {}
  const isLocked = new Promise<void>((resolve) => {
    locked = resolve
  })
  const holding = holder.begin(async (sql) => {
    await sql`select pg_advisory_xact_lock(198074, 1)`
    if (before) await sql.unsafe(before)
    locked()
    await released
  })
  await isLocked
  return async () => {
    release()
    await holding
  }
}

try {
  await migrate(db, { migrationsFolder: "./drizzle" })
  const store = createPeoplePgStore(db)
  const auth = fakeAuth()
  const sent: string[] = []
  const people = createPeopleService({
    store,
    dashboardUrl: "https://admin.example.org",
    now: () => clock,
    directory: async () => [{ sub: "luca", name: "Luca Verdi", email: "luca@example.org" }],
    peopleRoles: auth.auth,
    telegramUsernames: async () => new Map(),
    sendMail: async (m) => {
      sent.push(m.id)
    },
  })

  assert.equal(await store.roleRevision(), 0)
  await db.insert(counters).values({ key: "roleRevision", value: 3 })
  queries.length = 0
  assert.equal(await store.roleRevision(), 3)
  assert.equal(queries.length, 1)
  assert.match(queries[0], /^select "value" from "people_counters" where "people_counters"."key" = \$1$/)
  {
    // A change being saved under the lock: the committed revision, without waiting for it.
    const release = await holdLock(`update people_counters set value = 4 where key = 'roleRevision'`)
    try {
      assert.equal(await timeout(store.roleRevision(), 5000, "Reading the revision under People's lock"), 3)
    } finally {
      await release()
    }
    assert.equal(await store.roleRevision(), 4)
  }
  checked.push("the role revision is one scalar read of the committed value, outside People's lock")

  queries.length = 0
  assert.deepEqual(await people.deliverPending(), {
    idle: true,
    commands: 0,
    mail: 0,
    stuck: 0,
    oldestCommandMs: null,
    oldestMailMs: null,
  })
  assert.equal(queries.length, 2, queries.join(" | "))
  assert.ok(
    queries.every((q) => q.startsWith("select ") && !/advisory|insert|update|delete/i.test(q)),
    queries.join()
  )
  {
    const release = await holdLock()
    try {
      const run = await timeout(people.deliverPending(), 5000, "An idle outbox run under People's lock")
      assert.equal(run.idle, true)
    } finally {
      await release()
    }
  }
  checked.push("an idle outbox run sends two reads, takes no lock and doesn't wait for it")

  // A role command queued while Auth is down, and an invite.
  const person = (firstName: string) =>
    people.createPerson(hr, { firstName, lastName: "Verdi", contactEmail: `${firstName}@example.org`, phone: "" })
  const { id } = await person("Luca")
  await people.linkAccount(hr, { personId: id, accountId: "luca", reason: "Checked in person" })
  auth.state.mode = "down"
  await people.assignAdmin(hr, { personId: id, since: "2026-10-01", capoId: null })
  auth.state.mode = "up"
  await people.sendInvite(hr, { personId: (await person("Sara")).id })
  const [invite] = await db.select().from(invites)
  const mailId = `invite:${invite.id}`
  advance(120_000)
  const due = await store.outbox(clock)
  assert.equal(due.commands.length, 1)
  assert.equal(due.commands[0].createdAt, "2026-10-18T10:00:00.000Z")
  assert.deepEqual([due.mail, due.oldestMailAt, due.stuck], [1, "2026-10-18T10:00:00.000Z", 0])
  // A retry not yet due, and an email left sending, are told apart.
  await db
    .update(mail)
    .set({ retryAt: new Date(clock.getTime() + 60_000) })
    .where(eq(mail.id, mailId))
  assert.deepEqual(await store.outbox(clock), { ...due, mail: 0, oldestMailAt: null })
  await db
    .update(mail)
    .set({ status: "sending", retryAt: null, attemptedAt: new Date(clock.getTime() - 10 * 60_000) })
    .where(eq(mail.id, mailId))
  assert.equal((await store.outbox(clock)).stuck, 0)
  advance(1)
  assert.equal((await store.outbox(clock)).stuck, 1)
  await db.update(mail).set({ status: "pending", attemptedAt: null }).where(eq(mail.id, mailId))
  checked.push("the due work: queued commands oldest first, due mail with when it was queued, stuck mail")

  assert.deepEqual(await people.deliverPending(), {
    idle: false,
    commands: 1,
    mail: 1,
    stuck: 0,
    oldestCommandMs: 120_001,
    oldestMailMs: 120_001,
  })
  assert.deepEqual(sent, [mailId])
  assert.equal((await db.select().from(mail))[0].status, "sent")
  assert.deepEqual(
    (await db.select().from(roleCommands)).map((c) => c.status),
    ["applied"]
  )
  assert.equal((await people.deliverPending()).idle, true)
  checked.push("a run with due work delivers it under the lock, as before, and the next one is idle")

  console.log(JSON.stringify({ checked }))
} finally {
  await holder.close()
  await client.close()
  await admin.unsafe(`DROP DATABASE ${databaseName} WITH (FORCE)`)
  await admin.close()
}
