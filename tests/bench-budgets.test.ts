import { readFileSync } from "node:fs"
import type { Actor } from "@polinetwork/auth-kit"
import SuperJSON from "superjson"
import { beforeAll, describe, expect, it, vi } from "vitest"
import type { Context } from "@/trpc"
import { createQueryCounter } from "../scripts/bench/query-counter"

/**
 * Deterministic budgets from plan.md (A9): no PostgreSQL, no timing. Statement counts use an injectable counting
 * database; payload sizes run the real procedures on checked-in synthetic fixtures (scripts/bench/fixtures) and must
 * stay within scripts/bench/fixtures/payload-budgets.json. Timing belongs to `bun run bench`, on a controlled runner.
 */

for (const [key, value] of Object.entries({
  NODE_ENV: "test",
  ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  DB_HOST: "localhost",
  DB_PORT: "5432",
  DB_USER: "postgres",
  DB_PASS: "postgres",
  DB_NAME: "polinetwork_backend_test",
}))
  process.env[key] = value

const db = vi.hoisted(() => ({
  /** Rows each table returns, by SQL name; joined selects return the rows as given. */
  rows: {} as Record<string, unknown[]>,
  /** Rows a raw query (`DB.execute`) returns. */
  executeRows: [] as unknown[],
}))

// The real schema without a connection (importing "@/db" would run migrations): every builder method chains, and
// awaiting a select returns the fixture rows of the table it reads.
vi.mock("@/db", async () => {
  const [common, tg, wa, web, views] = await Promise.all([
    import("@/db/schema/common"),
    import("@/db/schema/tg"),
    import("@/db/schema/wa"),
    import("@/db/schema/web"),
    import("@/db/schema/views"),
  ])
  const { getTableName } = await import("drizzle-orm")
  const chain = (result: () => unknown) => {
    const query: Record<string, unknown> = {
      // biome-ignore lint/suspicious/noThenProperty: the query builder is awaited like a promise
      then: (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) =>
        Promise.resolve(result()).then(resolve, reject),
    }
    for (const method of [
      "leftJoin",
      "innerJoin",
      "where",
      "groupBy",
      "orderBy",
      "limit",
      "offset",
      "for",
      "returning",
    ])
      query[method] = () => query
    return query
  }
  // A projection keeps only its keys, as PostgreSQL would return them.
  const select = (fields?: Record<string, unknown>) => ({
    from: (table: Parameters<typeof getTableName>[0]) =>
      chain(() =>
        (db.rows[getTableName(table)] ?? []).map((row) =>
          fields
            ? Object.fromEntries(Object.keys(fields).map((key) => [key, (row as Record<string, unknown>)[key]]))
            : row
        )
      ),
  })
  const write = () => ({ values: () => chain(() => []), set: () => chain(() => []), where: () => chain(() => []) })
  const DB: Record<string, unknown> = {
    select,
    insert: write,
    update: write,
    delete: write,
    execute: async () => db.executeRows,
  }
  DB.transaction = async <T>(fn: (tx: unknown) => Promise<T>) => fn(DB)
  return {
    DB,
    SCHEMA: { COMMON: common.schema, TG: tg.schema, WA: wa.schema, WEB: web.schema },
    VIEWS: { GROUPS: views.views },
  }
})
vi.mock("@/server", () => ({ WSS: {} }))
vi.mock("@/audit/store", () => ({ writeAuditEvent: async () => {} }))

type Budget = { rows: number; maxBytes: number; note?: string }
const budgets = JSON.parse(
  readFileSync(new URL("../scripts/bench/fixtures/payload-budgets.json", import.meta.url), "utf8")
) as Record<string, Budget>

let appRouter: typeof import("@/routers").appRouter
let fixtures: typeof import("../scripts/bench/fixtures/payloads")

// Importing the whole router can exceed the default 10 s hook timeout on a loaded machine.
beforeAll(async () => {
  ;({ appRouter } = await import("@/routers"))
  fixtures = await import("../scripts/bench/fixtures/payloads")
}, 60_000)

const ACTORS = {
  web: { actor: { kind: "service", client: "website" }, scopes: ["backend:public:read"] },
  admin: { actor: { kind: "user", client: "admin", sub: "admin", telegramId: null }, scopes: ["backend:admin"] },
} satisfies Record<string, { actor: Actor; scopes: string[] }>

function caller(who: keyof typeof ACTORS) {
  const { actor, scopes } = ACTORS[who]
  return appRouter.createCaller({
    auth: { kind: "token", actor, scopes: new Set(scopes) },
    access: {
      has: () => true,
      current: () => null,
      subjectBySub: () => null,
      subjectByTelegramId: () => null,
      status: () => ({}),
    } as unknown as Context["access"],
    requestId: "bench-budget",
  })
}

const has = (path: string) =>
  path in (appRouter as unknown as { _def: { procedures: Record<string, unknown> } })._def.procedures

