import assert from "node:assert/strict"
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { SQL } from "bun"
import { drizzle } from "drizzle-orm/bun-sql"
import { migrate } from "drizzle-orm/bun-sql/migrator"
import { violatedUnique } from "@/utils/db"
import { freeSlug, projectSlugFromTitle } from "@/utils/slug"
import { migratedDb } from "./migrated-db"

const port = process.env.SEED_TEST_DB_PORT
if (!port) throw new Error("Set SEED_TEST_DB_PORT to a disposable PostgreSQL server")
const connection = { hostname: "127.0.0.1", port: Number(port), username: "seed_test", password: "seed_test" }
const database = `project_slugs_test_${process.pid}`
const admin = new SQL({ ...connection, database: "postgres" })
await admin.unsafe(`CREATE DATABASE ${database}`)
const before = await mkdtemp(join(tmpdir(), "project-slugs-"))
let closeBackend: (() => Promise<void>) | undefined
try {
  // The database as it was before slugs: every migration up to the one that adds them
  const journal = JSON.parse(await readFile("drizzle/meta/_journal.json", "utf8"))
  const slugs = journal.entries.findIndex((entry: { tag: string }) => entry.tag === "0055_project_slugs")
  assert.ok(slugs > 0)
  journal.entries = journal.entries.slice(0, slugs)
  await cp("drizzle", before, { recursive: true })
  await writeFile(join(before, "meta/_journal.json"), JSON.stringify(journal))
  const client = new SQL({ ...connection, database })
  await migrate(drizzle({ client }), { migrationsFolder: before })

  // Projects saved before slugs, among them the old website's pages and titles that need the rule's corners
  const legacy = [
    "WeBeepSync",
    "PoliAuth",
    "PoliDL",
    "PoliMi Webex Enhancer",
    "PoliPlease",
    "WebexHelper",
    "PoliBeepSync",
    "@alpolimibot",
    "The TOL Project",
    "Città Studi — più aule!",
    "2048",
    "!!!",
    "WEBEEPSYNC", // Same slug as WeBeepSync, saved later: it gets "-2"
    "App",
    "App", // app-2…
    "App 2", // …so this one, whose own slug is app-2, gets app-2-2
    "a".repeat(100),
    "a".repeat(100), // Shortened to make room for "-2"
    `${"1".repeat(98)} a`,
    `${"1".repeat(98)} a`, // Shortening leaves only digits: project-2
    "!!!", // project and project-2 are taken: project-3
  ]
  for (const title of legacy)
    await client`INSERT INTO web_projects (title, description_it, description_en, created_by_sub) VALUES (${title}, ${title}, ${title}, 'usr_editor')`
  await client.close()

  Object.assign(process.env, {
    NODE_ENV: "test",
    DB_HOST: connection.hostname,
    DB_PORT: port,
    DB_USER: connection.username,
    DB_PASS: connection.password,
    DB_NAME: database,
    ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  })
  const { DB, SCHEMA } = await migratedDb() // Applies the slugs migration to the projects above
  closeBackend = () => DB.$client.close()

  // The migration's SQL agrees with projectSlugFromTitle and freeSlug, giving each project in id order a free slug
  const filled = await DB.select({ slug: SCHEMA.WEB.projects.slug })
    .from(SCHEMA.WEB.projects)
    .orderBy(SCHEMA.WEB.projects.id)
  const taken = new Set<string>()
  const expected = legacy.map((title) => {
    const slug = freeSlug(projectSlugFromTitle(title), taken)
    taken.add(slug)
    return slug
  })
  assert.deepEqual(
    filled.map(({ slug }) => slug),
    expected
  )
  assert.deepEqual(expected.slice(7, 13), [
    "alpolimibot",
    "the-tol-project",
    "citta-studi-piu-aule",
    "project-2048",
    "project",
    "webeepsync-2",
  ])
  assert.deepEqual(expected.slice(13), [
    "app",
    "app-2",
    "app-2-2",
    "a".repeat(100),
    `${"a".repeat(98)}-2`,
    `${"1".repeat(98)}-a`,
    "project-2",
    "project-3",
  ])
  assert.ok(expected.every((slug) => slug.length <= 100))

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

  // The website finds a project by slug or by its old id; anything else names no project
  const webeep = await website.getProject({ slug: "webeepsync" })
  assert.equal(webeep?.title, "WeBeepSync")
  assert.equal((await website.getProject({ id: webeep.id }))?.slug, "webeepsync")
  for (const slug of ["WeBeepSync", "17", "nope", "webeepsync/", "x".repeat(150)])
    assert.equal(await website.getProject({ slug }), null, slug)
  await assert.rejects(website.getProject({ slug: "x".repeat(201) }))
  assert.ok((await website.getAllProjects()).every(({ slug }) => typeof slug === "string" && slug.length > 0))

  const form = (fields: Record<string, string>) => {
    const data = new FormData()
    for (const [key, value] of Object.entries({
      title: "Aule",
      descriptionIt: "Aule libere",
      descriptionEn: "Free classrooms",
      link: "",
      category: "general",
      ...fields,
    }))
      data.set(key, value)
    return data
  }

  // A new project's slug comes from its title unless given; a taken or malformed one is refused
  const aule = await editor.addProject(form({}))
  assert.ok("id" in aule)
  assert.equal(aule.slug, "aule")
  const again = await editor.addProject(form({ slug: "" }))
  assert.ok("id" in again)
  assert.equal(again.slug, "aule-2")
  const chosen = await editor.addProject(form({ title: "Aule libere", slug: "poliaule" }))
  assert.ok("id" in chosen)
  assert.equal(chosen.slug, "poliaule")
  // A long title's slug is shortened to make room for the number, skipping the numbers already taken
  const long = await editor.addProject(form({ title: "a".repeat(120) }))
  assert.ok("id" in long)
  assert.equal(long.slug, `${"a".repeat(98)}-3`)
  assert.deepEqual(await editor.addProject(form({ slug: "webeepsync" })), { error: "DUPLICATE_SLUG" })
  for (const slug of ["123", "Aule", "aule libere", "-aule"])
    await assert.rejects(editor.addProject(form({ slug })), /lowercase kebab-case|at least one letter/, slug)

  // An edit keeps the slug unless given one; another project's slug is refused
  const kept = await editor.editProject(form({ id: String(again.id), title: "Aule (beta)" }))
  assert.ok("id" in kept)
  assert.deepEqual([kept.title, kept.slug], ["Aule (beta)", "aule-2"])
  const renamed = await editor.editProject(form({ id: String(again.id), slug: "aule-beta" }))
  assert.ok("id" in renamed)
  assert.equal(renamed.slug, "aule-beta")
  assert.equal((await website.getProject({ slug: "aule-beta" }))?.id, again.id)
  assert.equal(await website.getProject({ slug: "aule-2" }), null)
  assert.deepEqual(await editor.editProject(form({ id: String(again.id), slug: "aule" })), { error: "DUPLICATE_SLUG" })
  const same = await editor.editProject(form({ id: String(aule.id), slug: "aule" }))
  assert.ok("id" in same)
  assert.deepEqual(await editor.editProject(form({ id: "999999", slug: "anything" })), { error: "NOT_FOUND" })
  // An unknown project is NOT_FOUND even with a slug another project has
  assert.deepEqual(await editor.editProject(form({ id: "999999", slug: "aule" })), { error: "NOT_FOUND" })

  // Two projects added at once with the same title both get a slug, the second generated again if it lost the race
  const pair = await Promise.all([
    editor.addProject(form({ title: "Gemelli" })),
    editor.addProject(form({ title: "Gemelli" })),
  ])
  assert.deepEqual(pair.map((project) => ("slug" in project ? project.slug : project.error)).sort(), [
    "gemelli",
    "gemelli-2",
  ])

  // A write that loses the race to the unique constraint is recognised by the constraint's name (DUPLICATE_SLUG)
  const clash = await DB.insert(SCHEMA.WEB.projects)
    .values({ title: "Clash", slug: "aule", descriptionIt: "", descriptionEn: "", createdBySub: "usr_editor" })
    .then(
      () => null,
      (error: unknown) => error
    )
  assert.equal(violatedUnique(clash), "web_projects_slug_unique")

  // The audit log names the project a refused slug was meant for, and keeps a changed slug's states
  type AuditEvent = Record<"outcome" | "target_type" | "target_id" | "target_label" | "before" | "after", string | null>
  const events = async (action: string): Promise<AuditEvent[]> =>
    // The states are saved as JSON text inside the jsonb value
    [
      ...(await DB.$client`SELECT outcome, target_type, target_id, target_label,
          (before #>> '{}')::jsonb ->> 'slug' AS before, (after #>> '{}')::jsonb ->> 'slug' AS after
        FROM common_audit_events WHERE action = ${action} ORDER BY id`),
    ]
  const added = await events("addProject")
  assert.deepEqual(
    added.find(({ outcome }) => outcome !== "success"),
    {
      outcome: "failure",
      target_type: "web.project",
      target_id: null,
      target_label: "Aule",
      before: null,
      after: null,
    }
  )
  assert.ok(added.some(({ outcome, after }) => outcome === "success" && after === "poliaule"))
  const edited = await events("editProject")
  assert.deepEqual(
    edited.find(({ outcome }) => outcome !== "success"),
    {
      outcome: "failure",
      target_type: "web.project",
      target_id: String(again.id),
      target_label: "Aule",
      before: null,
      after: null,
    }
  )
  assert.ok(edited.some(({ before, after }) => before === "aule-2" && after === "aule-beta"))
} finally {
  await closeBackend?.()
  await admin.unsafe(`DROP DATABASE ${database} WITH (FORCE)`)
  await admin.close()
  await rm(before, { recursive: true, force: true })
}
