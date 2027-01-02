import type { Actor } from "@polinetwork/auth-kit"
import type { SQL } from "drizzle-orm"
import { PgDialect } from "drizzle-orm/pg-core"
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { Context, Policy } from "@/trpc"
import { procedureEntries } from "../scripts/agents/contract/inventory"

const REQUIRED_ENV: Record<string, string> = {
  NODE_ENV: "test",
  ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  DB_HOST: "localhost",
  DB_PORT: "5432",
  DB_USER: "postgres",
  DB_PASS: "postgres",
  DB_NAME: "polinetwork_backend_test",
}
for (const [key, value] of Object.entries(REQUIRED_ENV)) process.env[key] = value

const db = vi.hoisted(() => ({
  /** Rows each table returns, by SQL name. */
  rows: {} as Record<string, unknown[]>,
  inserted: [] as Array<{ table: string; values: Record<string, unknown> }>,
  deleted: [] as Array<{ table: string; where: unknown }>,
  /** The `where` condition of each select, in order. */
  wheres: [] as unknown[],
  /** Whether an insert hits the idempotency key. */
  conflict: false,
  /** Rows a raw query (`DB.execute`) returns, and the queries run. */
  executeRows: [] as unknown[],
  executed: [] as unknown[],
}))

// The real schema, without a connection: importing "@/db" would run migrations.
vi.mock("@/db", async () => {
  const [common, tg, wa, web, views] = await Promise.all([
    import("@/db/schema/common"),
    import("@/db/schema/tg"),
    import("@/db/schema/wa"),
    import("@/db/schema/web"),
    import("@/db/schema/views"),
  ])
  const { getTableName } = await import("drizzle-orm")
  // Every builder method chains; awaiting the query returns the rows of the table it reads.
  const select = () => ({
    from: (table: Parameters<typeof getTableName>[0]) => {
      const rows = db.rows[getTableName(table)] ?? []
      const query: Record<string, unknown> = {
        // biome-ignore lint/suspicious/noThenProperty: the query builder is awaited like a promise
        then: (resolve: (value: unknown[]) => unknown, reject: (reason: unknown) => unknown) =>
          Promise.resolve(rows).then(resolve, reject),
      }
      for (const method of ["leftJoin", "innerJoin", "groupBy", "orderBy", "limit", "for"]) query[method] = () => query
      query.where = (condition: unknown) => {
        db.wheres.push(condition)
        return query
      }
      return query
    },
  })
  const insert = (table: Parameters<typeof getTableName>[0]) => ({
    values: (values: Record<string, unknown>) => {
      db.inserted.push({ table: getTableName(table), values })
      return {
        onConflictDoNothing: () => ({ returning: async () => (db.conflict ? [] : [{ id: db.inserted.length }]) }),
        returning: async () => [values],
      }
    },
  })
  const remove = (table: Parameters<typeof getTableName>[0]) => ({
    where: async (where: unknown) => {
      db.deleted.push({ table: getTableName(table), where })
    },
  })
  const transaction = async <T>(fn: (tx: unknown) => Promise<T>) => fn({ select, insert, delete: remove })
  const execute = async (query: unknown) => {
    db.executed.push(query)
    return db.executeRows
  }
  return {
    DB: { select, insert, delete: remove, transaction, execute },
    SCHEMA: { COMMON: common.schema, TG: tg.schema, WA: wa.schema, WEB: web.schema },
    VIEWS: { GROUPS: views.views },
  }
})
const audited = vi.hoisted(() => [] as Array<Record<string, unknown>>)
vi.mock("@/audit/store", () => ({ writeAuditEvent: async (event: Record<string, unknown>) => audited.push(event) }))

let appRouter: typeof import("@/routers").appRouter

// Importing the whole router can exceed the default 10 s hook timeout on a loaded machine.
beforeAll(async () => {
  ;({ appRouter } = await import("@/routers"))
}, 60_000)

type ProcedureDef = {
  _def: { type: string; meta?: { policy?: unknown; audit?: { capture: string; why?: string } } }
}

/** The same walker `bun run contract:check` uses for its inventory. */
function procedures(): Array<[string, ProcedureDef]> {
  return procedureEntries(appRouter) as unknown as Array<[string, ProcedureDef]>
}