/** Bytes of a procedure's result as the HTTP adapter sends it (SuperJSON, JSON-encoded). */
const bytesOf = (output: unknown) => Buffer.byteLength(JSON.stringify(SuperJSON.serialize(output)))

function withinBudget(name: string, output: unknown) {
  const budget = budgets[name]
  if (!budget) throw new Error(`No budget for ${name} in payload-budgets.json`)
  const bytes = bytesOf(output)
  expect(
    bytes,
    `${name} returned ${bytes} bytes for its ${budget.rows}-row fixture, over the ${budget.maxBytes}-byte budget`
  ).toBeLessThanOrEqual(budget.maxBytes)
  return bytes
}

describe("payload budgets on checked-in fixtures", () => {
  it("People course list", async () => {
    db.rows = { polimi_courses: fixtures.courses(budgets["people.courses.list"]?.rows ?? 0) }
    const courses = await caller("admin").people.courses.list()
    expect(courses).toHaveLength(budgets["people.courses.list"]?.rows ?? -1)
    withinBudget("people.courses.list", courses)
  })

  it("Admin message history, latest 15 by author", async () => {
    db.rows = { tg_messages: fixtures.history(budgets["tg.messages.getLastByUser"]?.rows ?? 0) }
    const result = await caller("admin").tg.messages.getLastByUser({ userId: 1, limit: 15 })
    expect(result.error).toBeNull()
    expect(result.messages).toHaveLength(budgets["tg.messages.getLastByUser"]?.rows ?? -1)
    withinBudget("tg.messages.getLastByUser", result)
  })

  it("Admin overview's user directory", async () => {
    db.rows = { tg_users: await fixtures.users(budgets["tg.users.getAll"]?.rows ?? 0) }
    const result = await caller("admin").tg.users.getAll()
    expect(result.users).toHaveLength(budgets["tg.users.getAll"]?.rows ?? -1)
    withinBudget("tg.users.getAll", result)
  })

  it("website group search, six results", async () => {
    db.executeRows = fixtures.searchCandidates(budgets["groups.search.search"]?.rows ?? 0)
    const result = await caller("web").groups.search.search({ query: "informatica", limit: 6 })
    expect(result.count).toBe(6)
    withinBudget("groups.search.search", result)
  })

  // The totals are A6's additive procedures (plan.md, frozen names); they exist on revisions where A6 has landed.
  for (const path of ["tg.groups.count", "tg.users.storedCount", "web.reports.pendingCount", "tg.grants.activeCount"])
    it(`${path} returns a scalar total (skipped until lane A6 adds it)`, async ({ skip }) => {
      if (!has(path)) skip(`needs lane A6: the router has no ${path} yet`)
      db.rows = {
        tg_groups: [{ count: 3 }],
        tg_users: [{ count: 3 }],
        web_group_link_reports: [{ count: 3 }],
        tg_grants: [{ count: 3 }],
      }
      const procedure = path
        .split(".")
        .reduce<unknown>((at, key) => (at as Record<string, unknown>)[key], caller("admin"))
      withinBudget("dashboard.count", await (procedure as () => Promise<unknown>)())
    })
})

describe("statement budgets", () => {
  it("counts every statement of today's course list, register transaction included", async () => {
    const { createPeoplePgStore } = await import("@/people/store-pg")
    const counter = createQueryCounter()
    const store = createPeoplePgStore(counter.db as never)
    await store.transaction(async (u) => Object.values(u.state.courses))
    expect(counter.statements[0]).toBe("begin")
    expect(counter.statements.some((s) => s.includes("pg_advisory_xact_lock"))).toBe(true)
    expect(counter.count).toBeGreaterThan(3)
  })

  // Lane A5 adds `listCourses` to the People store: once it exists, the course list must be a single projected read,
  // with no register load, save or advisory lock. Until then this budget cannot hold, so it is skipped.
  it("course list reads one SQL statement (skipped until lane A5's store.listCourses lands)", async ({ skip }) => {
    const [{ createPeoplePgStore }, { createPeopleService }, { master }] = await Promise.all([
      import("@/people/store-pg"),
      import("@/people/service"),
      import("./people-fixtures"),
    ])
    const counter = createQueryCounter()
    const store = createPeoplePgStore(counter.db as never)
    if (!("listCourses" in store)) skip("needs lane A5: the People store has no listCourses yet")
    const people = createPeopleService({
      store,
      dashboardUrl: "https://admin.example.org",
      directory: async () => [],
      peopleRoles: null,
      telegramUsernames: async () => new Map(),
      sendMail: async () => {},
    })
    await people.listCourses(master)
    expect(counter.statements).toHaveLength(1)
    expect(counter.statements[0]).toMatch(/from "polimi_courses"/)
    expect(counter.statements.join("\n")).not.toMatch(/pg_advisory|people_persons/)
  })

  // Lane A4's prepared search must answer with the same ordered DTOs as the live query; A4 owns that parity suite.
  it.todo("prepared group search returns the live search's ordered results (lane A4)")
})
