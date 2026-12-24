import type { Actor } from "@polinetwork/auth-kit"
import { fetchRequestHandler } from "@trpc/server/adapters/fetch"
import { getTableColumns, getTableName, type Table } from "drizzle-orm"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { Context } from "@/trpc"

const REQUIRED_ENV: Record<string, string> = {
  NODE_ENV: "test",
  ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  DB_HOST: "localhost",
  DB_PORT: "5432",
  DB_USER: "postgres",
  DB_PASS: "postgres",
  DB_NAME: "polinetwork_backend_test",
  LOG_LEVEL: "silent",
}
for (const [key, value] of Object.entries(REQUIRED_ENV)) process.env[key] = value

/** Every statement the procedures send, and what the next ones return (positional rows, as from the driver). */
const db = vi.hoisted(() => ({
  issued: [] as Array<{ sql: string; params: unknown[] }>,
  answer: (_sql: string): unknown[][] | Error => [],
}))

// A real Drizzle database over a callback instead of a connection: the procedures build their real SQL, which the
// tests read, and get the rows the tests choose. Importing the real "@/db" would connect and migrate.
vi.mock("@/db", async () => {
  const [{ drizzle }, common, tg, wa, web, views, { schema }] = await Promise.all([
    import("drizzle-orm/pg-proxy"),
    import("@/db/schema/common"),
    import("@/db/schema/tg"),
    import("@/db/schema/wa"),
    import("@/db/schema/web"),
    import("@/db/schema/views"),
    import("@/db/schema"),
  ])
  const DB = drizzle(
    async (sql, params) => {
      db.issued.push({ sql, params })
      const rows = db.answer(sql)
      if (rows instanceof Error) throw rows
      return { rows }
    },
    { schema }
  )
  return {
    DB,
    SCHEMA: { COMMON: common.schema, TG: tg.schema, WA: wa.schema, WEB: web.schema },
    VIEWS: { GROUPS: views.views },
  }
})
vi.mock("@/audit/store", () => ({ writeAuditEvent: async () => {} }))
vi.mock("@/utils/users", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/utils/users")>()
  return { ...original, decryptUser: vi.fn(original.decryptUser) }
})

let appRouter: typeof import("@/routers").appRouter
let users: typeof import("@/utils/users")
let messageCipher: typeof import("@/utils/messages")
let SCHEMA: typeof import("@/db").SCHEMA

// Importing the whole router can exceed the default 10 s hook timeout on a loaded machine.
beforeAll(async () => {
  ;({ appRouter } = await import("@/routers"))
  ;({ SCHEMA } = await import("@/db"))
  users = await import("@/utils/users")
  messageCipher = await import("@/utils/messages")
}, 60_000)

beforeEach(() => {
  db.issued = []
  db.answer = () => []
  vi.mocked(users.decryptUser).mockClear()
})

afterEach(() => {
  vi.useRealTimers()
})

/** The four dashboard totals, with the list each one counts and the permission both require. */
const TOTALS = [
  { path: "tg.groups.count", list: "tg.groups.getAll", permission: "admin:access", table: "tg_groups" },
  { path: "tg.users.storedCount", list: "tg.users.getAll", permission: "tg:users:read", table: "tg_users" },
  {
    path: "web.reports.pendingCount",
    list: "web.reports.list",
    permission: "web:reports:manage",
    table: "web_group_link_reports",
  },
  { path: "tg.grants.activeCount", list: "tg.grants.getOngoing", permission: "tg:grants:read", table: "tg_grants" },
] as const

const ADMIN: Actor = { kind: "user", client: "admin-dashboard", sub: "usr_admin", telegramId: null }
const BOT: Actor = { kind: "service", client: "telegram" }
const TELEGRAM: Actor = { kind: "telegram", client: "telegram", sub: "usr_admin", telegramId: "42" }

function context(actor: Actor, scopes: string[], permissions: readonly string[] = []): Context {
  return {
    auth: { kind: "token", actor, scopes: new Set(scopes) },
    access: {
      has: (_, permission) => permissions.includes(permission),
      current: () => null,
      subjectBySub: () => undefined,
      subjectByTelegramId: () => undefined,
      status: () => ({ lastSyncAt: 1, fresh: true, generation: 1, subjects: 1 }),
    },
  }
}

const dashboard = (permissions: readonly string[]) => context(ADMIN, ["backend:admin"], permissions)