describe("app router", () => {
  it("records People changes without their details, naming a person only by a valid People id", () => {
    const people = procedures().filter(
      ([path, procedure]) => path.startsWith("people.") && procedure._def.type === "mutation"
    )
    expect(people.length).toBeGreaterThan(10)
    // A deleted record's own history goes with it: the log keeps what was deleted, from these fields of the input. My
    // area's checklist is no record's history either: the log keeps its three booleans.
    const full: Record<string, string[]> = {
      "people.persons.delete": ["personId", "dryRun"],
      "people.me.updateChecklist": ["notSocio", "passkeyDismissed", "done"],
    }
    for (const [path, procedure] of people)
      expect(procedure._def.meta?.audit).toMatchObject(
        full[path] ? { capture: "full", fields: full[path] } : { capture: "minimal" }
      )
    const target = (
      procedures().find(([path]) => path === "people.persons.setNote")?.[1]._def.meta?.audit as unknown as {
        target: (call: { input: unknown; data: unknown }) => unknown
      }
    ).target
    expect(target({ input: { id: "P-0001", note: "" }, data: undefined })).toEqual({
      type: "people.person",
      id: "P-0001",
    })
    expect(target({ input: { personId: "P-0002" }, data: undefined })).toEqual({ type: "people.person", id: "P-0002" })
    expect(target({ input: { name: "Ada" }, data: { id: "P-0003" } })).toEqual({ type: "people.person", id: "P-0003" })
    expect(target({ input: { id: "ada@example.org" }, data: undefined })).toEqual({ type: "people.person", id: null })
  })

  it("gives every mutation an audit option, and says why one is not recorded", () => {
    const mutations = procedures().filter(([, procedure]) => procedure._def.type === "mutation")
    expect(mutations.length).toBeGreaterThan(60)
    expect(mutations.filter(([, procedure]) => !procedure._def.meta?.audit).map(([path]) => path)).toEqual([])
    const unexplained = mutations.filter(
      ([, procedure]) => procedure._def.meta?.audit?.capture === "none" && !procedure._def.meta.audit.why?.trim()
    )
    expect(unexplained.map(([path]) => path)).toEqual([])
  })

  it("gives every procedure a policy", () => {
    const missing = procedures()
      .filter(([, procedure]) => !procedure._def.meta?.policy)
      .map(([path]) => path)
    expect(procedures().length).toBeGreaterThan(70)
    expect(missing).toEqual([])
  })

  it("gives the migrated writes their RFC v3 §8 policies", () => {
    const policyOf = (path: string) => procedures().find(([name]) => name === path)?.[1]._def.meta
    expect(policyOf("tg.auditLog.record")).toMatchObject({
      policy: { service: { scope: "backend:tg:audit" } },
    })
    expect(policyOf("tg.users.getCreationHistory")).toMatchObject({
      policy: { user: { scope: "backend:admin", permission: "tg:users:read" } },
    })
    expect(policyOf("tg.grants.create")?.policy).toEqual({
      user: { scope: "backend:admin", permission: "tg:grants:manage" },
    })
    expect(policyOf("tg.grants.interrupt")?.policy).toEqual({
      telegram: { scope: "backend:tg:act-as", permission: "tg:grants:manage" },
      user: { scope: "backend:admin", permission: "tg:grants:manage" },
    })
    expect(policyOf("azure.members.getAll")?.policy).toEqual({
      user: { scope: "backend:admin", permission: "azure:members:read" },
    })
    // Directory writes go through soci.members.*, which keeps the Libro Soci in step.
    expect(
      procedures()
        .filter(([name]) => name.startsWith("azure.members."))
        .map(([name]) => name)
    ).toEqual(["azure.members.counts", "azure.members.getAll"])
    expect(policyOf("azure.groups.getAll")?.policy).toEqual({
      user: { scope: "backend:admin", permission: "azure:groups:read" },
    })
    // Group membership is read-only: no procedure may add or remove members of an arbitrary group.
    expect(
      procedures()
        .filter(([name]) => name.startsWith("azure.groups."))
        .map(([name]) => name)
    ).toEqual(["azure.groups.count", "azure.groups.getAll"])
    // The Libro Soci: the policy carries the soci permission, and the router also requires admin:access.
    for (const path of ["soci.members.list", "soci.members.get", "soci.members.unregistered"])
      expect(policyOf(path)?.policy, path).toEqual({ user: { scope: "backend:admin", permission: "soci:read" } })
    for (const path of ["admit", "register", "update", "setNumber"].map((name) => `soci.members.${name}`))
      expect(policyOf(path)?.policy, path).toEqual({ user: { scope: "backend:admin", permission: "soci:write" } })
    // About the caller's own account alone, so any signed-in dashboard account may call them.
    for (const path of ["me.access", "me.favorites.list", "me.favorites.set"])
      expect(policyOf(path)?.policy, path).toEqual({ user: { scope: "backend:admin" } })
    for (const path of ["tg.groups.leaveChat", "tg.groups.regenerateLinks"])
      expect(policyOf(path)?.policy, path).toEqual({ user: { scope: "backend:admin", permission: "tg:groups:manage" } })
    expect(policyOf("web.projects.getProject")?.policy).toEqual(policyOf("web.projects.getAllProjects")?.policy)
    for (const path of [
      "web.projects.addProjectResource",
      "web.projects.editProjectResource",
      "web.projects.reorderProjectResources",
      "web.projects.deleteProjectResource",
    ])
      expect(policyOf(path)?.policy).toEqual(policyOf("web.projects.editProject")?.policy)
  })

  it("asks for the labels' permission to change exam links, and for the dashboard alone to open the queue", () => {
    const metaOf = (path: string) => procedures().find(([name]) => name === path)?.[1]._def.meta
    for (const path of ["groups.exams.link", "groups.exams.unlink", "groups.suggestions.run"])
      expect(metaOf(path), path).toMatchObject({
        policy: { user: { scope: "backend:admin", permission: "groups:labels:write" } },
        audit: { capture: "full" },
      })
    // The permission depends on the suggestion's kind: tests/group-suggestions-postgres.fixture.ts checks it on each.
    const queue = procedures().filter(([path]) => /^groups\.suggestions\.(list|accept|reject)/.test(path))
    expect(queue.map(([path]) => path.split(".").at(-1)).sort()).toEqual([
      "accept",
      "acceptMany",
      "list",
      "reject",
      "rejectMany",
    ])
    for (const [path, procedure] of queue)
      expect(procedure._def.meta?.policy, path).toEqual({
        user: { scope: "backend:admin", permission: "admin:access" },
      })
  })

  it("tells an open dashboard about a topic when its user may read it", async () => {
    const [{ TOPIC_PERMISSIONS }, { mayView }] = await Promise.all([
      import("@/websocket/live"),
      import("@/moderation/items"),
    ])
    const reader = (path: string) =>
      (procedures().find(([name]) => name === path)?.[1]._def.meta?.policy as Policy | undefined)?.user
    const { "tg.moderation": cards, ...others } = TOPIC_PERMISSIONS
    expect(others).toEqual({
      "tg.auditLog": [reader("tg.auditLog.list")?.permission],
      "tg.groups": [reader("tg.groups.getAll")?.permission],
      "tg.grants": [reader("tg.grants.getOngoing")?.permission],
      "web.reports": [reader("web.reports.list")?.permission],
    })
    // The cards' policy names only `admin:access`: any one of these opens them.
    for (const permission of cards)
      expect(
        mayView((held) => held === permission),
        permission
      ).toBe(true)
  })

  it("keeps the Progetti portal's decisions and owners to projects:review, and the rest to any signed-in account", () => {
    const portal = procedures().filter(([path]) => path.startsWith("web.projectPortal."))
    expect(portal.length).toBeGreaterThan(15)
    for (const [path, procedure] of portal)
      expect(procedure._def.meta?.policy, path).toEqual(
        /^web\.projectPortal\.(review|owners)\./.test(path)
          ? { user: { scope: "backend:admin", permission: "projects:review" } }
          : { user: { scope: "backend:admin" } }
      )
    // No message, verification or address reaches the log.
    for (const [path, procedure] of portal.filter(([, p]) => p._def.type === "mutation"))
      expect(procedure._def.meta?.audit, path).toMatchObject({ capture: "full", fields: expect.any(Array) })
  })

  it("refuses every procedure to a caller without a token", async () => {
    const caller = appRouter.createCaller({}) as unknown as Record<string, unknown>
    for (const [path] of procedures()) {
      const procedure = path.split(".").reduce((node, key) => (node as Record<string, unknown>)[key], caller as unknown)
      await expect((procedure as (input?: unknown) => Promise<unknown>)(), path).rejects.toMatchObject({
        code: "UNAUTHORIZED",
      })
    }
  })

  it("no longer has the procedures RFC v3 Phase 5 removes", () => {
    const paths = procedures().map(([path]) => path)
    const removed = paths.filter((path) =>
      /^(auth|test)\.|^tg\.(permissions|link|groupLabels)\.|^tg\.auditLog\.create$/.test(path)
    )
    expect(removed).toEqual([])
    expect(paths).toContain("groups.labels.getAll")
  })

  it("takes a label's author from the token and drops an actor field the caller still sends", async () => {
    db.inserted = []
    const admin: Actor = { kind: "user", client: "admin-dashboard", sub: "usr_admin", telegramId: null }
    const caller = appRouter.createCaller({
      auth: { kind: "token", actor: admin, scopes: new Set(["backend:admin"]) },
      access: {
        has: () => true,
        current: () => null,
        subjectBySub: () => undefined,
        subjectByTelegramId: () => undefined,
        status: () => ({ lastSyncAt: 1, fresh: true, generation: 1, subjects: 1 }),
      },
    })
    // An old client still sending `createdBy`: zod strips the unknown key instead of rejecting it.
    await caller.groups.labels.create({ label: "students", color: "#3b82f6", createdBy: 99 } as never)
    expect(db.inserted).toEqual([
      {
        table: "common_group_labels",
        values: {
          label: "students",
          description: undefined,
          color: "#3b82f6",
          createdBySub: "usr_admin",
        },
      },
    ])
  })

  it("refuses label writes without a token", async () => {
    const caller = appRouter.createCaller({})
    await expect(caller.groups.labels.create({ label: "students", color: "#3b82f6" })).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    })
  })
})

