import assert from "node:assert/strict"
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { SQL } from "bun"
import { drizzle } from "drizzle-orm/bun-sql"
import { migrate } from "drizzle-orm/bun-sql/migrator"
import type { Context } from "@/trpc"
import { migratedDb } from "./fixtures/migrated-db"

// A disposable database on the integration server, with the fixed test credentials used in CI.
const config = { hostname: "127.0.0.1", port: Number(process.env.SEED_TEST_DB_PORT), username: "seed_test" }
const password = "seed_test"
const database = `acknowledgements_test_${process.pid}`
const admin = new SQL({ ...config, password, database: "postgres" })
const connection = new SQL({ ...config, password, database })
const checked: string[] = []
const PROJECTS_MIGRATION = "0061_web_acknowledgement_projects"
let closeBackend: (() => Promise<void>) | undefined
let folder: string | undefined
let createdDatabase = false
try {
  await admin.unsafe(`CREATE DATABASE ${database}`)
  createdDatabase = true
  folder = await mkdtemp(join(tmpdir(), "acknowledgements-migrations-"))
  // The migrations before projects, then the page as it was: role groups for the website and the projects list.
  await cp("drizzle", folder, { recursive: true })
  const journalPath = join(folder, "meta", "_journal.json")
  const journal = JSON.parse(await readFile(journalPath, "utf8"))
  const at = journal.entries.findIndex((entry: { tag: string }) => entry.tag === PROJECTS_MIGRATION)
  assert.ok(at > 0, "the projects migration is in the journal")
  await writeFile(journalPath, JSON.stringify({ ...journal, entries: journal.entries.slice(0, at) }))
  const before = drizzle({ connection: { ...config, password, database, user: config.username } })
  try {
    await migrate(before, { migrationsFolder: folder })
  } finally {
    await before.$client.close()
  }
  await connection`INSERT INTO web_acknowledgement_groups (id, title, title_en, icon, position, created_by_sub)
    OVERRIDING SYSTEM VALUE VALUES (7, 'IT', 'IT', 'code', 1, 'old')`
  // A group from the Telegram era has only a legacy author.
  await connection`INSERT INTO web_acknowledgement_groups (id, title, title_en, icon, position, legacy_created_by_tg_id)
    OVERRIDING SYSTEM VALUE VALUES (5, 'Design', '', 'palette', 0, 42)`
  const legacyTag = "Sviluppo e revisione ".repeat(5).trim()
  const legacyTagEn = "Development and review ".repeat(5).trim()
  await connection`INSERT INTO web_acknowledgements (id, section, group_id, name, detail, detail_en, position, created_by_sub)
    OVERRIDING SYSTEM VALUE VALUES (20, 'website', 7, 'Lorenzo', ${legacyTag}, ${legacyTagEn}, 1, 'old'),
           (21, 'website', 7, 'Bianca', 'Main dev', NULL, 0, 'old'),
           (22, 'website', 5, 'Caterina', NULL, NULL, 0, 'old'),
           (30, 'projects', NULL, 'Tommaso', 'Webeepsync', 'Course sync', 2, 'old'),
           (31, 'projects', NULL, 'Dario', 'Webeepsync', 'WeBeep Sync', 3, 'old'),
           (32, 'projects', NULL, 'Gabriele', 'PoliNetwork Auth', NULL, 1, 'old'),
           (33, 'projects', NULL, 'Federica', NULL, NULL, 0, 'old'),
           (34, 'projects', NULL, 'Giulia', 'Altri progetti', 'More projects', 4, 'old'),
           (35, 'projects', NULL, 'Marta', NULL, 'Course Finder', 5, 'old'),
           (36, 'projects', NULL, 'Sara', '', 'Study Rooms', 6, 'old')`

  Object.assign(process.env, {
    NODE_ENV: "test",
    DB_HOST: config.hostname,
    DB_PORT: String(config.port),
    DB_USER: config.username,
    DB_PASS: password,
    DB_NAME: database,
    ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  })
  const { DB } = await migratedDb() // Applies the remaining migrations: the projects one copies the page.
  closeBackend = () => DB.$client.close()

  const acknowledgements = (await import("@/routers/web/acknowledgements")).default
  const context = (permissions: string[]): Context => ({
    auth: {
      kind: "token",
      actor: { kind: "user", sub: "acknowledgements-editor", client: "admin", telegramId: null },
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
  const editor = acknowledgements.createCaller(context(["admin:access", "web:content:write"]))
  const viewer = acknowledgements.createCaller(context(["admin:access"]))
  const website = acknowledgements.createCaller({
    auth: { kind: "token", actor: { kind: "service", client: "website" }, scopes: new Set(["backend:public:read"]) },
  })
  const ok = <T>(result: T): Exclude<T, { error: unknown }> => {
    assert.ok(result && typeof result === "object" && !("error" in result), JSON.stringify(result))
    return result as Exclude<T, { error: unknown }>
  }
  type Page = Awaited<ReturnType<typeof website.list>>
  const outline = (page: Page) =>
    page.projects.map((project) => [
      project.name,
      project.credits.map((credit) => [credit.name, credit.tag]),
      project.sections.map((section) => [section.name, section.credits.map((credit) => [credit.name, credit.tag])]),
    ])

  const migrated = await website.list()
  assert.deepEqual(outline(migrated), [
    [
      "Redesign Sito Web",
      [],
      [
        ["Design", [["Caterina", null]]],
        [
          "IT",
          [
            ["Bianca", "Main dev"],
            ["Lorenzo", legacyTag],
          ],
        ],
      ],
    ],
    ["Altri progetti", [["Federica", null]], []],
    ["PoliNetwork Auth", [["Gabriele", null]], []],
    [
      "Webeepsync",
      [
        ["Tommaso", null],
        ["Dario", null],
      ],
      [],
    ],
    ["Altri progetti", [["Giulia", null]], []],
    ["Course Finder", [["Marta", null]], []],
    ["Study Rooms", [["Sara", null]], []],
  ])
  assert.deepEqual(
    migrated.projects.map(({ nameEn, url }) => [nameEn, url]),
    [
      ["Website redesign", null],
      ["Other projects", null],
      ["", null],
      ["WeBeep Sync", null],
      ["More projects", null],
      ["Course Finder", null],
      ["Study Rooms", null],
    ]
  )
  assert.deepEqual(
    migrated.projects[3].credits.map(({ name, tagEn }) => [name, tagEn]),
    [
      ["Tommaso", "Course sync"],
      ["Dario", null],
    ]
  )
  const legacyCredit = migrated.projects[0].sections[1].credits[1]
  assert.deepEqual(legacyCredit, {
    id: 20,
    name: "Lorenzo",
    tag: legacyTag,
    tagEn: legacyTagEn,
  })
  const savedCredit = ok(await editor.credits.update({ ...legacyCredit, name: "Lorenzo Rossi" }))
  assert.deepEqual([savedCredit.name, savedCredit.tag, savedCredit.tagEn], ["Lorenzo Rossi", legacyTag, legacyTagEn])
  await assert.rejects(editor.credits.update({ id: legacyCredit.id, tagEn: `${legacyTagEn}!` }), {
    code: "BAD_REQUEST",
  })
  assert.deepEqual(
    (await connection`SELECT legacy_created_by_tg_id, created_by_sub FROM web_acknowledgement_projects ORDER BY id`)[0],
    { legacy_created_by_tg_id: "42", created_by_sub: null }
  )
  // The legacy tables are left as they were.
  assert.equal((await connection`SELECT count(*)::int AS count FROM web_acknowledgements`)[0].count, 10)
  // The copies kept their ids, and new rows continue after them.
  const added = ok(await editor.sections.create({ projectId: migrated.projects[0].id, name: "PM", icon: "users" }))
  assert.deepEqual([added.id, added.position], [8, 2])
  checked.push("the migration copies the website's groups into a project and the projects list into one per note")

  assert.equal((await viewer.list()).projects.length, 7)
  await assert.rejects(website.projects.create({ name: "X" }), { code: "FORBIDDEN" })
  await assert.rejects(viewer.projects.create({ name: "X" }), { code: "FORBIDDEN" })
  await assert.rejects(viewer.sections.create({ projectId: 1, name: "X", icon: "code" }), { code: "FORBIDDEN" })
  await assert.rejects(viewer.credits.create({ projectId: 1, name: "X" }), { code: "FORBIDDEN" })
  checked.push("the website and the dashboard read the page; writes need web:content:write")

  const infra = ok(await editor.projects.create({ name: " Infrastruttura ", url: "/progetti/infrastruttura" }))
  assert.deepEqual(infra, {
    id: infra.id,
    name: "Infrastruttura",
    nameEn: "",
    url: "/progetti/infrastruttura",
    position: migrated.projects.length,
  })
  await assert.rejects(editor.projects.create({ name: "  " }), { code: "BAD_REQUEST" })
  await assert.rejects(editor.projects.create({ name: "X", url: "javascript:alert(1)" }), { code: "BAD_REQUEST" })
  await assert.rejects(editor.projects.create({ name: "X", url: "//evil.example" }), { code: "BAD_REQUEST" })
  await assert.rejects(editor.projects.create({ name: "X", url: "/\\evil.example" }), { code: "BAD_REQUEST" })
  await assert.rejects(editor.projects.create({ name: "X", url: "https:example.org" }), { code: "BAD_REQUEST" })
  await assert.rejects(editor.projects.create({ name: "X", url: "https:/example.org" }), { code: "BAD_REQUEST" })
  assert.deepEqual(await editor.projects.update({ id: 999_999, name: "X" }), { error: "NOT_FOUND" })
  assert.deepEqual(
    await editor.projects.update({ id: infra.id, nameEn: "Infrastructure", url: "https://github.com/PoliNetworkOrg" }),
    { ...infra, nameEn: "Infrastructure", url: "https://github.com/PoliNetworkOrg" }
  )
  assert.equal(ok(await editor.projects.update({ id: infra.id, url: "" })).url, null)
  await assert.rejects(editor.projects.update({ id: infra.id, url: "/\t/acknowledgements.invalid" }), {
    code: "BAD_REQUEST",
  })
  assert.deepEqual(
    (
      await connection`SELECT created_by_sub, modified_by_sub FROM web_acknowledgement_projects WHERE id = ${infra.id}`
    )[0],
    { created_by_sub: "acknowledgements-editor", modified_by_sub: "acknowledgements-editor" }
  )
  checked.push("projects: create goes last, update, link validation and authorship")

  const ops = ok(await editor.sections.create({ projectId: infra.id, name: "Ops", icon: "server" }))
  assert.deepEqual(await editor.sections.create({ projectId: 999_999, name: "X", icon: "code" }), {
    error: "PROJECT_NOT_FOUND",
  })
  // @ts-expect-error: only the listed icons are accepted.
  await assert.rejects(editor.sections.create({ projectId: infra.id, name: "X", icon: "rocket" }), {
    code: "BAD_REQUEST",
  })
  assert.equal(ok(await editor.sections.update({ id: ops.id, icon: "shield", nameEn: "Ops" })).icon, "shield")

  const anna = ok(await editor.credits.create({ projectId: infra.id, name: " Anna Bianchi ", tag: " Lead " }))
  assert.deepEqual(
    { id: anna.id, name: anna.name, tag: anna.tag, sectionId: anna.sectionId },
    { id: 37, name: "Anna Bianchi", tag: "Lead", sectionId: null }
  )
  const elia = ok(await editor.credits.create({ projectId: infra.id, sectionId: ops.id, name: "Elia", tag: "" }))
  assert.equal(elia.tag, null)
  // @ts-expect-error: a person needs a name.
  await assert.rejects(editor.credits.create({ projectId: infra.id }), { code: "BAD_REQUEST" })
  await assert.rejects(editor.credits.create({ projectId: infra.id, name: "X", tag: "x".repeat(81) }), {
    code: "BAD_REQUEST",
  })
  // A section of another project
  assert.deepEqual(
    await editor.credits.create({ projectId: infra.id, sectionId: migrated.projects[0].sections[0].id, name: "X" }),
    { error: "SECTION_NOT_FOUND" }
  )
  const page = await website.list()
  assert.deepEqual(page.projects.find((project) => project.id === infra.id)?.credits, [
    { id: anna.id, name: "Anna Bianchi", tag: "Lead", tagEn: null },
  ])
  checked.push("sections and people: names, tags and the section's project are checked")

  // Moving into a section, then to another project, each time at the end of the list
  const moved = ok(await editor.credits.update({ id: anna.id, sectionId: ops.id }))
  assert.deepEqual([moved.sectionId, moved.position], [ops.id, 1])
  const auth = page.projects.find((project) => project.name === "PoliNetwork Auth")
  assert.ok(auth)
  const away = ok(await editor.credits.update({ id: anna.id, projectId: auth.id }))
  assert.deepEqual([away.projectId, away.sectionId, away.position], [auth.id, null, 2])
  assert.equal(ok(await editor.credits.update({ id: elia.id, name: "Elia Rossi", tag: "Ops" })).name, "Elia Rossi")
  assert.deepEqual(await editor.credits.update({ id: elia.id, sectionId: 999_999 }), { error: "SECTION_NOT_FOUND" })
  checked.push("people move between sections and projects")

  const migratedIds = migrated.projects.map((project) => project.id)
  const allIds = [...migratedIds, infra.id]
  assert.deepEqual(await editor.projects.reorder({ ids: migratedIds }), { error: "INVALID_ORDER" })
  assert.deepEqual(await editor.projects.reorder({ ids: [...allIds].reverse() }), { error: null })
  assert.equal((await website.list()).projects[0].name, "Infrastruttura")
  const websiteSections = migrated.projects[0].sections.map((section) => section.id)
  assert.deepEqual(await editor.sections.reorder({ projectId: migratedIds[0], ids: [added.id, ...websiteSections] }), {
    error: null,
  })
  assert.deepEqual(await editor.sections.reorder({ projectId: infra.id, ids: websiteSections }), {
    error: "INVALID_ORDER",
  })
  const webeep = migrated.projects[3]
  assert.deepEqual(
    await editor.credits.reorder({
      projectId: webeep.id,
      sectionId: null,
      ids: webeep.credits.map((credit) => credit.id).reverse(),
    }),
    { error: null }
  )
  const creditVersions = (): Promise<{ id: number; version: string; modified_by_sub: string | null }[]> =>
    connection`
      SELECT id, xmin::text AS version, modified_by_sub
      FROM web_acknowledgement_credits WHERE id IN (30, 31) ORDER BY id
    `
  const changedCredits = await creditVersions()
  assert.deepEqual(
    changedCredits.map((row) => row.modified_by_sub),
    ["acknowledgements-editor", "acknowledgements-editor"]
  )
  assert.deepEqual(await editor.credits.reorder({ projectId: webeep.id, sectionId: null, ids: [31, 30] }), {
    error: null,
  })
  assert.deepEqual(await creditVersions(), changedCredits)
  const reordered = await website.list()
  assert.deepEqual(
    reordered.projects.find((project) => project.id === webeep.id)?.credits.map((credit) => credit.name),
    ["Dario", "Tommaso"]
  )
  assert.deepEqual(
    reordered.projects.find((project) => project.id === migratedIds[0])?.sections.map((section) => section.name),
    ["PM", "Design", "IT"]
  )
  checked.push("projects, sections and people reorder only with every id of their list")

  assert.deepEqual(await editor.sections.delete({ id: ops.id }), { error: null })
  assert.deepEqual(await editor.sections.delete({ id: ops.id }), { error: "NOT_FOUND" })
  assert.equal(
    (await connection`SELECT count(*)::int AS count FROM web_acknowledgement_credits WHERE section_id = ${ops.id}`)[0]
      .count,
    0
  )
  assert.deepEqual(await editor.credits.delete({ id: 31 }), { error: null })
  assert.deepEqual(await editor.credits.delete({ id: 31 }), { error: "NOT_FOUND" })
  assert.deepEqual(await editor.projects.delete({ id: webeep.id }), { error: null })
  assert.deepEqual(await editor.projects.delete({ id: webeep.id }), { error: "NOT_FOUND" })
  assert.equal(
    (
      await connection`SELECT count(*)::int AS count FROM web_acknowledgement_credits WHERE project_id = ${webeep.id}`
    )[0].count,
    0
  )
  checked.push("deleting a person, a section with its people, and a project with everything in it")

  // The router is called on its own here, so actions are its procedure names without the `web.acknowledgements.` prefix.
  const events = async (action: string) => {
    const rows: {
      outcome: string
      target_type: string
      target_id: string
      before: string | null
      after: string | null
    }[] = await connection`SELECT outcome, target_type, target_id, before #>> '{}' AS before, after #>> '{}' AS after
        FROM common_audit_events WHERE action = ${action} ORDER BY id`
    return rows.map((event) => ({
      ...event,
      before: event.before === null ? null : JSON.parse(event.before),
      after: event.after === null ? null : JSON.parse(event.after),
    }))
  }
  const [missing, renamed] = await events("projects.update")
  assert.deepEqual([missing.outcome, missing.before, missing.after], ["failure", null, null])
  assert.deepEqual(
    [renamed.outcome, renamed.target_type, renamed.target_id, renamed.before.nameEn, renamed.after.nameEn],
    ["success", "web.acknowledgementProject", String(infra.id), "", "Infrastructure"]
  )
  const deletedProject = (await events("projects.delete")).find(
    (event: { outcome: string }) => event.outcome === "success"
  )
  assert.deepEqual(
    [
      deletedProject?.target_id,
      deletedProject?.before.name,
      deletedProject?.before.credits.map((c: { name: string }) => c.name),
    ],
    [String(webeep.id), "Webeepsync", ["Tommaso"]]
  )
  const [creditOrder] = await events("credits.reorder")
  assert.deepEqual(
    [
      creditOrder.target_type,
      creditOrder.target_id,
      creditOrder.after.changed,
      creditOrder.after.rows.map((row: { name: string }) => row.name),
    ],
    ["web.acknowledgementProject", String(webeep.id), 2, ["Dario", "Tommaso"]]
  )
  const reorderedRowIds = async (action: string) =>
    (await events(action))
      .filter((event) => event.outcome === "success" && event.after === null)
      .map((event) => event.target_id)
  assert.deepEqual((await reorderedRowIds("projects.update")).sort(), allIds.map(String).sort())
  assert.deepEqual((await reorderedRowIds("sections.update")).sort(), [added.id, ...websiteSections].map(String).sort())
  assert.deepEqual((await reorderedRowIds("credits.update")).sort(), ["30", "31"])
  assert.equal((await events("credits.reorder")).length, 1)
  const created = (await events("credits.create")).find((event: { outcome: string }) => event.outcome === "success")
  assert.deepEqual([created?.target_type, created?.after.name], ["web.acknowledgementCredit", "Anna Bianchi"])
  checked.push("audit events name the target and keep the states before and after")

  const concurrent = (
    await Promise.all(["a", "b", "c"].map((name) => editor.credits.create({ projectId: infra.id, name })))
  ).map(ok)
  assert.equal(new Set(concurrent.map((credit) => credit.position)).size, 3)
  const projectIds = (await editor.list()).projects.map((project) => project.id)
  const infraIds = concurrent.map((credit) => credit.id)
  for (const result of await Promise.all([
    editor.projects.reorder({ ids: [...projectIds].reverse() }),
    editor.projects.reorder({ ids: projectIds }),
    editor.credits.reorder({ projectId: infra.id, sectionId: null, ids: [...infraIds].reverse() }),
    editor.credits.reorder({ projectId: infra.id, sectionId: null, ids: infraIds }),
    // Other lists of the same projects
    editor.credits.create({ projectId: auth.id, name: "Fabio" }),
    editor.sections.create({ projectId: infra.id, name: "Dev", icon: "code" }),
  ]))
    assert.ok(!("error" in result) || result.error === null, JSON.stringify(result))
  checked.push("concurrent additions get distinct positions and reorders finish without deadlock")

  console.log(JSON.stringify({ checked }))
} finally {
  try {
    try {
      await Promise.all([closeBackend?.(), connection.close()])
    } finally {
      if (createdDatabase) await admin.unsafe(`DROP DATABASE ${database} WITH (FORCE)`)
    }
  } finally {
    await Promise.all([admin.close(), folder && rm(folder, { recursive: true, force: true })])
  }
}