function call(ctx: Context, path: string, input?: unknown): Promise<unknown> {
  const procedure = path
    .split(".")
    .reduce((node, key) => (node as Record<string, unknown>)[key], appRouter.createCaller(ctx) as unknown)
  return (procedure as (input?: unknown) => Promise<unknown>)(input)
}

/** What a call settled to: its data, or its tRPC error code. */
async function outcome(promise: Promise<unknown>) {
  try {
    return { data: await promise }
  } catch (error) {
    return { code: (error as { code?: string }).code }
  }
}

/** A stored row as the driver returns it, its values in the table's column order; missing columns are NULL. */
function row(table: Table, values: Record<string, unknown>): unknown[] {
  return Object.keys(getTableColumns(table)).map((key) => values[key] ?? null)
}

/** The condition of a statement, from `where` to its end or to its `order by`. */
function whereOf(sql: string) {
  return sql.match(/ where (.*?)(?: order by .*)?$/)?.[1]
}

describe("dashboard totals", () => {
  it.each(TOTALS)("$path counts with one count(*), reading no row, ciphertext or user data", async ({
    path,
    table,
  }) => {
    db.answer = () => [["7"]]

    await expect(call(dashboard(TOTALS.map((total) => total.permission)), path)).resolves.toEqual({ count: 7 })

    expect(db.issued).toHaveLength(1)
    const [{ sql }] = db.issued
    expect(sql).toMatch(new RegExp(`^select count\\(\\*\\) from "${table}"( where .*)?$`))
    expect(sql).not.toMatch(/join|first_name|last_name|username|"message"|reason|details|reported_link|label/)
  })

  it.each(TOTALS)("$path is zero when nothing matches", async ({ path }) => {
    db.answer = () => [["0"]]
    await expect(call(dashboard(TOTALS.map((total) => total.permission)), path)).resolves.toEqual({ count: 0 })
  })

  it.each(TOTALS)("$path refuses a count that is not a nonnegative safe integer", async ({ path }) => {
    const all = dashboard(TOTALS.map((total) => total.permission))
    for (const bad of ["-1", String(2 ** 53)]) {
      db.answer = () => [[bad]]
      await expect(outcome(call(all, path))).resolves.toEqual({ code: "INTERNAL_SERVER_ERROR" })
    }
  })

  it.each(TOTALS)("$path is only for dashboard users holding $permission", async ({ path, permission }) => {
    db.answer = () => [["1"]]
    const others = TOTALS.map((total) => total.permission).filter((other) => other !== permission)

    await expect(outcome(call({}, path))).resolves.toEqual({ code: "UNAUTHORIZED" })
    await expect(outcome(call(dashboard(others), path))).resolves.toEqual({ code: "FORBIDDEN" })
    await expect(outcome(call(context(ADMIN, ["backend:tg:read"], [permission]), path))).resolves.toEqual({
      code: "FORBIDDEN",
    })
    // The bot reads some of the lists, never the totals.
    await expect(outcome(call(context(BOT, ["backend:tg:read", "backend:admin"]), path))).resolves.toEqual({
      code: "FORBIDDEN",
    })
    await expect(
      outcome(call(context(TELEGRAM, ["backend:tg:read", "backend:tg:act-as"], [permission]), path))
    ).resolves.toEqual({ code: "FORBIDDEN" })
    expect(db.issued).toEqual([])

    await expect(call(dashboard([permission]), path)).resolves.toEqual({ count: 1 })
  })

  it.each(TOTALS)("$path takes the dashboard rule of $list", ({ path, list }) => {
    const procedures = (appRouter as unknown as { _def: { procedures: Record<string, { _def: { meta?: unknown } }> } })
      ._def.procedures
    const policyOf = (name: string) => (procedures[name]?._def.meta as { policy?: { user?: unknown } }).policy
    expect(policyOf(path)).toEqual({ user: policyOf(list)?.user })
    expect(procedures[path]?._def).toMatchObject({ type: "query" })
  })

  /** The other counts of Overview, with the list each one replaces: the same callers may read both. */
  it.each([
    ["audit.activity", "audit.list"],
    ["tg.groups.history", "tg.groups.getAll"],
    ["tg.groups.visibility", "tg.groups.getAll"],
    ["tg.messages.history", "tg.messages.getLastByUser"],
    ["wa.groups.visibility", "wa.groups.getAll"],
    ["web.reports.history", "web.reports.list"],
    ["web.contentCounts", "web.documents.getAdminCatalog"],
    ["web.projectPortal.counts", "web.projectPortal.directory"],
    ["people.persons.counts", "people.persons.list"],
    ["people.persons.history", "people.persons.list"],
    ["people.linking.approvalsCount", "people.linking.approvals"],
    ["soci.members.activeCount", "soci.members.list"],
    ["soci.fees.totals", "soci.fees.list"],
    ["associationPortal.count", "associationPortal.directory"],
    ["associationEvents.approvedByMonth", "associationEvents.queue"],
    ["esign.requests.history", "esign.requests.list"],
    ["esign.requests.inboxCount", "esign.requests.list"],
    ["regulations.drafts.counts", "regulations.drafts.list"],
    ["azure.members.counts", "azure.members.getAll"],
    ["azure.groups.count", "azure.groups.getAll"],
  ])("%s takes the dashboard rule of %s, and only that", (path, list) => {
    const procedures = (appRouter as unknown as { _def: { procedures: Record<string, { _def: { meta?: unknown } }> } })
      ._def.procedures
    const policyOf = (name: string) => (procedures[name]?._def.meta as { policy?: { user?: unknown } }).policy
    expect(policyOf(list)?.user).toBeDefined()
    expect(policyOf(path)).toEqual({ user: policyOf(list)?.user })
    expect(procedures[path]?._def).toMatchObject({ type: "query" })
  })

  it("asks for each new count with one statement that groups in PostgreSQL", async () => {
    const all = dashboard(["admin:access", "audit:read", "tg:messages:read", "web:reports:manage"])
    db.answer = (sql) => (sql.includes("web_faqs") || sql.includes("web_project_owners") ? [["1", "1", "1", "1"]] : [])
    for (const path of [
      "audit.activity",
      "tg.groups.history",
      "tg.messages.history",
      "web.reports.history",
      "web.contentCounts",
      "web.projectPortal.counts",
    ]) {
      db.issued = []
      await call(all, path)
      expect(db.issued, path).toHaveLength(1)
    }
    for (const input of [{ months: 0 }, { months: 61 }, { months: 1.5 }])
      await expect(outcome(call(all, "tg.groups.history", input))).resolves.toEqual({ code: "BAD_REQUEST" })
    await expect(outcome(call(all, "audit.activity", { days: 732 }))).resolves.toEqual({ code: "BAD_REQUEST" })
  })

  it("counts the pending reports with the condition of the default list", async () => {
    await call(dashboard(["web:reports:manage"]), "web.reports.list", {})
    await call(dashboard(["web:reports:manage"]), "web.reports.pendingCount")

    const [list, count] = db.issued
    expect(whereOf(count.sql)).toBe(whereOf(list.sql))
    expect(count.params).toEqual(list.params)
    expect(count.params).toEqual(["pending"])
  })

  it("counts the active grants with the condition of the ongoing list, at the same instant", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-15T10:00:00Z"), toFake: ["Date"] })
    await call(dashboard(["tg:grants:read"]), "tg.grants.getOngoing")
    await call(dashboard(["tg:grants:read"]), "tg.grants.activeCount")

    const [list, count] = db.issued
    expect(whereOf(count.sql)).toBe(whereOf(list.sql))
    // valid_since <= now < valid_until, never interrupted: a grant starting now counts, one ending now does not.
    expect(whereOf(count.sql)).toBe(
      '(("tg_grants"."valid_since" <= $1 and "tg_grants"."valid_until" > $2) and "tg_grants"."interrupted_at" is null)'
    )
    expect(count.params).toEqual(list.params)
    expect(count.params).toEqual(["2026-12-15T10:00:00.000Z", "2026-12-15T10:00:00.000Z"])
  })

  it("counts every stored group, hidden ones included, as getAll lists them", async () => {
    await call(dashboard(["admin:access"]), "tg.groups.getAll")
    await call(dashboard(["admin:access"]), "tg.groups.count")
    const [list, count] = db.issued
    expect(whereOf(list.sql)).toBeUndefined()
    expect(count.sql).toBe('select count(*) from "tg_groups"')
  })

  it("settles each total of a mixed batch as it would alone", async () => {
    const paths = TOTALS.map((total) => total.path)
    db.answer = (sql) => (sql.includes('"web_group_link_reports"') ? new Error("connection lost") : [["3"]])
    for (const granted of [
      [],
      ["admin:access", "tg:users:read"],
      ["web:reports:manage", "tg:grants:read"],
      TOTALS.map((total) => total.permission),
    ]) {
      const ctx = dashboard(granted)
      const alone = []
      for (const path of paths) alone.push(await outcome(call(ctx, path)))

      db.issued = []
      const response = await fetchRequestHandler({
        endpoint: "/trpc",
        req: new Request(`http://backend.test/trpc/${paths.join(",")}?batch=1`),
        router: appRouter,
        createContext: () => ctx,
      })
      const results = (await response.json()) as Array<{
        result?: { data: { json: unknown } }
        error?: { json: { data: { code: string } } }
      }>
      expect(
        results.map((result) =>
          result.error ? { code: result.error.json.data.code } : { data: result.result?.data.json }
        ),
        `permissions ${granted.join(", ")}`
      ).toEqual(alone)
      // Only the permitted totals reach the database.
      expect(db.issued.map(({ sql }) => sql.match(/from "(\w+)"/)?.[1])).toEqual(
        TOTALS.filter((total) => granted.includes(total.permission)).map((total) => total.table)
      )
      // A failed total does not fail the others.
      if (granted.length === TOTALS.length)
        expect(alone).toEqual([
          { data: { count: 3 } },
          { data: { count: 3 } },
          { code: "INTERNAL_SERVER_ERROR" },
          { data: { count: 3 } },
        ])
    }
  })
})

