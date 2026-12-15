import assert from "node:assert/strict"
import { SQL } from "bun"
import { migratedDb } from "./migrated-db"

const port = process.env.SEED_TEST_DB_PORT
if (!port) throw new Error("Set SEED_TEST_DB_PORT to a disposable PostgreSQL server")
const database = `project_resources_test_${process.pid}`
const admin = new SQL({
  hostname: "127.0.0.1",
  port: Number(port),
  username: "seed_test",
  password: "seed_test",
  database: "postgres",
})
await admin.unsafe(`CREATE DATABASE ${database}`)
let closeBackend: (() => Promise<void>) | undefined
try {
  Object.assign(process.env, {
    NODE_ENV: "test",
    DB_HOST: "127.0.0.1",
    DB_PORT: port,
    DB_USER: "seed_test",
    DB_PASS: "seed_test",
    DB_NAME: database,
    ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  })
  const { DB, SCHEMA } = await migratedDb()
  closeBackend = () => DB.$client.close()
  const { default: projects } = await import("@/routers/web/projects")
  const editor = projects.createCaller({
    auth: {
      kind: "token",
      actor: { kind: "user", client: "admin-dashboard", sub: "usr_editor", telegramId: null },
      scopes: new Set(["backend:admin"]),
    },
    access: {
      has: () => true,
      current: () => null,
      subjectBySub: () => undefined,
      subjectByTelegramId: () => undefined,
      status: () => ({ lastSyncAt: 1, fresh: true, generation: 1, subjects: 1 }),
    },
  })
  const website = projects.createCaller({
    auth: { kind: "token", actor: { kind: "service", client: "website" }, scopes: new Set(["backend:public:read"]) },
  })
  const [project, other] = await DB.insert(SCHEMA.WEB.projects)
    .values(
      ["App", "Other app"].map((title) => ({
        title,
        slug: title.toLowerCase().replace(" ", "-"),
        descriptionIt: title,
        descriptionEn: title,
        createdBySub: "usr_editor",
      }))
    )
    .returning()

  async function add(projectId: number) {
    const row = await editor.addProjectResource({ projectId, kind: "web", url: "https://example.com" })
    assert.ok(row && "id" in row)
    return row
  }
  const ids = async (id: number) => (await website.getProject({ id }))?.resources.map((row) => row.id)

  const first = await add(project.id)
  const second = await add(project.id)
  const third = await add(project.id)
  const fourth = await add(project.id)
  assert.equal(first.order, 0)
  assert.deepEqual(await editor.deleteProjectResource({ id: second.id }), { error: null })
  assert.deepEqual(await editor.deleteProjectResource({ id: third.id }), { error: null })
  const added = await add(project.id)
  assert.equal(added.order, 4)
  assert.deepEqual(await ids(project.id), [first.id, fourth.id, added.id])

  const foreign = await add(other.id)
  for (const resourceIds of [
    [added.id, second.id, first.id],
    [added.id, foreign.id, first.id],
    [added.id],
    [added.id, fourth.id, first.id, foreign.id],
  ]) {
    assert.deepEqual(await editor.reorderProjectResources({ projectId: project.id, resourceIds }), {
      error: "INVALID_ORDER",
    })
    assert.deepEqual(await ids(project.id), [first.id, fourth.id, added.id])
  }
  assert.deepEqual(await editor.reorderProjectResources({ projectId: 999_999, resourceIds: [first.id] }), {
    error: "NOT_FOUND",
  })
  assert.deepEqual(
    await editor.reorderProjectResources({ projectId: project.id, resourceIds: [added.id, fourth.id, first.id] }),
    { error: null }
  )
  assert.deepEqual(await ids(project.id), [added.id, fourth.id, first.id])
  assert.deepEqual(await ids(other.id), [foreign.id])

  const concurrent = await Promise.all(Array.from({ length: 8 }, () => add(other.id)))
  assert.deepEqual(
    concurrent.map((row) => row.order).sort((a, b) => a - b),
    [1, 2, 3, 4, 5, 6, 7, 8]
  )

  // Two downloads for one platform, told apart by their labels; a blank label is none, in either language.
  const x64 = await editor.addProjectResource({
    projectId: project.id,
    kind: "windows",
    url: "https://example.com/setup-x64.exe",
    labelIt: "  x64 ",
  })
  const arm = await editor.addProjectResource({
    projectId: project.id,
    kind: "windows",
    url: "https://example.com/setup-arm64.exe",
    labelIt: "",
  })
  assert.ok("id" in x64 && "id" in arm)
  assert.deepEqual([x64.labelIt, x64.labelEn], ["x64", null])
  assert.deepEqual([arm.labelIt, arm.labelEn], [null, null])
  const renamed = await editor.editProjectResource({
    id: arm.id,
    kind: "windows",
    url: "https://example.com/setup-arm64.exe",
    labelIt: "ARM64, per i nuovi portatili",
    labelEn: "ARM64, for newer laptops",
  })
  assert.ok("id" in renamed)
  assert.deepEqual([renamed.labelIt, renamed.labelEn], ["ARM64, per i nuovi portatili", "ARM64, for newer laptops"])
  // An edit that leaves the labels out, from a client that does not know them, keeps them; null clears one.
  const kept = await editor.editProjectResource({
    id: x64.id,
    kind: "windows",
    url: "https://example.com/setup-x64.exe",
  })
  assert.ok("id" in kept)
  assert.deepEqual([kept.labelIt, kept.labelEn], ["x64", null])
  const cleared = await editor.editProjectResource({ id: arm.id, kind: "windows", url: arm.url, labelEn: null })
  assert.ok("id" in cleared)
  assert.deepEqual([cleared.labelIt, cleared.labelEn], ["ARM64, per i nuovi portatili", null])
  await editor.editProjectResource({ id: arm.id, kind: "windows", url: arm.url, labelEn: "ARM64, for newer laptops" })
  const detail = await website.getProject({ id: project.id })
  assert.deepEqual(
    detail?.resources.slice(-2).map(({ kind, labelIt, labelEn }) => ({ kind, labelIt, labelEn })),
    [
      { kind: "windows", labelIt: "x64", labelEn: null },
      { kind: "windows", labelIt: "ARM64, per i nuovi portatili", labelEn: "ARM64, for newer laptops" },
    ]
  )

  // The list carries each project's resources, in their order, so a card can offer the first one.
  const listed = await website.getAllProjects()
  assert.deepEqual(listed.find(({ id }) => id === project.id)?.resources, detail?.resources)
  assert.deepEqual(
    listed.find(({ id }) => id === other.id)?.resources.map(({ id }) => id),
    (await website.getProject({ id: other.id }))?.resources.map(({ id }) => id)
  )
} finally {
  await closeBackend?.()
  await admin.unsafe(`DROP DATABASE ${database} WITH (FORCE)`)
  await admin.close()
}