describe("groups.search", () => {
  const website: Actor = { kind: "service", client: "website" }
  const admin: Actor = { kind: "user", client: "admin-dashboard", sub: "usr_admin", telegramId: null }
  const access: NonNullable<Context["access"]> = {
    has: () => true,
    current: () => null,
    subjectBySub: () => undefined,
    subjectByTelegramId: () => undefined,
    status: () => ({ lastSyncAt: 1, fresh: true, generation: 1, subjects: 1 }),
  }
  const callers = {
    website: () =>
      appRouter.createCaller({ auth: { kind: "token", actor: website, scopes: new Set(["backend:public:read"]) } })
        .groups.search,
    dashboard: () =>
      appRouter.createCaller({ auth: { kind: "token", actor: admin, scopes: new Set(["backend:admin"]) }, access })
        .groups.search,
  }
  const lastQuery = () => {
    const condition = db.executed.at(-1) ?? db.wheres.at(-1)
    return condition === undefined ? "" : new PgDialect().sqlToQuery(condition as SQL).sql
  }
  /** Which tables the last query filtered hidden groups out of. */
  const hiddenFrom = () => [...lastQuery().matchAll(/\bnot "(\w+)"\."hide"/g)].map((match) => match[1]).sort()
  const hidesHidden = () => hiddenFrom().length > 0

  beforeEach(() => {
    db.rows = {}
    db.wheres = []
    db.executed = []
    db.executeRows = []
  })

  it("opens both reads to the website's token", async () => {
    await expect(callers.website().getAll()).resolves.toEqual([])
    await expect(callers.website().search({ query: "poli" })).resolves.toEqual({ groups: [], count: 0 })
  })

  it("never gives the website hidden groups", async () => {
    await callers.website().getAll()
    expect(hidesHidden()).toBe(true)
    await callers.website().search({ showHidden: true })
    expect(hiddenFrom()).toEqual(["tg_groups", "wa_groups"])
  })

  it("still gives hidden groups to the dashboard", async () => {
    const caller = callers.dashboard()
    await caller.getAll()
    expect(hidesHidden()).toBe(false)
    await caller.search({ showHidden: true })
    expect(hidesHidden()).toBe(false)
    await caller.search({})
    expect(hiddenFrom()).toEqual(["tg_groups", "wa_groups"])
  })

  it("keeps the website's shape: both platforms, with their labels, whatever their ids", async () => {
    db.executeRows = [
      { id: "7", type: "tg", title: "Analisi 1", tag: "analisi1", link: "t", hide: false, labels: [], similarity: 1 },
      { id: "7", type: "wa", title: "Analisi 1", tag: null, link: "w", hide: false, labels: ["ita"], similarity: 1 },
    ]
    const result = await callers.website().search({ query: "analisi 1", limit: 20 })
    expect(result).toEqual({
      groups: [
        { telegramId: 7, title: "Analisi 1", type: "tg", link: "t", joinUrl: null, hide: false, labels: [] },
        { telegramId: 7, title: "Analisi 1", type: "wa", link: "w", joinUrl: null, hide: false, labels: ["ita"] },
      ],
      count: 2,
    })
    await expect(callers.website().search({ limit: 21 })).rejects.toMatchObject({ code: "BAD_REQUEST" })
  })

  it("leaves the search context out of the query's text", async () => {
    await callers.website().search({ query: "analisi", context: { course: "didattica.x.lt.secret-course" } })
    expect(JSON.stringify(new PgDialect().sqlToQuery(db.executed.at(-1) as SQL))).not.toContain("secret-course")
  })

  it("refuses service tokens without backend:public:read", async () => {
    const bot = appRouter.createCaller({
      auth: { kind: "token", actor: { kind: "service", client: "telegram-bot" }, scopes: new Set(["backend:tg:read"]) },
    })
    await expect(bot.groups.search.getAll()).rejects.toMatchObject({ code: "FORBIDDEN" })
  })
})

