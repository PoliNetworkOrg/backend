import assert from "node:assert/strict"
import { SQL } from "bun"
import { drizzle } from "drizzle-orm/bun-sql"
import { migrate } from "drizzle-orm/bun-sql/migrator"
import { schema } from "@/db/schema"
import { counters, persons } from "@/db/schema/people"
import { courses } from "@/db/schema/polimi"
import type { Course } from "@/people/contract"
import { createPeopleService } from "@/people/service"
import { createPeoplePgStore } from "@/people/store-pg"
import type { PeopleStore, Viewer } from "@/people/types"
import { fakeAuth } from "./people-auth"

const connection = {
  hostname: "127.0.0.1",
  port: Number(process.env.SEED_TEST_DB_PORT),
  username: "seed_test",
  password: "seed_test",
}
const admin = new SQL({ ...connection, database: "postgres" })
const databaseName = `people_courses_test_${process.pid}`
await admin.unsafe(`CREATE DATABASE ${databaseName}`)
const client = new SQL({ ...connection, database: databaseName })
/** Every statement Drizzle sends, in order. */
const queries: string[] = []
const db = drizzle({ client, schema, logger: { logQuery: (query) => queries.push(query) } })
/** Another session, to hold People's lock while this one reads. */
const holder = new SQL({ ...connection, database: databaseName, max: 1 })
const checked: string[] = []

const viewer = (sub: string, permissions: string[]): Viewer => ({
  sub,
  telegramId: null,
  can: (p) => permissions.includes(p),
  holdsRole: () => false,
  access: () => null,
  linkedTelegram: () => null,
  entraObjectId: () => null,
})
const hr = viewer("hr", ["admin:access", "people:read"])
const denied = [viewer("member", ["admin:access", "people:self"]), viewer("lead", ["admin:access", "people:write"])]
/** The service as it was: the courses come from the register, read in a People transaction. */
const legacy = (store: PeopleStore): PeopleStore => ({
  ...store,
  listCourses: () => store.transaction(async (u) => Object.values(u.state.courses)),
})
const service = (store: PeopleStore) =>
  createPeopleService({
    store,
    dashboardUrl: "https://admin.example.org",
    directory: async () => [],
    peopleRoles: fakeAuth().auth,
    telegramUsernames: async () => new Map(),
    sendMail: async () => {},
  })