describe("tg.messages.getLastByUser", () => {
  const reader = () => dashboard(["tg:messages:read"])

  function stored(values: { chatId: number; messageId: number; authorId: number; text: string }) {
    const s = SCHEMA.TG
    const context = { chatId: values.chatId, messageId: values.messageId, authorId: values.authorId }
    return row(s.messages, {
      ...context,
      timestamp: "2026-12-15 10:00:00+00",
      message: messageCipher.tgMessagesCipher.encrypt(values.text, messageCipher.messageContext(context)),
      createdAt: "2026-12-15 10:00:00+00",
    })
  }

  it("returns `{ error }` alone, as its output declares, when a message cannot be decrypted", async () => {
    const s = SCHEMA.TG
    const good = stored({ chatId: -1001, messageId: 1, authorId: 7, text: "hello" })
    // A ciphertext copied from another row does not decrypt under this row's ids.
    const moved = stored({ chatId: -1001, messageId: 2, authorId: 7, text: "moved" })
    moved[1] = 3
    db.answer = () => [
      [...good, ...row(s.groups, {})],
      [...moved, ...row(s.groups, {})],
    ]

    const result = await call(reader(), "tg.messages.getLastByUser", { userId: 7 })
    expect(result).toEqual({ error: "DECRYPT_ERROR" })
    expect(result).not.toHaveProperty("message")
    expect(result).not.toHaveProperty("messages")
  })

  it("decrypts each message with the ids of its stored row and omits a missing group", async () => {
    const s = SCHEMA.TG
    db.answer = () => [
      [
        ...stored({ chatId: -1001, messageId: 5, authorId: 7, text: "in a known group" }),
        ...row(s.groups, { telegramId: -1001, title: "Analisi 1", link: "https://t.me/+abc", hide: false }),
      ],
      [...stored({ chatId: -1002, messageId: 9, authorId: 7, text: "group gone" }), ...row(s.groups, {})],
    ]

    const result = (await call(reader(), "tg.messages.getLastByUser", { userId: 7 })) as {
      messages: Array<Record<string, unknown>>
    }
    expect(result.messages.map(({ message, group }) => ({ message, group }))).toEqual([
      { message: "in a known group", group: { title: "Analisi 1", inviteLink: "https://t.me/+abc" } },
      { message: "group gone", group: undefined },
    ])
  })

  it("orders by timestamp alone (chat-scoped NULLS LAST, the bot's index order) and keeps the maximum of 100", async () => {
    await call(reader(), "tg.messages.getLastByUser", { userId: 7, limit: 100 })
    await call(reader(), "tg.messages.getLastByUser", { userId: 7, chatId: -1001, limit: 3 })
    expect(db.issued.map(({ sql }) => sql.match(/ where .*$/)?.[0])).toEqual([
      ' where "tg_messages"."author_id" = $1 order by "tg_messages"."timestamp" desc limit $2',
      ' where ("tg_messages"."author_id" = $1 and "tg_messages"."chat_id" = $2) order by "tg_messages"."timestamp" desc nulls last limit $3',
    ])
    expect(db.issued.map(({ params }) => params)).toEqual([
      [7, 100],
      [7, -1001, 3],
    ])
    await expect(outcome(call(reader(), "tg.messages.getLastByUser", { userId: 7, limit: 101 }))).resolves.toEqual({
      code: "BAD_REQUEST",
    })
  })
})