describe("tg.groups.search", () => {
  const bot = () =>
    appRouter.createCaller({
      auth: { kind: "token", actor: { kind: "service", client: "telegram-bot" }, scopes: new Set(["backend:tg:read"]) },
    }).tg.groups
  const dashboard = () =>
    appRouter.createCaller({
      auth: {
        kind: "token",
        actor: { kind: "user", client: "admin-dashboard", sub: "usr_admin", telegramId: null },
        scopes: new Set(["backend:admin"]),
      },
      access: {
        has: () => true,
        current: () => null,
        subjectBySub: () => undefined,
        subjectByTelegramId: () => undefined,
        status: () => ({ lastSyncAt: 1, fresh: true, generation: 1, subjects: 1 }),
      },
    }).tg.groups
  const lastQuery = () => new PgDialect().sqlToQuery(db.executed.at(-1) as SQL).sql

  beforeEach(() => {
    db.executed = []
    db.executeRows = []
  })

  it("searches Telegram groups only, without hidden ones for the bot, and keeps the bot's shape", async () => {
    db.executeRows = [
      { id: "-100", type: "tg", title: "Fisica", tag: "PoliFisica", link: "t", hide: false, labels: [], similarity: 1 },
    ]
    await expect(bot().search({ query: "fisica", limit: 9, showHidden: true })).resolves.toEqual({
      groups: [{ telegramId: -100, title: "Fisica", tag: "PoliFisica", link: "t", joinUrl: null, hide: false }],
      count: 1,
    })
    expect(lastQuery()).toMatch(/\bnot "tg_groups"\."hide"/)
    expect(lastQuery()).not.toContain("wa_groups")
  })

  it("gives hidden groups to the dashboard only when asked", async () => {
    await dashboard().search({ query: "fisica", showHidden: true })
    expect(lastQuery()).not.toMatch(/\bnot "tg_groups"\."hide"/)
    await dashboard().search({ query: "fisica" })
    expect(lastQuery()).toMatch(/\bnot "tg_groups"\."hide"/)
  })
})