const timeout = <T>(promise: Promise<T>, ms: number, what: string) =>
  Promise.race([
    promise,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${what} took over ${ms} ms`)), ms)),
  ])
const settledWithin = async (promise: Promise<unknown>, ms: number) => {
  let settled = false
  void promise.then(
    () => {
      settled = true
    },
    () => {
      settled = true
    }
  )
  await Bun.sleep(ms)
  return settled
}

const row = (code: number, name: string, fields: Partial<Course> = {}) => ({
  code,
  name,
  level: "bachelor" as const,
  school: "3i" as const,
  regulation: "96/23",
  campuses: ["Milano Leonardo", "Cremona"],
  languages: ["Italiano"],
  active: true,
  activeYears: [1, 2, 3],
  degreeClass: "L-8",
  academicYear: 2026,
  ...fields,
})

try {
  await migrate(db, { migrationsFolder: "./drizzle" })
  const store = createPeoplePgStore(db)
  const direct = service(store)
  const old = service(legacy(store))

  // The migrations load Politecnico's catalogue.
  const [{ catalogue }] = await client`select count(*)::int as catalogue from polimi_courses`
  assert.ok(catalogue > 100, `the migrated catalogue has ${catalogue} courses`)

  // The register isn't empty either: the read must not touch it.
  await db.insert(persons).values({
    id: "P-0001",
    firstName: "Sara",
    lastName: "Neri",
    contactEmail: null,
    phone: null,
    notes: null,
    accountSub: null,
    linkedAt: null,
    linkedBy: null,
    linkMethod: null,
    createdBy: "seed",
    createdAt: new Date(),
    updatedBy: "seed",
    updatedAt: new Date(),
  })
  await db.insert(counters).values({ key: "person", value: 1 })
  await db
    .insert(courses)
    .values([
      row(9531, "Ingegneria Informatica"),
      row(9358, "Ingegneria Informatica", { regulation: "270", active: false }),
      row(9001, "ingegneria dei materiali"),
      row(9004, "Èlettronica"),
      row(9002, "Ingegneria Aerospaziale", { level: "master" }),
      row(9003, "Architettura", { school: "auic", level: "single-cycle", active: false }),
      row(9005, "Ingegneria Civile", { school: "icat" }),
      row(9162, "Design della Comunicazione", { school: "design", campuses: [], languages: [] }),
    ])

  queries.length = 0
  const listed = await direct.listCourses(hr)
  assert.equal(queries.length, 1, `one query, not ${queries.length}: ${queries.join(" | ")}`)
  const [query] = queries
  assert.match(
    query,
    /^select "code", "name", "level", "school", "regulation", "campuses", "languages", "active" from "polimi_courses"$/
  )
  assert.doesNotMatch(query, /people_|advisory|for update|insert|update|delete/i)
  checked.push("one projected query, with no register read, save or lock")

  queries.length = 0
  const expected = await old.listCourses(hr)
  assert.ok(queries.some((q) => q.includes("pg_advisory_xact_lock")))
  assert.deepEqual(listed, expected)
  assert.equal(listed.length, catalogue + 8)
  assert.ok(
    listed.some((c) => !c.active && c.code < 9000),
    "the catalogue has retired courses"
  )
  const synthetic = listed.filter((c) => c.code >= 9000)
  assert.deepEqual(
    synthetic.map((c) => [c.code, c.active]),
    [
      [9003, false],
      [9005, true],
      [9004, true],
      [9001, true],
      [9358, false],
      [9531, true],
      [9002, true],
      [9162, true],
    ]
  )
  assert.deepEqual(synthetic[5], {
    code: 9531,
    name: "Ingegneria Informatica",
    level: "bachelor",
    school: "3i",
    regulation: "96/23",
    campuses: ["Milano Leonardo", "Cremona"],
    languages: ["Italiano"],
    active: true,
  })
  checked.push("the same courses, inactive ones included, in the same order as the register's read")

  listed[0].campuses.push("Piacenza")
  listed[0].name = "Changed"
  assert.deepEqual(await direct.listCourses(hr), expected)
  checked.push("each call returns its own values")

  for (const v of denied) {
    queries.length = 0
    await assert.rejects(direct.listCourses(v), { code: "FORBIDDEN" })
    await assert.rejects(old.listCourses(v), { code: "FORBIDDEN" })
    assert.equal(queries.length, 0)
  }
  checked.push("a viewer without people:read is refused before any query")

  // Another session holds People's lock, as a long write would.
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
    locked()
    await released
  })
  let waiting: ReturnType<typeof old.listCourses> | undefined
  // Released whatever fails from here on: the holder's open transaction would keep holder.close() waiting forever.
  try {
    // A holder that cannot connect or lock rejects here rather than leaving isLocked pending.
    await Promise.race([isLocked, holding])
    // pg_locks lists the whole server's locks, and the other People fixtures take this key in their own databases.
    const [{ held }] = await client`select count(*)::int as held from pg_locks
      where locktype = 'advisory' and classid = 198074 and objid = 1 and granted and pid <> pg_backend_pid()
        and database = (select oid from pg_database where datname = current_database())`
    assert.equal(held, 1)
    waiting = old.listCourses(hr)
    assert.deepEqual(await timeout(direct.listCourses(hr), 5000, "Listing courses under People's lock"), expected)
    // The register's read waits for the lock: the direct one didn't merely win a race.
    assert.equal(await settledWithin(waiting, 300), false)
  } finally {
    release()
    await holding
  }
  assert.deepEqual(await waiting, expected)
  checked.push("answers while another session holds People's lock, which the register's read waits for")

  await db.delete(courses)
  queries.length = 0
  assert.deepEqual(await direct.listCourses(hr), [])
  assert.equal(queries.length, 1)
  assert.deepEqual(await old.listCourses(hr), [])
  checked.push("no courses: an empty list, as the register's read")

  console.log(JSON.stringify({ checked }))
} finally {
  // Bounded: a session still in a query must not keep the error above from being reported. DROP ... FORCE ends it.
  await holder.close({ timeout: 5 })
  await client.close({ timeout: 5 })
  await admin.unsafe(`DROP DATABASE ${databaseName} WITH (FORCE)`)
  await admin.close()
}
