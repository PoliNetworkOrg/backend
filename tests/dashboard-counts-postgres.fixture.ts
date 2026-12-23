import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { SQL } from "bun"
import type { Context } from "@/trpc"
import { migratedDb } from "./fixtures/migrated-db"

// A disposable database on the integration server, with the fixed test credentials used in CI. Synthetic data only.
const config = { hostname: "127.0.0.1", port: Number(process.env.SEED_TEST_DB_PORT), username: "seed_test" }
const password = "seed_test"
const database = `dashboard_counts_test_${process.pid}`
const admin = new SQL({ ...config, password, database: "postgres" })
await admin.unsafe(`CREATE DATABASE ${database}`)
const connection = new SQL({ ...config, password, database, max: 4 })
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
    LOG_LEVEL: "silent",
  })
  const { DB, SCHEMA } = await migratedDb()
  closeBackend = () => DB.$client.close()
  const { appRouter } = await import("@/routers")
  const { romeDay, romeMonths, addDays, addMonths } = await import("@/utils/calendar")

  const caller = (permissions: string[]) =>
    appRouter.createCaller({
      auth: {
        kind: "token",
        actor: { kind: "user", sub: "dashboard-reader", client: "admin", telegramId: null },
        scopes: new Set(["backend:admin"]),
      },
      access: {
        has: (_, permission) => permissions.includes(permission),
        current: () => null,
        subjectBySub: () => undefined,
        subjectByTelegramId: () => undefined,
        status: () => ({ lastSyncAt: 1, fresh: true, generation: 1, subjects: 1 }),
      },
    } satisfies Context)
  const dashboard = caller(["admin:access", "audit:read", "web:reports:manage", "tg:messages:read"])
  const now = new Date()
  const today = romeDay(now)
  /** Counts `keys` as SQL's `GROUP BY` would, to compare with. */
  const tally = (keys: string[]) => {
    const counts = new Map<string, number>()
    for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1)
    return Object.fromEntries([...counts].sort(([a], [b]) => (a < b ? -1 : 1)))
  }

  // ---- Audit: the last minute of a Rome day and the first of the next are one UTC day in winter and in summer.
  const midnight = (day: string) => `('${day}'::timestamp at time zone 'Europe/Rome')`
  const yesterday = addDays(today, -1)
  await connection.unsafe(`insert into common_audit_events (action, actor_kind, outcome, created_at) values
    ('web.faqs.editFaqs', 'user', 'success', ${midnight(today)}),
    ('web.reports.resolve', 'user', 'success', ${midnight(today)} - interval '1 minute'),
    ('tg.groups.create', 'service', 'success', ${midnight(today)} - interval '1 minute'),
    ('tg.groups.create', 'service', 'failure', ${midnight(today)} - interval '1 minute'),
    ('people.persons.create', 'user', 'denied', ${midnight(today)}),
    ('people.persons.create', 'user', 'success', ${midnight(yesterday)}),
    ('people.persons.create', 'user', 'success', ${midnight(yesterday)} - interval '1 minute')`)
  const activity = await dashboard.audit.activity({ days: 2 })
  assert.deepEqual(activity, [
    { date: yesterday, area: "people", count: 1 },
    { date: yesterday, area: "tg", count: 1 },
    { date: yesterday, area: "web", count: 1 },
    { date: today, area: "web", count: 1 },
  ])
  const { events } = await dashboard.audit.list({ outcome: "success", limit: 100 })
  assert.deepEqual(
    Object.fromEntries((await dashboard.audit.activity()).map((row) => [`${row.date} ${row.area}`, row.count])),
    tally(events.map((event) => `${romeDay(event.createdAt)} ${event.action.split(".")[0]}`))
  )
  checked.push("audit activity: successful changes by Rome day and area, as the list has them")

  // ---- Groups: visibility, and the stock at each month's end with the deleted ones.
  const [thisMonth, lastMonth, before] = [0, -1, -2].map((offset) => addMonths(today.slice(0, 7), offset))
  await connection.unsafe(`insert into tg_groups (telegram_id, title, hide, created_at) values
    (-1, 'Old', false, ${midnight(`${before}-10`)}),
    (-2, 'Hidden', true, ${midnight(`${lastMonth}-01`)} - interval '1 minute'),
    (-3, 'Next month', false, ${midnight(`${lastMonth}-01`)}),
    (-4, 'Now', false, now())`)
  // One deleted the month after it was added, one deleted in the month it was added.
  await connection.unsafe(`insert into tg_removed_groups (telegram_id, added_at, removed_at) values
    (-8, ${midnight(`${before}-10`)}, ${midnight(`${lastMonth}-10`)}),
    (-9, ${midnight(`${before}-10`)}, ${midnight(`${before}-11`)})`)
  assert.deepEqual(await dashboard.tg.groups.history({ months: 4 }), [
    { month: addMonths(before, -1), count: 0 },
    { month: before, count: 3 },
    { month: lastMonth, count: 3 },
    { month: thisMonth, count: 4 },
  ])
  assert.deepEqual(await dashboard.tg.groups.visibility(), { visible: 3, hidden: 1 })
  // Whoever deletes groups, one statement or many, their dates stay.
  await connection`delete from tg_groups where telegram_id in (-3, -4)`
  assert.deepEqual(
    (await dashboard.tg.groups.history({ months: 2 })).map((row) => row.count),
    [3, 2]
  )
  assert.equal((await dashboard.tg.groups.count()).count, 2)
  const kept = await connection`select telegram_id::int as id from tg_removed_groups order by id`
  assert.deepEqual(
    kept.map((row: { id: number }) => row.id),
    [-9, -8, -4, -3]
  )
  await connection`insert into wa_groups (title, link, hide) values
    ('A', 'https://chat.whatsapp.com/a', true), ('B', 'https://chat.whatsapp.com/b', false)`
  assert.deepEqual(await dashboard.wa.groups.visibility(), { visible: 1, hidden: 1 })
  checked.push("groups: stock at each month's end with the deleted ones, and visibility")

  // ---- Reports: opened, closed and the median wait of those resolved.
  const report = (created: string, closed: string | null, status: string) =>
    connection.unsafe(`insert into web_group_link_reports (report_type, label, details, status, created_at, updated_at)
      values ('missing', 'Label', 'Details', '${status}', ${created}, ${closed ?? "null"})`)
  const opened = midnight(`${before}-28`)
  await report(opened, `${opened} + interval '2 hours'`, "resolved")
  await report(opened, `${opened} + interval '4 hours'`, "resolved")
  await report(opened, `${midnight(`${lastMonth}-02`)}`, "dismissed")
  await report(midnight(`${lastMonth}-05`), `${midnight(`${lastMonth}-05`)} + interval '90 minutes'`, "resolved")
  await report(midnight(`${lastMonth}-06`), null, "pending")
  // Opened before the first month asked for, resolved in it.
  await report(midnight(`${addMonths(before, -1)}-20`), `${midnight(`${before}-20`)}`, "dismissed")
  assert.deepEqual(await dashboard.web.reports.history({ months: 3 }), [
    { month: before, opened: 3, resolved: 2, dismissed: 1, medianHours: 3 },
    { month: lastMonth, opened: 2, resolved: 1, dismissed: 1, medianHours: 1.5 },
    { month: thisMonth, opened: 0, resolved: 0, dismissed: 0, medianHours: null },
  ])
  const [open] = await dashboard.web.reports.list({})
  await dashboard.web.reports.resolve({ ids: [open.id] })
  assert.equal((await dashboard.web.reports.history({ months: 1 }))[0].resolved, 1)
  assert.equal((await dashboard.web.reports.history()).length, 12)
  checked.push("reports: opened, resolved and dismissed by month, with the median hours to resolve")

  // ---- Messages: complete days only, counted before the messages go.
  const { countMessageDays } = await import("@/retention")
  const message = (id: number, at: string) =>
    connection.unsafe(`insert into tg_messages (chat_id, message_id, author_id, message, timestamp)
      values (-1, ${id}, 7, 'ciphertext', ${at})`)
  await message(1, midnight(yesterday))
  await message(2, `${midnight(today)} - interval '1 second'`)
  await message(3, `${midnight(yesterday)} - interval '1 second'`)
  await message(4, midnight(today))
  await message(7, `${midnight(addDays(today, -7))} - interval '1 second'`) // Its day was partly deleted last night.
  const options = { client: DB.$client, signal: new AbortController().signal }
  assert.equal(await countMessageDays(options), 2)
  const expected = [
    { date: addDays(today, -2), count: 1 },
    { date: yesterday, count: 2 },
  ]
  assert.deepEqual(await dashboard.tg.messages.history(), expected)
  assert.deepEqual(await dashboard.tg.messages.history({ days: 2 }), expected.slice(1))
  // Half of a day deleted: its count stays. One stored late: it is added.
  await connection`delete from tg_messages where message_id in (1, 3)`
  assert.equal(await countMessageDays(options), 0)
  assert.deepEqual(await dashboard.tg.messages.history(), expected)
  for (const id of [5, 6]) await message(id, `${midnight(yesterday)} + interval '1 hour'`)
  assert.equal(await countMessageDays(options), 1)
  assert.deepEqual((await dashboard.tg.messages.history()).at(-1), { date: yesterday, count: 3 })
  checked.push("messages: each complete day counted once, never lowered by a deletion")

  // ---- The website's contents and the projects with an owner.
  const [category] = await connection`insert into web_faq_categories (title_it, title_en, created_by_sub)
    values ('it', 'en', 'usr') returning id`
  await connection`insert into web_faqs (title_it, title_en, description_it, description_en, category_id, created_by_sub)
    select 'it', 'en', 'it', 'en', ${category.id}, 'usr' from generate_series(1, 3)`
  await connection`insert into web_projects (title, slug, description_it, description_en, category, "order", created_by_sub)
    select 'P' || n, 'p' || n, 'it', 'en', 'active', n, 'usr' from generate_series(1, 4) as n`
  await connection`insert into common_group_labels (label, created_by_sub) values ('one', 'usr'), ('two', 'usr')`
  const [documents] = await connection`insert into web_document_categories (slug, title, description, created_by_sub)
    values ('docs', 'Docs', 'About', 'usr') returning id`
  await connection`insert into web_documents (slug, title, description, category_id, created_by_sub)
    values ('doc', 'Doc', 'About', ${documents.id}, 'usr')`
  const [projects, faqs, catalog, labels] = [
    await DB.select().from(SCHEMA.WEB.projects),
    await DB.select().from(SCHEMA.WEB.faqs),
    await dashboard.web.documents.getAdminCatalog(),
    await dashboard.groups.labels.getAll(),
  ]
  assert.deepEqual(await dashboard.web.contentCounts(), {
    projects: projects.length,
    faqs: faqs.length,
    documents: catalog.flatMap((entry) => entry.documents).length,
    labels: labels.length,
  })
  assert.ok(projects.length === 4 && faqs.length >= 3 && labels.length === 2)
  await connection`insert into web_project_owners (project_id, owner_sub, source, added_by)
    select id, sub, 'operator', 'usr' from web_projects, unnest(array['a', 'b']) as sub where title in ('P1', 'P2')`
  const directory = await dashboard.web.projectPortal.directory()
  assert.deepEqual(await dashboard.web.projectPortal.counts(), {
    total: directory.length,
    withOwners: directory.filter((project) => project.hasOwners).length,
  })
  assert.deepEqual(await dashboard.web.projectPortal.counts(), { total: 4, withOwners: 2 })
  checked.push("web: contents and projects with an owner, as their lists have them")

  // ---- E-signing: the same requests as the lists, whatever the drives' rules, and beyond their limit.
  const { createPgStore } = await import("@/esign/store-pg")
  const { createEsignService } = await import("@/esign/service")
  const { requests, signers } = (await import("@/db/schema/esign")).schema
  const store = createPgStore(DB)
  const roles: Record<string, string[]> = { manager: ["m"], insider: ["m", "secret"], signer: [] }
  const service = createEsignService({
    store,
    drives: [],
    access: (sub: string) => ({ roles: roles[sub] ?? [], permissions: [] }),
  } as unknown as Parameters<typeof createEsignService>[0])
  const secret = { roles: ["secret"], permissions: [] }
  const anyone = { roles: [], permissions: [] }
  await store.setDriveAccess({ driveId: "private", request: secret, sign: anyone, updatedBySub: null })
  await store.setDriveAccess({ driveId: "locked", request: anyone, sign: secret, updatedBySub: null })
  await store.setDriveAccess({ driveId: "open", request: anyone, sign: anyone, updatedBySub: null })
  type Status = "in_progress" | "completed" | "cancelled"
  const request = async (r: {
    drives?: string[]
    by?: string
    status?: Status
    ordered?: boolean
    month?: string
    signers?: [sub: string, status: "pending" | "signed"][]
  }) => {
    const id = randomUUID()
    await DB.insert(requests).values({
      id,
      title: "Verbale",
      status: r.status ?? "completed",
      ordered: r.ordered ?? true,
      drives: r.drives ?? [],
      createdBySub: r.by ?? "someone",
      createdAt: new Date(`${r.month ?? thisMonth}-01T12:00:00Z`),
    })
    for (const [position, [sub, status]] of (r.signers ?? []).entries())
      await DB.insert(signers).values({ requestId: id, position, sub, name: sub, status, places: [] })
  }
  await request({ drives: ["private"] }) // only the insider
  await request({ drives: ["private"], by: "manager" }) // its creator, although the drive refuses them
  await request({ drives: ["private"], by: "old-manager" }) // created before the manager's accounts were merged
  await request({ drives: ["open", "private"], signers: [["manager", "signed"]], month: lastMonth })
  await request({ drives: ["open", "unruled"], month: lastMonth })
  await request({ status: "cancelled" })
  const waiting = { status: "in_progress" as const, by: "manager" }
  await request({ ...waiting, signers: [["signer", "pending"]] })
  await request({ ...waiting, drives: ["locked"], signers: [["signer", "pending"]] }) // may no longer sign
  await request({ ...waiting, drives: ["private"], signers: [["signer", "pending"]] })
  await request({
    ...waiting,
    signers: [
      ["other", "pending"],
      ["signer", "pending"],
    ],
  }) // not their turn yet
  await request({
    ...waiting,
    ordered: false,
    signers: [
      ["other", "pending"],
      ["signer", "pending"],
    ],
  })
  await request({
    ...waiting,
    signers: [
      ["other", "signed"],
      ["signer", "pending"],
    ],
  })
  await request({
    ...waiting,
    signers: [
      ["signer", "signed"],
      ["other", "pending"],
    ],
  })
  const callers = [
    { sub: "manager", canManage: true, formerSubs: ["old-manager"] },
    { sub: "insider", canManage: true },
    { sub: "signer", canManage: false },
    { sub: "other", canManage: false },
    { sub: "nobody", canManage: false },
  ]
  const compare = async () => {
    const seen: Record<string, number> = {}
    for (const viewer of callers) {
      assert.equal((await service.countInbox(viewer)).count, (await service.listRequests(viewer, "inbox")).length)
      for (const scope of viewer.canManage ? (["mine", "all"] as const) : (["mine"] as const))
        for (const status of [undefined, ["completed"], ["in_progress", "cancelled"]] as (Status[] | undefined)[]) {
          const list = await service.listRequests(viewer, scope, status)
          const { total, months } = await service.countRequests(viewer, scope, 3, status)
          assert.equal(total, list.length, `${viewer.sub} ${scope} ${status}`)
          const byMonth = tally(list.map((r) => romeDay(r.createdAt).slice(0, 7)))
          assert.deepEqual(
            months,
            romeMonths(now, 3).map((month) => ({ month, count: byMonth[month] ?? 0 }))
          )
          seen[`${viewer.sub} ${scope} ${status ?? "any"}`] = total
        }
    }
    return seen
  }
  const seen = await compare()
  // The rules make a difference: the comparison above isn't between equal sets.
  assert.deepEqual([seen["manager all completed"], seen["insider all completed"]], [4, 5])
  assert.equal((await service.countInbox(callers[2])).count, 4)
  await assert.rejects(service.countRequests(callers[2], "all", 3), /every request/)
  await connection`insert into esign_requests (title, status, created_by_sub)
    select 'Bulk', 'completed', 'someone' from generate_series(1, 250)`
  assert.equal((await service.listRequests(callers[1], "all", ["completed"])).length, 200)
  assert.equal((await service.countRequests(callers[1], "all", 12, ["completed"])).total, 255)
  assert.equal((await service.countRequests(callers[1], "all", 1, ["completed"])).total, 255)
  checked.push("e-signing: totals match the lists under every drive rule, and go past their limit")

  console.log(JSON.stringify({ checked }))
} finally {
  await closeBackend?.()
  await connection.close()
  await admin.unsafe(`DROP DATABASE ${database} WITH (FORCE)`)
  await admin.close()
}