describe("tg.access.resolve and me.access", () => {
  const index = {
    permissions: (subject: { sub: string }) => (subject.sub === "usr_mod" ? ["tg:moderate"] : []),
  }
  const access = (fresh: boolean): NonNullable<Context["access"]> => ({
    has: () => fresh,
    current: () => index as never,
    subjectBySub: (sub) => (fresh && sub === "usr_mod" ? ({ sub, telegramId: "123" } as never) : undefined),
    subjectByTelegramId: (id) =>
      fresh && String(id) === "123" ? ({ sub: "usr_mod", telegramId: "123" } as never) : undefined,
    status: () => ({ lastSyncAt: 1, fresh, generation: 1, subjects: 1 }),
  })
  const bot: Actor = { kind: "service", client: "telegram-bot" }

  it("resolves Telegram users to their subject, permissions and active grant", async () => {
    const validUntil = new Date(Date.now() + 3_600_000)
    db.rows = { tg_grants: [{ telegramUserId: 456, validUntil }] }
    const caller = appRouter.createCaller({
      auth: { kind: "token", actor: bot, scopes: new Set(["backend:tg:read"]) },
      access: access(true),
    })
    expect(await caller.tg.access.resolve({ telegramIds: [123, "456", "123"] })).toEqual({
      "123": { sub: "usr_mod", permissions: ["tg:moderate"], grant: null },
      "456": { sub: null, permissions: [], grant: { validUntil } },
    })
  })

  it("rejects IDs outside the safe-integer range as bad input", async () => {
    const caller = appRouter.createCaller({
      auth: { kind: "token", actor: bot, scopes: new Set(["backend:tg:read"]) },
      access: access(true),
    })
    await expect(caller.tg.access.resolve({ telegramIds: ["99999999999999999999"] })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    })
  })

  it("returns no permissions from a stale snapshot", async () => {
    db.rows = {}
    const caller = appRouter.createCaller({
      auth: { kind: "token", actor: bot, scopes: new Set(["backend:tg:read"]) },
      access: access(false),
    })
    expect(await caller.tg.access.resolve({ telegramIds: ["123"] })).toEqual({
      "123": { sub: null, permissions: [], grant: null },
    })
  })

  it("refuses the new procedures without a token", async () => {
    const caller = appRouter.createCaller({})
    await expect(caller.tg.access.resolve({ telegramIds: ["123"] })).rejects.toMatchObject({ code: "UNAUTHORIZED" })
    await expect(caller.me.access()).rejects.toMatchObject({ code: "UNAUTHORIZED" })
  })

  it("tells a dashboard user their own permissions", async () => {
    const user: Actor = { kind: "user", client: "admin-dashboard", sub: "usr_mod", telegramId: "123" }
    const caller = appRouter.createCaller({
      auth: { kind: "token", actor: user, scopes: new Set(["backend:admin"]) },
      access: access(true),
    })
    expect(await caller.me.access()).toEqual({
      sub: "usr_mod",
      telegramId: "123",
      permissions: ["tg:moderate"],
      stale: false,
    })
  })
})

