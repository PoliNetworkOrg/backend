import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { SQL } from "bun"
import type { Context } from "@/trpc"
import { migratedDb } from "./fixtures/migrated-db"

// A disposable database on the integration server, with the fixed test credentials used in CI.
const config = { hostname: "127.0.0.1", port: Number(process.env.SEED_TEST_DB_PORT), username: "seed_test" }
const password = "seed_test"
const database = `faqs_test_${process.pid}`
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
  const { DB } = await migratedDb() // Applies every migration first, the FAQ positions included.
  closeBackend = () => DB.$client.close()

  const faqs = (await import("@/routers/web/faqs")).default
  const context = (permissions: string[]): Context => ({
    auth: {
      kind: "token",
      actor: { kind: "user", sub: "faqs-editor", client: "admin", telegramId: null },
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
  const editor = faqs.createCaller(context(["admin:access", "web:content:write"]))
  const viewer = faqs.createCaller(context(["admin:access"]))
  const website = faqs.createCaller({
    auth: { kind: "token", actor: { kind: "service", client: "website" }, scopes: new Set(["backend:public:read"]) },
  })
  const ok = <T>(result: T): Exclude<T, { error: unknown }> => {
    assert.ok(result && typeof result === "object" && !("error" in result), JSON.stringify(result))
    return result as Exclude<T, { error: unknown }>
  }
  const faq = (categoryId: number, title: string) =>
    editor.addFaqs({ titleIt: title, titleEn: title, descriptionIt: "-", descriptionEn: "-", categoryId })
  /** What the website shows: every category's title and its FAQs' titles, in order. */
  const shown = async () =>
    (await website.getAllFaqs()).map((category) => [category.titleIt, category.faqs.map((f) => f.titleIt)])

  // Start without the sample FAQs that the freshman migration adds.
  await connection`DELETE FROM web_freshman_faqs`
  await connection`DELETE FROM web_faq_categories`

  // The migration starts from creation order: categories by id, FAQs by id within their category.
  const [{ id: c1 }] = await connection`INSERT INTO web_faq_categories (title_it, title_en, legacy_created_by_tg_id)
    VALUES ('C1', 'C1', 1) RETURNING id`
  const [{ id: c2 }] = await connection`INSERT INTO web_faq_categories (title_it, title_en, legacy_created_by_tg_id)
    VALUES ('C2', 'C2', 1) RETURNING id`
  await connection`INSERT INTO web_faqs (title_it, title_en, description_it, description_en, category_id,
    legacy_created_by_tg_id) VALUES ('A', 'A', '-', '-', ${c2}, 1), ('B', 'B', '-', '-', ${c1}, 1),
    ('C', 'C', '-', '-', ${c2}, 1), ('D', 'D', '-', '-', ${c1}, 1)`
  // Scramble the stored order, as rows that have been updated come back in any order without ORDER BY.
  await connection`UPDATE web_faq_categories SET position = 7`
  await connection`UPDATE web_faqs SET position = 7`
  const migration = await readFile(new URL("../drizzle/0047_web_faq_order.sql", import.meta.url), "utf8")
  for (const statement of migration.split("--> statement-breakpoint").filter((s) => s.includes("UPDATE")))
    await connection.unsafe(statement)
  assert.deepEqual(
    [...(await connection`SELECT title_it, position FROM web_faq_categories ORDER BY id`)],
    [
      { title_it: "C1", position: 0 },
      { title_it: "C2", position: 1 },
    ]
  )
  assert.deepEqual(
    [...(await connection`SELECT title_it, position FROM web_faqs ORDER BY id`)],
    [
      { title_it: "A", position: 0 },
      { title_it: "B", position: 0 },
      { title_it: "C", position: 1 },
      { title_it: "D", position: 1 },
    ]
  )
  assert.deepEqual(await shown(), [
    ["C1", ["B", "D"]],
    ["C2", ["A", "C"]],
  ])
  checked.push("the migration numbers existing categories and FAQs in creation order")

  const c3 = ok(await editor.addFaqsCategory({ titleIt: "C3", titleEn: "C3", icon: null }))
  assert.equal(c3.position, 2)
  const e = ok(await faq(c3.id, "E"))
  const f = ok(await faq(c3.id, "F"))
  const g = ok(await faq(c1, "G"))
  assert.deepEqual([e.position, f.position, g.position], [0, 1, 2])
  assert.deepEqual(await shown(), [
    ["C1", ["B", "D", "G"]],
    ["C2", ["A", "C"]],
    ["C3", ["E", "F"]],
  ])
  checked.push("a new category goes last, and a new FAQ goes last in its category")

  const ids = async (categoryId: number) =>
    (await website.getAllFaqs()).find((category) => category.categoryId === categoryId)?.faqs.map((f) => f.faqId) ?? []
  const [b, d] = await ids(c1)
  assert.deepEqual(await editor.reorderFaqs({ categoryId: c1, ids: [g.id, b, d] }), { error: null })
  assert.deepEqual(await editor.reorderFaqsCategories({ ids: [c3.id, c1, c2] }), { error: null })
  assert.deepEqual(await shown(), [
    ["C3", ["E", "F"]],
    ["C1", ["G", "B", "D"]],
    ["C2", ["A", "C"]],
  ])
  checked.push("reordering categories and the FAQs of a category changes what the website shows")

  const before = await shown()
  // A list that is stale, incomplete, from another category or with duplicates is refused without changes.
  assert.deepEqual(await editor.reorderFaqs({ categoryId: c1, ids: [b, d] }), { error: "INVALID_ORDER" })
  assert.deepEqual(await editor.reorderFaqs({ categoryId: c1, ids: [g.id, b, d, e.id] }), { error: "INVALID_ORDER" })
  assert.deepEqual(await editor.reorderFaqs({ categoryId: c3.id, ids: [f.id, g.id] }), { error: "INVALID_ORDER" })
  assert.deepEqual(await editor.reorderFaqs({ categoryId: 999_999, ids: [b] }), { error: "INVALID_ORDER" })
  assert.deepEqual(await editor.reorderFaqsCategories({ ids: [c1, c2] }), { error: "INVALID_ORDER" })
  await assert.rejects(editor.reorderFaqs({ categoryId: c1, ids: [b, b, d] }), { code: "BAD_REQUEST" })
  await assert.rejects(editor.reorderFaqsCategories({ ids: [] }), { code: "BAD_REQUEST" })
  await assert.rejects(viewer.reorderFaqsCategories({ ids: [c3.id, c1, c2] }), { code: "FORBIDDEN" })
  await assert.rejects(website.reorderFaqs({ categoryId: c1, ids: [g.id, b, d] }), { code: "FORBIDDEN" })
  assert.deepEqual(await shown(), before)
  checked.push("an invalid order or a caller without web:content:write changes nothing")

  // Editing keeps the position; moving to another category puts the FAQ last there.
  const edited = ok(await editor.editFaqs({ ...g, titleIt: "G2", titleEn: "G2" }))
  assert.equal(edited.position, 0)
  const moved = ok(await editor.editFaqs({ ...edited, categoryId: c3.id }))
  assert.equal(moved.position, 2)
  assert.deepEqual(await shown(), [
    ["C3", ["E", "F", "G2"]],
    ["C1", ["B", "D"]],
    ["C2", ["A", "C"]],
  ])
  assert.deepEqual(await editor.editFaqs({ ...edited, id: 999_999 }), { error: "NOT_FOUND" })
  checked.push("editing an FAQ keeps its place, moving it puts it last in its new category")

  // Opposite moves must acquire both parent categories in the same order.
  const h = ok(await faq(c1, "H"))
  const reversed = (await ids(c2)).reverse()
  const moves = await Promise.all([
    editor.editFaqs({ ...e, categoryId: c1 }),
    editor.editFaqs({ ...h, categoryId: c3.id }),
    editor.reorderFaqs({ categoryId: c2, ids: reversed }),
  ])
  assert.ok(
    moves.every((result) => !("error" in result) || result.error === null),
    JSON.stringify(moves)
  )
  checked.push("concurrent opposite moves and reorders do not deadlock")

  console.log(JSON.stringify({ checked }))
} finally {
  await closeBackend?.()
  await connection.close()
  await admin.unsafe(`DROP DATABASE ${database} WITH (FORCE)`)
  await admin.close()
}