describe("tg.auditLog.getById", () => {
  const reader = () => dashboard(["tg:audit:read"])

  it("decrypts each distinct stored actor once per request, and returns a copy on every record", async () => {
    const s = SCHEMA.TG
    const admin = await users.encryptUser({ id: 42, firstName: "Ada", username: "ada_mod", isBot: false })
    const other = await users.encryptUser({ id: 43, firstName: "Bea", isBot: false })
    // The same actor stored again with another ciphertext (a later rewrite): decrypted on its own.
    const rewritten = await users.encryptUser({ id: 42, firstName: "Ada", username: "ada_mod", isBot: false })
    const record = (id: number, actor: typeof admin | null) => [
      ...row(s.auditLog, {
        id,
        targetId: 99,
        type: "ban",
        actorTgId: actor?.userId,
        basis: "idp_permission",
        createdAt: `2026-12-${String(id).padStart(2, "0")} 10:00:00+00`,
      }),
      ...row(s.groups, {}),
      ...row(s.users, actor ? { ...actor, createdAt: "2026-01-01 00:00:00+00" } : {}),
    ]
    const rows = [
      record(5, admin),
      record(4, admin),
      record(3, other),
      record(2, admin),
      record(1, null),
      record(6, rewritten),
    ]
    db.answer = () => rows

    const result = (await call(reader(), "tg.auditLog.getById", { targetId: 99 })) as Array<{
      id: number
      admin: unknown
    }>

    const ada = {
      id: 42,
      firstName: "Ada",
      lastName: undefined,
      username: "ada_mod",
      isBot: false,
      langCode: undefined,
    }
    const bea = {
      id: 43,
      firstName: "Bea",
      lastName: undefined,
      username: undefined,
      isBot: false,
      langCode: undefined,
    }
    expect(result.map(({ id, admin }) => ({ id, admin }))).toEqual([
      { id: 5, admin: ada },
      { id: 4, admin: ada },
      { id: 3, admin: bea },
      { id: 2, admin: ada },
      { id: 1, admin: null },
      { id: 6, admin: ada },
    ])
    expect(vi.mocked(users.decryptUser)).toHaveBeenCalledTimes(3)
    expect(result[0]?.admin).not.toBe(result[1]?.admin)

    // A new request decrypts again: nothing is kept between requests.
    await call(reader(), "tg.auditLog.getById", { targetId: 99 })
    expect(vi.mocked(users.decryptUser)).toHaveBeenCalledTimes(6)
  })

  it("keeps an unreadable actor null without hiding the others", async () => {
    const s = SCHEMA.TG
    const admin = await users.encryptUser({ id: 42, firstName: "Ada", isBot: false })
    // Ada's ciphertext stored under another id does not decrypt.
    const copied = { ...admin, userId: 44 }
    const record = (id: number, actor: typeof admin) => [
      ...row(s.auditLog, {
        id,
        targetId: 99,
        type: "kick",
        actorTgId: actor.userId,
        createdAt: "2026-12-01 10:00:00+00",
      }),
      ...row(s.groups, {}),
      ...row(s.users, { ...actor, createdAt: "2026-01-01 00:00:00+00" }),
    ]
    db.answer = () => [record(2, copied), record(1, admin), record(3, copied)]

    const result = (await call(reader(), "tg.auditLog.getById", { targetId: 99 })) as Array<{ admin: unknown }>
    expect(result.map(({ admin }) => (admin as { firstName?: string } | null)?.firstName ?? null)).toEqual([
      null,
      "Ada",
      null,
    ])
    expect(vi.mocked(users.decryptUser)).toHaveBeenCalledTimes(2)
  })
})

it("names the stored tables the totals read", () => {
  // Guards the table names the SQL assertions above rely on.
  expect(getTableName(SCHEMA.TG.groups)).toBe("tg_groups")
  expect(getTableName(SCHEMA.TG.users)).toBe("tg_users")
  expect(getTableName(SCHEMA.TG.grants)).toBe("tg_grants")
  expect(getTableName(SCHEMA.WEB.groupLinkReports)).toBe("web_group_link_reports")
})