describe("tg.auditLog.record", () => {
  const bot: Actor = { kind: "service", client: "telegram-bot" }
  const access = (fresh: boolean, moderators: string[]): NonNullable<Context["access"]> => ({
    has: (actor, permission) =>
      fresh &&
      actor.kind !== "service" &&
      actor.sub !== null &&
      moderators.includes(actor.sub) &&
      permission === "tg:moderate",
    current: () => null,
    subjectBySub: () => undefined,
    subjectByTelegramId: (id) => (fresh ? ({ sub: `usr_${id}`, telegramId: String(id) } as never) : undefined),
    status: () => ({ lastSyncAt: 1, fresh, generation: 1, subjects: 1 }),
  })
  const record = (ctxAccess: NonNullable<Context["access"]>, input: Record<string, unknown>) =>
    appRouter
      .createCaller({ auth: { kind: "token", actor: bot, scopes: new Set(["backend:tg:audit"]) }, access: ctxAccess })
      .tg.auditLog.record({
        idempotencyKey: "key-1",
        type: "ban",
        targetId: 777,
        groupId: -100,
        until: null,
        basis: "idp_permission",
        actorTelegramId: 10,
        ...input,
      } as never)

  beforeEach(() => {
    db.inserted = []
    db.deleted = []
    db.conflict = false
    db.rows = {}
    audited.length = 0
  })

  it("stores the actor's subject and the executing client", async () => {
    expect(await record(access(true, ["usr_10"]), {})).toEqual({ id: 1, duplicate: false })
    expect(db.inserted[0]).toMatchObject({
      table: "tg_audit_log",
      values: { actorTgId: 10, actorSub: "usr_10", client: "telegram-bot", basis: "idp_permission", review: null },
    })
  })

  it("stores an action the snapshot does not back, flagged for review", async () => {
    await record(access(true, []), {})
    expect(db.inserted[0]?.values.review).toBe("permission_missing")
    await record(access(false, ["usr_10"]), { idempotencyKey: "key-2" })
    expect(db.inserted[1]?.values.review).toBe("unverified")
  })

  it("does not check the chat-admin shortcut or automatic actions against the IdP", async () => {
    await record(access(true, []), { basis: "telegram_chat_admin" })
    await record(access(true, []), { basis: "automatic", actorTelegramId: null, idempotencyKey: "key-2" })
    expect(db.inserted.map((entry) => entry.values.review)).toEqual([null, null])
  })

  it("returns the first record for a repeated idempotency key", async () => {
    db.conflict = true
    db.rows = { tg_audit_log: [{ id: 41 }] }
    expect(await record(access(true, ["usr_10"]), {})).toEqual({ id: 41, duplicate: true })
    expect(audited).toEqual([])
  })

  it("keeps moderation out of the backend audit log, which has no moderation retention", async () => {
    await record(access(true, ["usr_10"]), { reason: "spam" })
    await record(access(true, []), { basis: "automatic", actorTelegramId: null, idempotencyKey: "key-2" })
    expect(db.inserted).toHaveLength(2)
    expect(audited).toEqual([])
  })

  it("deletes the records of the measures a revocation lifts", async () => {
    await record(access(true, ["usr_10"]), {})
    expect(db.deleted).toEqual([])

    await record(access(true, ["usr_10"]), { type: "unban", idempotencyKey: "key-2" })
    expect(db.deleted).toEqual([{ table: "tg_audit_log", where: expect.anything() }])
  })

  it("deletes nothing for a repeated revocation", async () => {
    db.conflict = true
    db.rows = { tg_audit_log: [{ id: 41 }] }
    await record(access(true, ["usr_10"]), { type: "unban" })
    expect(db.deleted).toEqual([])
  })

  it("needs an actor unless the action was automatic or made in Telegram's UI", async () => {
    await expect(record(access(true, []), { actorTelegramId: null })).rejects.toMatchObject({ code: "BAD_REQUEST" })
  })
})

