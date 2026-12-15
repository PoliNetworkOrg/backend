import { mock } from "bun:test"
import assert from "node:assert/strict"
import { SQL } from "bun"
import type { Context } from "@/trpc"
import { migratedDb } from "./fixtures/migrated-db"

// The six list reorders of the website content (FAQs, documents, projects) against real PostgreSQL: the order each
// saves, the audit event it records, how it refuses a bad list, and how it waits for a concurrent change of the list.
const audited: Record<string, unknown>[] = []
mock.module("@/audit/store", () => ({
  writeAuditEvent: async (event: Record<string, unknown> | Record<string, unknown>[]) => {
    audited.push(...(Array.isArray(event) ? event : [event]))
  },
}))

const port = process.env.SEED_TEST_DB_PORT
if (!port) throw new Error("Set SEED_TEST_DB_PORT to a disposable PostgreSQL server")
const config = { hostname: "127.0.0.1", port: Number(port), username: "seed_test", password: "seed_test" }
const database = `web_reorder_test_${process.pid}`
const admin = new SQL({ ...config, database: "postgres" })
await admin.unsafe(`CREATE DATABASE ${database}`)
// A second client, apart from the backend's pool: it reads what was saved and holds the locks the reorders wait for.
const connection = new SQL({ ...config, database })
const checked: string[] = []
let closeBackend: (() => Promise<void>) | undefined
try {
  Object.assign(process.env, {
    NODE_ENV: "test",
    DB_HOST: config.hostname,
    DB_PORT: port,
    DB_USER: config.username,
    DB_PASS: config.password,
    DB_NAME: database,
    ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  })
  const { DB } = await migratedDb()
  closeBackend = () => DB.$client.close()
  const context = (permissions: string[]): Context => ({
    auth: {
      kind: "token",
      actor: { kind: "user", sub: "reorder-editor", client: "admin", telegramId: null },
      scopes: new Set(["backend:admin"]),
    },
    access: {
      has: (_, permission) => permissions.includes(permission),
      current: () => null,
      subjectBySub: () => undefined,
      subjectByTelegramId: () => undefined,
      status: () => ({ lastSyncAt: 1, fresh: true, generation: 1, subjects: 1 }),
    },
  })
  const ctx = context(["admin:access", "web:content:write"])
  const faqs = (await import("@/routers/web/faqs")).default.createCaller(ctx)
  const documents = (await import("@/routers/web/documents")).default.createCaller(ctx)
  const projects = (await import("@/routers/web/projects")).default.createCaller(ctx)

  // Synthetic content only: the migrations' sample rows are removed first.
  await connection`TRUNCATE web_freshman_faqs, web_faqs, web_faq_categories, web_documents, web_project_resources,
    web_projects CASCADE`
  await connection`DELETE FROM web_document_categories WHERE listed`
  const idsOf = (rows: { id: number }[]) => rows.map((row) => row.id)
  const faqCategories = idsOf(
    await connection`INSERT INTO web_faq_categories (title_it, title_en, position, legacy_created_by_tg_id)
      SELECT 'Category ' || g, 'Category ' || g, g - 1, 1 FROM generate_series(1, 4) g ORDER BY g RETURNING id`
  )
  await connection`INSERT INTO web_faqs (title_it, title_en, description_it, description_en, category_id, position,
      legacy_created_by_tg_id)
    SELECT 'FAQ ' || g, 'FAQ ' || g, '-', '-', CASE WHEN g <= 5 THEN ${faqCategories[0]}::int ELSE ${faqCategories[1]}::int END,
      g - 1, 1 FROM generate_series(1, 7) g ORDER BY g`
  const documentCategories = idsOf(
    await connection`INSERT INTO web_document_categories (slug, title, description, position, legacy_created_by_tg_id)
      SELECT 'category-' || g, 'Category ' || g, '-', g - 1, 1 FROM generate_series(1, 4) g ORDER BY g RETURNING id`
  )
  await connection`INSERT INTO web_documents (category_id, slug, title, position, legacy_created_by_tg_id)
    SELECT CASE WHEN g <= 5 THEN ${documentCategories[0]}::int ELSE ${documentCategories[1]}::int END,
      'document-' || g, 'Document ' || g, g - 1, 1 FROM generate_series(1, 7) g ORDER BY g`
  const projectIds = idsOf(
    await connection`INSERT INTO web_projects (title, slug, description_it, description_en, "order", legacy_created_by_tg_id)
      SELECT 'Project ' || g, 'project-' || g, '-', '-', g - 1, 1 FROM generate_series(1, 5) g ORDER BY g RETURNING id`
  )
  await connection`INSERT INTO web_project_resources (project_id, kind, url, "order", legacy_created_by_tg_id)
    SELECT CASE WHEN g <= 5 THEN ${projectIds[0]}::int ELSE ${projectIds[1]}::int END, 'web',
      'https://example.org/' || g, g - 1, 1 FROM generate_series(1, 7) g ORDER BY g`

  /** A row of a list as the audit event names it: the projects' tables call the position `order`. */
  type Row = { id: number; position?: number; order?: number } & Record<string, unknown>
  type Case = {
    action: string
    reorder: (ids: number[]) => Promise<unknown>
    target: { type: string; id: string; label: string }
    /** The list's rows as the audit event names them, read by the second client. */
    select: string
    /** The rows of the same table outside the list, which a reorder never touches. */
    others: string
    table: string
    /** The statement that takes the lock the reorder waits for. */
    lock: string
    /** Whether ids missing from the table are refused (every list but the projects') or left out. */
    strict: boolean
    /** Rows outside the list whose ids the reorder skips instead of refusing (the unlisted documents category). */
    skipsOthers?: true
    input: (ids: number[]) => Record<string, unknown>
  }
  const [faqCategory, otherFaqCategory] = faqCategories
  const [documentCategory, otherDocumentCategory] = documentCategories
  const [project, otherProject] = projectIds
  const cases: Case[] = [
    {
      action: "reorderFaqsCategories",
      reorder: (ids) => faqs.reorderFaqsCategories({ ids }),
      input: (ids) => ({ ids }),
      target: { type: "web.faqCategories", id: "order", label: "FAQ categories order" },
      select: `SELECT id, title_it AS "titleIt", position FROM web_faq_categories`,
      others: `SELECT id FROM web_faq_categories WHERE false`,
      table: "web_faq_categories",
      lock: `SELECT pg_advisory_xact_lock(hashtext('web_faq_categories'))`,
      strict: true,
    },
    {
      action: "reorderFaqs",
      reorder: (ids) => faqs.reorderFaqs({ categoryId: faqCategory, ids }),
      input: (ids) => ({ categoryId: faqCategory, ids }),
      target: { type: "web.faqCategory", id: String(faqCategory), label: "FAQs order" },
      select: `SELECT id, title_it AS "titleIt", position FROM web_faqs WHERE category_id = ${faqCategory}`,
      others: `SELECT id FROM web_faqs WHERE category_id = ${otherFaqCategory}`,
      table: "web_faqs",
      lock: `SELECT id FROM web_faq_categories WHERE id = ${faqCategory} FOR UPDATE`,
      strict: true,
    },
    {
      action: "reorderCategories",
      reorder: (ids) => documents.reorderCategories({ ids }),
      input: (ids) => ({ ids }),
      target: { type: "web.documentCategories", id: "order", label: "Document categories order" },
      select: `SELECT id, title, position FROM web_document_categories WHERE listed`,
      others: `SELECT id FROM web_document_categories WHERE NOT listed`,
      table: "web_document_categories",
      lock: `SELECT pg_advisory_xact_lock(hashtext('web_document_categories'))`,
      strict: true,
      skipsOthers: true,
    },
    {
      action: "reorderDocuments",
      reorder: (ids) => documents.reorderDocuments({ categoryId: documentCategory, ids }),
      input: (ids) => ({ categoryId: documentCategory, ids }),
      target: { type: "web.documentCategory", id: String(documentCategory), label: "Documents order" },
      select: `SELECT id, title, position FROM web_documents WHERE category_id = ${documentCategory}`,
      others: `SELECT id FROM web_documents WHERE category_id = ${otherDocumentCategory}`,
      table: "web_documents",
      lock: `SELECT id FROM web_document_categories WHERE id = ${documentCategory} FOR UPDATE`,
      strict: true,
    },
    {
      action: "reorderProjects",
      reorder: (ids) => projects.reorderProjects({ projectIds: ids }),
      input: (ids) => ({ projectIds: ids }),
      target: { type: "web.projects", id: "order", label: "Projects order" },
      select: `SELECT id, title, "order" FROM web_projects`,
      others: `SELECT id FROM web_projects WHERE false`,
      table: "web_projects",
      lock: `LOCK TABLE web_projects IN EXCLUSIVE MODE`,
      strict: false,
    },
    {
      action: "reorderProjectResources",
      reorder: (ids) => projects.reorderProjectResources({ projectId: project, resourceIds: ids }),
      input: (ids) => ({ projectId: project, resourceIds: ids }),
      target: { type: "web.projectResources", id: String(project), label: "Project resources order" },
      select: `SELECT id, kind, "order" FROM web_project_resources WHERE project_id = ${project}`,
      others: `SELECT id FROM web_project_resources WHERE project_id = ${otherProject}`,
      table: "web_project_resources",
      lock: `SELECT id FROM web_projects WHERE id = ${project} FOR UPDATE`,
      strict: true,
    },
  ]

  /** The list in display order. Ties (only possible in the projects' list) are broken by id on both sides. */
  const positionOf = (row: Row) => row.position ?? row.order ?? Number.NaN
  const byPosition = (rows: Row[]) => [...rows].sort((a, b) => positionOf(a) - positionOf(b) || a.id - b.id)
  const read = async (c: Case) => byPosition([...(await connection.unsafe(c.select))] as Row[])
  const ids = (rows: Row[]) => rows.map((row) => row.id)
  /** The positions a reorder to `order` saves: each id's index. */
  const expected = (rows: Row[], order: number[]) =>
    byPosition(
      rows.map((row) =>
        order.includes(row.id) ? { ...row, ["order" in row ? "order" : "position"]: order.indexOf(row.id) } : row
      )
    )
  const audits = (action: string) => audited.filter((event) => event.action === action)
  const lastAudit = (action: string) => audits(action).at(-1) as Record<string, unknown>
  const auditRows = (rows: unknown) => byPosition(rows as Row[])
  const stamps = async (c: Case, where: string) =>
    [...(await connection.unsafe(`SELECT id, updated_at FROM ${c.table} WHERE ${where} ORDER BY id`))] as {
      id: number
      updated_at: Date | null
    }[]
  const OLD = new Date("2001-01-01T00:00:00Z")
  const age = (c: Case) => connection.unsafe(`UPDATE ${c.table} SET updated_at = '2001-01-01T00:00:00Z'`)
  const ok = (result: unknown) => assert.deepEqual(result, { error: null })

  for (const c of cases) {
    // A reorder saves each id's index as its position, in one statement, and records the list before and after.
    await age(c)
    const start = await read(c)
    const reversed = ids(start).reverse()
    let count = audits(c.action).length
    ok(await c.reorder(reversed))
    const saved = await read(c)
    assert.deepEqual(saved, expected(start, reversed))
    assert.deepEqual(ids(saved), reversed)
    assert.equal(audits(c.action).length, count + 1)
    const event = lastAudit(c.action)
    assert.deepEqual(
      {
        outcome: event.outcome,
        error: event.error,
        targetType: event.targetType,
        targetId: event.targetId,
        targetLabel: event.targetLabel,
        input: event.input,
      },
      {
        outcome: "success",
        error: null,
        targetType: c.target.type,
        targetId: c.target.id,
        targetLabel: c.target.label,
        input: c.input(reversed),
      }
    )
    assert.deepEqual(auditRows(event.before), start)
    assert.deepEqual(auditRows(event.after), saved)
    // One UPDATE wrote every row: they share its transaction (xmin) and its command within it (cmin).
    const [written] = await connection.unsafe(
      `SELECT count(DISTINCT xmin::text)::int AS transactions, count(DISTINCT cmin::text)::int AS statements
      FROM ${c.table} WHERE id IN (${reversed.join(",")})`
    )
    assert.deepEqual(written, { transactions: 1, statements: 1 }, `${c.action} wrote its rows in one statement`)
    // As with the row-by-row updates, every row of the list is stamped as modified, and nothing outside it.
    for (const row of await stamps(c, `id IN (${reversed.join(",")})`))
      assert.ok(row.updated_at && row.updated_at > OLD)
    for (const row of await stamps(c, `id IN (${c.others}) OR id NOT IN (${reversed.join(",")})`))
      assert.deepEqual(row.updated_at, OLD, `${c.action} touched ${row.id}`)
    checked.push(`${c.action}: saves the order in one statement and records it before and after`)

    // Saving the current order again changes no position but is still recorded, with equal states, as before.
    count = audits(c.action).length
    ok(await c.reorder(reversed))
    assert.deepEqual(await read(c), saved)
    assert.equal(audits(c.action).length, count + 1)
    assert.equal(lastAudit(c.action).outcome, "success")
    assert.deepEqual(lastAudit(c.action).before, lastAudit(c.action).after)
    checked.push(`${c.action}: saving the same order is recorded with equal states`)

    // Duplicate ids are refused by the input schema, before the handler, and change nothing: the failure is recorded
    // with the input and no target or states.
    count = audited.length
    const duplicated = [reversed[0], ...reversed]
    await assert.rejects(c.reorder(duplicated), { code: "BAD_REQUEST" })
    await assert.rejects(c.reorder([]), { code: "BAD_REQUEST" })
    assert.deepEqual(await read(c), saved)
    const listField = Object.keys(c.input([])).at(-1)
    assert.deepEqual(
      audited.slice(count).map((e) => ({
        action: e.action,
        outcome: e.outcome,
        targetType: e.targetType,
        field: String(e.error).split(":")[0],
        input: e.input,
        before: e.before,
        after: e.after,
      })),
      [duplicated, []].map((list) => ({
        action: c.action,
        outcome: "failure",
        targetType: null,
        field: listField,
        input: c.input(list),
        before: null,
        after: null,
      }))
    )
    checked.push(`${c.action}: duplicate or no ids are refused without changes`)

    // Missing rows: an unknown id, an id of another list, or a list without one of its rows.
    const [foreign] = [...(await connection.unsafe(c.others))] as { id: number }[]
    const wrong = [
      [...reversed, 999_999],
      [...reversed.slice(1)],
      ...(foreign && !c.skipsOthers ? [[...reversed, foreign.id]] : []),
    ]
    if (c.strict) {
      for (const list of wrong) {
        count = audits(c.action).length
        assert.deepEqual(await c.reorder(list), { error: "INVALID_ORDER" })
        assert.deepEqual(await read(c), saved)
        const failure = lastAudit(c.action)
        assert.equal(audits(c.action).length, count + 1)
        // Only the resources' reorder names its target on a refused list, as before.
        const named = c.action === "reorderProjectResources"
        assert.deepEqual(
          [
            failure.outcome,
            failure.error,
            failure.targetType,
            failure.targetId,
            failure.input,
            failure.before,
            failure.after,
          ],
          [
            "failure",
            "INVALID_ORDER",
            named ? c.target.type : null,
            named ? c.target.id : null,
            c.input(list),
            null,
            null,
          ]
        )
      }
      if (foreign && c.skipsOthers) {
        // As before, the unlisted category in the list (from a dashboard that predates it) is skipped.
        ok(await c.reorder([foreign.id, ...reversed]))
        assert.deepEqual(await read(c), saved)
      }
      if (foreign) assert.deepEqual(await stamps(c, `id = ${foreign.id}`), [{ id: foreign.id, updated_at: OLD }])
      checked.push(`${c.action}: a list with missing, unknown or foreign ids is refused without changes`)
    } else {
      // The projects' list is lenient, as it was: unknown ids are left out, the rest is saved, and a list of only
      // unknown ids changes nothing and records nothing.
      const partial = [reversed[1], 999_999, reversed[0]]
      ok(await c.reorder(partial))
      assert.deepEqual(await read(c), expected(saved, partial))
      assert.deepEqual(auditRows(lastAudit(c.action).after), await read(c))
      count = audits(c.action).length
      const unchanged = await read(c)
      ok(await c.reorder([999_998, 999_999]))
      assert.deepEqual(await read(c), unchanged)
      assert.equal(audits(c.action).length, count)
      // An id beyond PostgreSQL's integer range (the input allows any safe integer) is unknown too, as it was.
      ok(await c.reorder([reversed[0], 2 ** 31, Number.MAX_SAFE_INTEGER]))
      assert.deepEqual(await read(c), expected(unchanged, [reversed[0]]))
      checked.push(`${c.action}: unknown ids are left out, and a list of only unknown ids is not recorded`)
    }

    // Two connections: while another transaction holds the lock and rewrites the order, the reorder waits, then
    // records as `before` the order that transaction committed.
    const current = await read(c)
    const rotated = [...ids(current).slice(1), ids(current)[0]]
    const holder = await connection.reserve()
    let settled = false
    let pending: Promise<unknown> | undefined
    try {
      await holder`BEGIN`
      await holder.unsafe(c.lock)
      const column = c.select.includes(`"order"`) ? `"order"` : "position"
      for (const [index, id] of rotated.entries())
        await holder.unsafe(`UPDATE ${c.table} SET ${column} = ${index} WHERE id = ${id}`)
      count = audits(c.action).length
      pending = c.reorder(ids(current)).finally(() => {
        settled = true
      })
      let waiting = 0
      for (let attempt = 0; attempt < 100 && !waiting; attempt++) {
        await Bun.sleep(20)
        ;[{ waiting }] = await connection`SELECT count(*)::int AS waiting FROM pg_stat_activity
          WHERE datname = ${database} AND wait_event_type = 'Lock'`
      }
      assert.equal(waiting, 1, `${c.action} should wait for the lock`)
      assert.equal(settled, false)
      await holder`COMMIT`
    } finally {
      holder.release()
    }
    ok(await pending)
    const committed = expected(current, rotated)
    assert.deepEqual(auditRows(lastAudit(c.action).before), committed)
    assert.deepEqual(auditRows(lastAudit(c.action).after), expected(committed, ids(current)))
    assert.deepEqual(await read(c), expected(committed, ids(current)))
    checked.push(`${c.action}: waits for a concurrent transaction and records the order it committed`)

    // Two reorders through the backend's pool at once are serialised: each saves its whole order, and the later one
    // records the earlier one's result as its `before`.
    const base = await read(c)
    const first = ids(base).reverse()
    const second = [...ids(base).slice(2), ...ids(base).slice(0, 2)]
    count = audits(c.action).length
    const results = await Promise.all([c.reorder(first), c.reorder(second)])
    for (const result of results) ok(result)
    const pair = audits(c.action).slice(count)
    assert.equal(pair.length, 2)
    const final = await read(c)
    const [earlier, later] = ids(final).join() === second.join() ? [first, second] : [second, first]
    assert.deepEqual(ids(final), later)
    const laterEvent = pair.find((e) => ids(auditRows(e.after)).join() === later.join())
    const earlierEvent = pair.find((e) => ids(auditRows(e.after)).join() === earlier.join())
    assert.ok(laterEvent && earlierEvent)
    assert.deepEqual(auditRows(laterEvent.before), auditRows(earlierEvent.after))
    assert.deepEqual(auditRows(earlierEvent.before), base)
    checked.push(`${c.action}: concurrent reorders are serialised and each records a whole order`)
  }

  // No unique constraint or index covers a position, so one UPDATE may pass through transient duplicate positions (a
  // swap). A future unique position would have to be DEFERRABLE: PostgreSQL checks an immediate one row by row.
  const unique = await connection`
    SELECT c.relname AS "table", a.attname AS "column" FROM pg_index i
    JOIN pg_class c ON c.oid = i.indrelid
    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
    WHERE i.indisunique AND a.attname IN ('position', 'order')
      AND c.relname IN ('web_faq_categories', 'web_faqs', 'web_document_categories', 'web_documents', 'web_projects',
        'web_project_resources')`
  assert.deepEqual([...unique], [])
  checked.push("no unique constraint covers a position, so one statement can swap positions")

  console.log(JSON.stringify({ checked }))
} finally {
  await closeBackend?.()
  await connection.close()
  await admin.unsafe(`DROP DATABASE ${database} WITH (FORCE)`)
  await admin.close()
}