describe("web.projects resources", () => {
  const admin: Actor = { kind: "user", client: "admin-dashboard", sub: "usr_editor", telegramId: null }
  const access: NonNullable<Context["access"]> = {
    has: () => true,
    current: () => null,
    subjectBySub: () => undefined,
    subjectByTelegramId: () => undefined,
    status: () => ({ lastSyncAt: 1, fresh: true, generation: 1, subjects: 1 }),
  }
  const editor = () =>
    appRouter.createCaller({ auth: { kind: "token", actor: admin, scopes: new Set(["backend:admin"]) }, access }).web
      .projects
  const website = () =>
    appRouter.createCaller({
      auth: {
        kind: "token",
        actor: { kind: "service", client: "website" },
        scopes: new Set(["backend:public:read"]),
      },
    }).web.projects

  beforeEach(() => {
    db.rows = {}
    db.inserted = []
    audited.length = 0
  })

  it("attributes new resources to an IdP user without a Telegram account", async () => {
    db.rows = { web_projects: [{ id: 1 }] }
    await editor().addProjectResource({ projectId: 1, kind: "source", url: "https://github.com/PoliNetworkOrg/web" })
    expect(db.inserted).toEqual([
      {
        table: "web_project_resources",
        values: {
          projectId: 1,
          kind: "source",
          url: "https://github.com/PoliNetworkOrg/web",
          labelIt: null,
          labelEn: null,
          order: 0,
          createdBySub: "usr_editor",
        },
      },
    ])
    expect(audited).toEqual([
      expect.objectContaining({
        action: "web.projects.addProjectResource",
        outcome: "success",
        targetType: "web.projectResource",
        targetLabel: "https://github.com/PoliNetworkOrg/web",
        input: { projectId: 1, kind: "source", url: "https://github.com/PoliNetworkOrg/web" },
        after: expect.objectContaining({ projectId: 1, kind: "source", order: 0 }),
      }),
    ])
  })

  it("exposes a project's platform resources to the website token", async () => {
    const project = {
      id: 1,
      title: "App",
      slug: "app",
      descriptionIt: "IT",
      descriptionEn: "EN",
      logo: null,
      link: null,
      category: "general",
    }
    const resource = {
      id: 2,
      kind: "android",
      url: "https://play.google.com/store/apps/details?id=test",
      labelIt: null,
      labelEn: null,
    }
    db.rows = { web_projects: [project], web_project_resources: [resource] }
    await expect(website().getProject({ id: 1 })).resolves.toEqual({ ...project, resources: [resource] })
  })

  it("returns null for a missing project and refuses resources for it", async () => {
    await expect(website().getProject({ id: 999 })).resolves.toBeNull()
    await expect(
      editor().addProjectResource({ projectId: 999, kind: "web", url: "https://example.com" })
    ).resolves.toEqual({ error: "NOT_FOUND" })
    expect(db.inserted).toEqual([])
  })

  it("rejects unsafe resource URLs and website-token writes", async () => {
    await expect(
      editor().addProjectResource({ projectId: 1, kind: "web", url: "javascript:alert(1)" })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await expect(
      editor().addProjectResource({ projectId: 1, kind: "web", url: `https://example.com/${"a".repeat(2048)}` })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
    // Short as typed, but over the cap once written out in full.
    await expect(
      editor().addProjectResource({ projectId: 1, kind: "web", url: `https://example.com/${"é".repeat(400)}` })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await expect(
      website().addProjectResource({ projectId: 1, kind: "web", url: "https://example.com" })
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect(db.inserted).toEqual([])
  })

  it("saves resource addresses written out in full", async () => {
    db.rows = { web_projects: [{ id: 1 }] }
    await editor().addProjectResource({ projectId: 1, kind: "linux", url: "https:downloads.example.org/app" })
    await editor().addProjectResource({ projectId: 1, kind: "telegram", url: "HTTPS://T.me/PoliNetwork" })
    expect(db.inserted.map(({ values }) => values.url)).toEqual([
      "https://downloads.example.org/app",
      "https://t.me/PoliNetwork",
    ])
  })
})

describe("audit log", () => {
  const admin: Actor = { kind: "user", client: "admin-dashboard", sub: "usr_admin", telegramId: "5" }
  const caller = (permissions: string[], token = true) =>
    appRouter.createCaller({
      auth: token ? { kind: "token", actor: admin, scopes: new Set(["backend:admin"]) } : undefined,
      access: {
        has: (_actor, permission) => permissions.includes(permission),
        current: () => null,
        subjectBySub: () => undefined,
        subjectByTelegramId: () => undefined,
        status: () => ({ lastSyncAt: 1, fresh: true, generation: 1, subjects: 1 }),
      },
    })

  beforeEach(() => {
    db.inserted = []
    db.rows = {}
    audited.length = 0
  })

  it("offers every area of the router as a filter", async () => {
    const { AUDIT_AREAS } = await import("@/routers/audit")
    const areas = new Set(procedures().map(([path]) => path.split(".")[0]))
    areas.delete("audit")
    expect([...AUDIT_AREAS].sort()).toEqual([...areas].sort())
  })

  it("is readable only with audit:read", () => {
    const meta = procedures().find(([name]) => name === "audit.list")?.[1]._def.meta
    expect(meta?.policy).toEqual({ user: { scope: "backend:admin", permission: "audit:read" } })
  })

  it("refuses anonymous readers", async () => {
    await expect(appRouter.createCaller({}).audit.list({})).rejects.toMatchObject({ code: "UNAUTHORIZED" })
  })

  it("records a denied mutation with the caller, without its input", async () => {
    await expect(caller([]).web.faqs.deleteFaqs({ id: 3 })).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect(audited).toEqual([
      expect.objectContaining({
        action: "web.faqs.deleteFaqs",
        actorKind: "user",
        actorSub: "usr_admin",
        actorTgId: 5,
        actorClient: "admin-dashboard",
        outcome: "denied",
        error: "Missing permission",
        input: null,
        targetType: null,
      }),
    ])
  })

  it("records a returned error as a failure, with what the handler adds", async () => {
    db.rows = { tg_grants: [{ telegramUserId: 456, validUntil: new Date(Date.now() + 3_600_000) }] }
    const since = new Date()
    const until = new Date(Date.now() + 7_200_000)
    expect(
      await caller(["tg:grants:manage"]).tg.grants.create({ userId: 456, since, until, reason: "exam week" })
    ).toEqual({ success: false, error: "ALREADY_EXISTING" })
    expect(audited).toEqual([
      expect.objectContaining({
        action: "tg.grants.create",
        outcome: "failure",
        error: "ALREADY_EXISTING",
        targetType: "tg.user",
        targetId: "456",
        reason: "exam week",
        // Nothing was saved, so there is no state after.
        after: null,
      }),
    ])
  })

  it("does not read the body of a call it will not record", async () => {
    const { fetchRequestHandler } = await import("@trpc/server/adapters/fetch")
    const send = async (auth: Context["auth"]) => {
      let read = false
      // No buffering, so `pull` runs only when someone reads the body.
      const body = new ReadableStream(
        {
          pull(controller) {
            read = true
            controller.enqueue(new TextEncoder().encode(JSON.stringify({ json: { id: 3 } })))
            controller.close()
          },
        },
        { highWaterMark: 0 }
      )
      const res = await fetchRequestHandler({
        endpoint: "/trpc",
        router: appRouter,
        req: new Request("http://backend/trpc/web.faqs.deleteFaqs", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
          duplex: "half",
        } as RequestInit),
        createContext: () => ({
          auth,
          access: {
            has: () => false,
            current: () => null,
            subjectBySub: () => undefined,
            subjectByTelegramId: () => undefined,
            status: () => ({ lastSyncAt: 1, fresh: true, generation: 1, subjects: 1 }),
          },
        }),
      })
      return { status: res.status, read }
    }
    expect(await send(undefined)).toEqual({ status: 401, read: false })
    expect(await send({ kind: "token", actor: admin, scopes: new Set(["backend:admin"]) })).toEqual({
      status: 403,
      read: false,
    })
    expect(audited).toEqual([expect.objectContaining({ outcome: "denied", input: null })])
  })

  it("does not record calls refused before the caller is known, nor queries", async () => {
    await expect(caller([], false).web.faqs.deleteFaqs({ id: 3 })).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    })
    await caller(["admin:access"]).me.access()
    expect(audited).toEqual([])
  })
})
