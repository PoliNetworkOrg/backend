import assert from "node:assert/strict"
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { SQL } from "bun"
import { drizzle } from "drizzle-orm/bun-sql"
import { migrate } from "drizzle-orm/bun-sql/migrator"
import type { Context } from "@/trpc"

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
  await connection`INSERT INTO people_persons (id, first_name, last_name, created_by, created_at, updated_by, updated_at)
    VALUES ('p-anna', 'Anna', 'Bianchi', 'seed', now(), 'seed', now()), ('p-bruno', 'Bruno', 'Neri', 'seed', now(), 'seed', now())`
  await connection`INSERT INTO web_acknowledgement_groups (id, title, title_en, icon, position, created_by_sub)
    OVERRIDING SYSTEM VALUE VALUES (7, 'IT', 'IT', 'code', 1, 'old')`
  // A group from the Telegram era has only a legacy author.
  await connection`INSERT INTO web_acknowledgement_groups (id, title, title_en, icon, position, legacy_created_by_tg_id)
    OVERRIDING SYSTEM VALUE VALUES (5, 'Design', '', 'palette', 0, 42)`
  await connection`INSERT INTO web_acknowledgements (id, section, group_id, name, detail, detail_en, position, created_by_sub)
    OVERRIDING SYSTEM VALUE VALUES (20, 'website', 7, 'Lorenzo', 'Dev & reviewer', 'Dev & reviewer', 1, 'old'),
           (21, 'website', 7, 'Bianca', 'Main dev', NULL, 0, 'old'),
           (22, 'website', 5, 'Caterina', ' ', NULL, 0, 'old'),
           (30, 'projects', NULL, 'Tommaso', 'Webeepsync', NULL, 2, 'old'),
           (31, 'projects', NULL, 'Dario', 'Webeepsync', 'WeBeep Sync', 3, 'old'),
           (32, 'projects', NULL, 'Gabriele', 'PoliNetwork Auth', NULL, 1, 'old'),
           (33, 'projects', NULL, 'Federica', NULL, NULL, 0, 'old'),
           (34, 'projects', NULL, 'Giulia', 'Altri progetti', 'More projects', 4, 'old')`

  // The cutover must reserve IDs even when the last rows written by the old API were deleted.
  await connection`SELECT setval('web_acknowledgement_groups_id_seq', 99),
    setval('web_acknowledgements_id_seq', 199)`
  await connection`UPDATE web_acknowledgements SET detail_en = repeat('x', 100) WHERE id = 21`

  await connection`INSERT INTO web_projects (title, slug, description_it, description_en, created_by_sub)
    VALUES ('Wè Beep Sync', 'webeep-sync', '', '', 'old'), ('Web', 'web', '', '', 'old')`

  Object.assign(process.env, {
    NODE_ENV: "test",
    DB_HOST: config.hostname,
    DB_PORT: String(config.port),
    DB_USER: config.username,
    DB_PASS: password,
    DB_NAME: database,
    ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  })
  const { DB } = await import("@/db") // Applies the remaining migrations: the projects one copies the page.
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
  assert.deepEqual(
    migrated.projects.map(({ url }) => url),
    ["/progetti/web", null, "/progetti/webeep-sync", null, null]
  )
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
            ["Lorenzo", "Dev & reviewer"],
          ],
        ],
      ],
    ],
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
    ["Altri progetti", [["Federica", null]], []],
  ])
  assert.deepEqual(
    migrated.projects.map(({ nameEn }) => nameEn),
    ["Website redesign", "", "WeBeep Sync", "More projects", "Other projects"]
  )
  assert.deepEqual(migrated.projects[0].sections[1].credits[1], {
    id: 20,
    name: "Lorenzo",
    tag: "Dev & reviewer",
    tagEn: "Dev & reviewer",
    contributorKey: null,
  })
  // The legacy tables are left as they were.
  assert.equal((await connection`SELECT count(*)::int AS count FROM web_acknowledgements`)[0].count, 8)
  // The copies kept their ids, and new rows continue after them.
  const added = ok(await editor.sections.create({ projectId: migrated.projects[0].id, name: "PM", icon: "users" }))
  assert.equal(added.id, 100)
  const longTag = migrated.projects[0].sections[1].credits[0]
  assert.equal(longTag.tagEn?.length, 100)
  assert.equal(ok(await editor.credits.update({ id: longTag.id, tagEn: longTag.tagEn })).tagEn, longTag.tagEn)
  assert.equal(added.position, 2)
  checked.push("the migration copies the website's groups into a project and the projects list into one per note")

  // The page in its old shape, for website deploys that predate `list`
  const legacy = await website.getAll()
  assert.deepEqual(
    legacy.website.map((group) => [group.title, group.entries.map((entry) => [entry.name, entry.detail])]),
    [
      ["Design", [["Caterina", null]]],
      [
        "IT",
        [
          ["Bianca", "Main dev"],
          ["Lorenzo", "Dev & reviewer"],
        ],
      ],
      ["PM", []],
    ]
  )
  assert.deepEqual(
    legacy.projects.map((entry) => [entry.name, entry.detail, entry.detailEn]),
    [
      ["Federica", null, null],
      ["Gabriele", "PoliNetwork Auth", null],
      ["Tommaso", "Webeepsync", null],
      ["Dario", "Webeepsync", "WeBeep Sync"],
      ["Giulia", "Altri progetti", "More projects"],
    ]
  )
  const flatCredit = (id: number) => website.getAll().then(({ projects }) => projects.find((entry) => entry.id === id))
  assert.equal(ok(await editor.updateEntry({ id: 30, detailEn: "One revised credit" })).detailEn, "One revised credit")
  assert.equal((await flatCredit(31))?.detailEn, "WeBeep Sync")
  assert.equal((await website.list()).projects.find(({ name }) => name === "Webeepsync")?.nameEn, "WeBeep Sync")
  assert.equal(ok(await editor.updateEntry({ id: 30, detailEn: "" })).detailEn, null)
  assert.equal((await flatCredit(30))?.detailEn, null)
  assert.equal((await flatCredit(31))?.detailEn, "WeBeep Sync")
  checked.push("getAll keeps the page's old shape")

  await assert.rejects(website.manage(), { code: "FORBIDDEN" })
  assert.equal((await viewer.list()).projects.length, 5)
  assert.equal((await viewer.manage()).projects.length, 5)
  await assert.rejects(website.projects.create({ name: "X" }), { code: "FORBIDDEN" })
  await assert.rejects(viewer.projects.create({ name: "X" }), { code: "FORBIDDEN" })
  await assert.rejects(viewer.sections.create({ projectId: 1, name: "X", icon: "code" }), { code: "FORBIDDEN" })
  await assert.rejects(viewer.credits.create({ projectId: 1, name: "X" }), { code: "FORBIDDEN" })
  checked.push("everyone reads the page, the dashboard its People links; writes need web:content:write")

  const infra = ok(await editor.projects.create({ name: " Infrastruttura ", url: "/progetti/infrastruttura" }))
  assert.deepEqual(infra, {
    id: infra.id,
    name: "Infrastruttura",
    nameEn: "",
    url: "/progetti/infrastruttura",
    position: 5,
  })
  await assert.rejects(editor.projects.create({ name: "  " }), { code: "BAD_REQUEST" })
  await assert.rejects(editor.projects.create({ name: "X", url: "javascript:alert(1)" }), { code: "BAD_REQUEST" })
  await assert.rejects(editor.projects.create({ name: "X", url: "//evil.example" }), { code: "BAD_REQUEST" })
  assert.deepEqual(await editor.projects.update({ id: 999_999, name: "X" }), { error: "NOT_FOUND" })
  assert.deepEqual(
    await editor.projects.update({ id: infra.id, nameEn: "Infrastructure", url: "https://github.com/PoliNetworkOrg" }),
    { ...infra, nameEn: "Infrastructure", url: "https://github.com/PoliNetworkOrg" }
  )
  assert.equal(ok(await editor.projects.update({ id: infra.id, url: "" })).url, null)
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

  const anna = ok(await editor.credits.create({ projectId: infra.id, personId: "p-anna", tag: " Lead " }))
  assert.equal(anna.id, 200)
  assert.deepEqual(
    { name: anna.name, personId: anna.personId, tag: anna.tag, sectionId: anna.sectionId },
    { name: "Anna Bianchi", personId: "p-anna", tag: "Lead", sectionId: null }
  )
  const manual = ok(await editor.credits.create({ projectId: infra.id, sectionId: ops.id, name: "Elia", tag: "" }))
  assert.equal(manual.tag, null)
  assert.deepEqual(await editor.credits.create({ projectId: infra.id, personId: "p-nobody" }), {
    error: "PERSON_NOT_FOUND",
  })
  assert.deepEqual(await editor.credits.create({ projectId: infra.id }), { error: "NAME_REQUIRED" })
  // A section of another project
  assert.deepEqual(
    await editor.credits.create({ projectId: infra.id, sectionId: migrated.projects[0].sections[0].id, name: "X" }),
    { error: "SECTION_NOT_FOUND" }
  )
  await connection`UPDATE people_persons SET first_name = 'Annalisa' WHERE id = 'p-anna'`
  const page = await website.list()
  const infraPage = page.projects.find((project) => project.id === infra.id)
  const publicAnna = infraPage?.credits[0]
  assert.ok(publicAnna?.contributorKey)
  assert.deepEqual(publicAnna, {
    id: anna.id,
    name: "Annalisa Bianchi",
    tag: "Lead",
    tagEn: null,
    contributorKey: publicAnna.contributorKey,
  })
  assert.equal("personId" in (infraPage?.credits[0] ?? {}), false)
  const managed = (await editor.manage()).projects.find((project) => project.id === infra.id)
  assert.deepEqual(managed?.credits[0], {
    id: anna.id,
    name: "Annalisa Bianchi",
    tag: "Lead",
    tagEn: null,
    personId: "p-anna",
    typedName: "Anna Bianchi",
  })
  checked.push(
    "sections and people: a People record's current name, or the name typed in; the website never sees the link"
  )

  // Moving into a section, then to another project, each time at the end of the list
  const moved = ok(await editor.credits.update({ id: anna.id, sectionId: ops.id }))
  assert.deepEqual([moved.sectionId, moved.position], [ops.id, 1])
  const auth = page.projects.find((project) => project.name === "PoliNetwork Auth")
  assert.ok(auth)
  const away = ok(await editor.credits.update({ id: anna.id, projectId: auth.id }))
  assert.deepEqual([away.projectId, away.sectionId, away.position], [auth.id, null, 1])
  // Unlinking keeps the name typed in; linking another record takes its name
  assert.deepEqual(
    [
      ok(await editor.credits.update({ id: anna.id, personId: null })).personId,
      (await website.list()).projects[1].credits[1].name,
    ],
    [null, "Anna Bianchi"]
  )
  assert.equal(ok(await editor.credits.update({ id: manual.id, personId: "p-bruno", tag: "Ops" })).name, "Bruno Neri")
  assert.deepEqual(await editor.credits.update({ id: manual.id, sectionId: 999_999 }), { error: "SECTION_NOT_FOUND" })
  checked.push("people move between sections and projects, link and unlink")

  // A deleted People record leaves the name typed in
  await connection`DELETE FROM people_persons WHERE id = 'p-bruno'`
  const afterDelete = (await editor.manage()).projects.find((project) => project.id === infra.id)
  assert.deepEqual(
    [afterDelete?.sections[0].credits[0].personId, afterDelete?.sections[0].credits[0].name],
    [null, "Bruno Neri"]
  )
  checked.push("a deleted People record keeps its credits under the name typed in")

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
  const webeep = migrated.projects[2]
  assert.deepEqual(
    await editor.credits.reorder({
      projectId: webeep.id,
      sectionId: null,
      ids: webeep.credits.map((credit) => credit.id).reverse(),
    }),
    { error: null }
  )
  assert.deepEqual(await editor.credits.reorder({ projectId: webeep.id, sectionId: null, ids: [31, 30] }), {
    error: null,
  })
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
  const projectIds = (await editor.manage()).projects.map((project) => project.id)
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

  // The old dashboard and the new site share writes, even after the website project has been reordered.
  const compatWebsite = migrated.projects[0]
  const extendedIcon = ok(
    await editor.sections.create({ projectId: compatWebsite.id, name: "Nuova icona", icon: "star" })
  )
  const oldIcon = (await website.getAll()).website.find(({ id }) => id === extendedIcon.id)?.icon
  assert.equal(oldIcon, "smile")
  ok(await editor.updateGroup({ id: extendedIcon.id, title: "Titolo modificato", icon: oldIcon }))
  assert.equal(
    (await editor.manage()).projects
      .find(({ id }) => id === compatWebsite.id)
      ?.sections.find(({ id }) => id === extendedIcon.id)?.icon,
    "star"
  )
  const compatGroup = ok(await editor.createGroup({ title: "Gruppo compatibile", icon: "users" }))
  const compatList = { section: "website", groupId: compatGroup.id } as const
  assert.ok(ok(await editor.updateGroup({ id: compatGroup.id, title: "Gruppo aggiornato" })))
  const groupIds = (await website.getAll()).website.map(({ id }) => id).reverse()
  assert.deepEqual(await editor.reorderGroups({ ids: groupIds }), { error: null })
  assert.deepEqual(
    (await website.getAll()).website.map(({ id }) => id),
    groupIds
  )
  const compatEntry = ok(await editor.createEntry({ list: compatList, name: "Nome prova", detail: "a".repeat(75) }))
  const groupEntry2 = ok(await editor.createEntry({ list: compatList, name: "Seconda persona" }))
  assert.deepEqual(await editor.reorderEntries({ list: compatList, ids: [groupEntry2.id, compatEntry.id] }), {
    error: null,
  })
  assert.equal(
    ok(await editor.updateEntry({ id: compatEntry.id, detailEn: "Translated role" })).detailEn,
    "Translated role"
  )
  const publicCompat = (await website.list()).projects.find(({ id }) => id === compatWebsite.id)
  const compatSection = publicCompat?.sections.find(({ id }) => id === compatGroup.id)
  assert.deepEqual(
    compatSection?.credits.map(({ id }) => id),
    [groupEntry2.id, compatEntry.id]
  )
  assert.equal(compatSection?.credits[1].tag?.length, 75)
  const legacyGroupOrder = (await events("reorderGroups"))[0]
  assert.equal((await reorderedRowIds("updateGroup")).length, legacyGroupOrder.after.changed)
  assert.deepEqual((await reorderedRowIds("updateEntry")).sort(), [compatEntry.id, groupEntry2.id].map(String).sort())
  assert.deepEqual(await editor.deleteGroup({ id: compatGroup.id }), { error: null })
  assert.equal(
    (await website.getAll()).website.some(({ id }) => id === compatGroup.id),
    false
  )
  const flat = { section: "projects" } as const
  const flatIds = async () => (await website.getAll()).projects.map(({ id }) => id)
  const directWebsite = ok(
    await editor.credits.create({ projectId: compatWebsite.id, name: "Credito diretto del sito" })
  )
  const unrankedOrder = await flatIds()
  // The legacy API keeps a credit in the same list position even when its project changes.
  ok(await editor.updateEntry({ id: directWebsite.id, detail: "Progetto di destinazione" }))
  assert.deepEqual(await flatIds(), unrankedOrder)
  const oldCredit = ok(
    await editor.createEntry({ list: flat, name: "Persona dal vecchio admin", detail: "Progetto ponte" })
  )
  const oldCredit2 = ok(await editor.createEntry({ list: flat, name: "Seconda persona", detail: auth.name }))
  assert.deepEqual(await flatIds(), [...unrankedOrder, oldCredit.id, oldCredit2.id])
  const updatedOld = ok(await editor.updateEntry({ id: oldCredit.id, detail: "Progetto di destinazione" }))
  assert.equal(updatedOld.detail, "Progetto di destinazione")
  assert.ok(
    (await website.list()).projects
      .find(({ name }) => name === updatedOld.detail)
      ?.credits.some(({ id }) => id === oldCredit.id)
  )
  assert.deepEqual(await flatIds(), [...unrankedOrder, oldCredit.id, oldCredit2.id])
  const anotherDirect = ok(await editor.credits.create({ projectId: compatWebsite.id, name: "Altro credito diretto" }))
  const legacyOrder = (await flatIds()).reverse()
  assert.ok(legacyOrder.includes(anotherDirect.id))
  assert.deepEqual(await editor.reorderEntries({ list: flat, ids: legacyOrder }), { error: null })
  assert.deepEqual(
    (await website.getAll()).projects.map(({ id }) => id),
    legacyOrder
  )
  assert.deepEqual(await editor.deleteEntry({ id: oldCredit.id }), { error: null })
  assert.equal(
    (await website.getAll()).projects.some(({ id }) => id === oldCredit.id),
    false
  )
  await assert.rejects(viewer.createGroup({ title: "X", icon: "code" }), { code: "FORBIDDEN" })
  checked.push("old dashboard CRUD and ordering operate on the new tables, and getAll includes direct website credits")

  const firstName = "a".repeat(75)
  const lastName = "b".repeat(75)
  await connection`INSERT INTO people_persons (id, first_name, last_name, created_by, created_at, updated_by, updated_at)
    VALUES ('p-alias-1', ${firstName}, ${lastName}, 'seed', now(), 'seed', now()),
           ('p-alias-2', ${firstName}, ${lastName}, 'seed', now(), 'seed', now())`
  const aCredit = ok(await editor.credits.create({ projectId: infra.id, personId: "p-alias-1" }))
  const aSecondCredit = ok(await editor.credits.create({ projectId: infra.id, sectionId: null, personId: "p-alias-1" }))
  const bCredit = ok(await editor.credits.create({ projectId: infra.id, personId: "p-alias-2" }))
  const byId = new Map(
    (await website.list()).projects.find(({ id }) => id === infra.id)?.credits.map((credit) => [credit.id, credit])
  )
  assert.equal(aCredit.name, `${firstName} ${lastName}`)
  const aKey = byId.get(aCredit.id)?.contributorKey
  const bKey = byId.get(bCredit.id)?.contributorKey
  assert.ok(aKey && bKey)
  assert.equal(aKey, byId.get(aSecondCredit.id)?.contributorKey)
  assert.notEqual(aKey, bKey)
  assert.equal(aKey.includes("p-alias-1"), false)
  assert.equal(JSON.stringify(await website.list()).includes("personId"), false)
  const auditInput = (
    await connection`SELECT input #>> '{}' AS input FROM common_audit_events
    WHERE action = 'credits.create' AND target_id = ${String(aCredit.id)}`
  )[0].input
  assert.deepEqual(JSON.parse(auditInput), { projectId: infra.id })
  checked.push("long names and homonyms use opaque contributor keys, and raw personal data stays out of audit input")

  let edit: ReturnType<typeof editor.credits.update> | undefined
  await connection.begin(async (tx) => {
    await tx`UPDATE web_acknowledgement_credits SET project_id = ${auth.id} WHERE id = ${aCredit.id}`
    edit = editor.credits.update({ id: aCredit.id, tag: "Concurrent tag edit" })
    for (let attempt = 0; attempt < 150; attempt++) {
      await tx`SELECT pg_stat_clear_snapshot()`
      const [{ waiting }] = await tx`SELECT EXISTS (SELECT FROM pg_stat_activity WHERE datname = ${database}
        AND wait_event_type = 'Lock' AND query LIKE '%web_acknowledgement_credits%for update%') AS waiting`
      if (waiting) return
      await Bun.sleep(20)
    }
    assert.fail("the tag edit did not wait for the credit lock")
  })
  assert.ok(edit)
  const afterMove = ok(await edit)
  assert.deepEqual([afterMove.projectId, afterMove.tag], [auth.id, "Concurrent tag edit"])
  checked.push("a concurrent tag edit keeps the new location of a moved credit")

  assert.equal(
    ok(await editor.updateEntry({ id: aSecondCredit.id, name: aCredit.name, detailEn: "Linked" })).name,
    aCredit.name
  )
  const alias = async () =>
    (await editor.manage()).projects
      .find(({ id }) => id === infra.id)
      ?.credits.find(({ id }) => id === aSecondCredit.id)
  assert.equal((await alias())?.personId, "p-alias-1")
  await assert.rejects(editor.updateEntry({ id: aSecondCredit.id, name: "x".repeat(121) }), { code: "BAD_REQUEST" })
  ok(await editor.updateEntry({ id: aSecondCredit.id, name: "Manual" }))
  assert.equal((await alias())?.personId, null)
  const unlink = (await events("updateEntry")).find(
    (event) => event.target_id === String(aSecondCredit.id) && event.after?.name === "Manual"
  )
  assert.deepEqual([unlink?.before.personId, unlink?.after.personId], ["p-alias-1", null])

  const { people } = await import("@/people")
  const peopleEditor = {
    sub: "acknowledgements-editor",
    telegramId: null,
    can: (permission: string) => permission === "people:write" || permission === "admin:access",
    holdsRole: () => false,
    access: () => null,
    linkedTelegram: () => null,
    entraObjectId: () => null,
  }
  let creating: ReturnType<typeof editor.credits.create> | undefined
  let merging: ReturnType<typeof people.mergePersons> | undefined
  await connection.begin(async (tx) => {
    // Hold the foreign-key lock so creation reaches the insert but cannot commit yet.
    await tx`SELECT id FROM web_acknowledgement_projects WHERE id = ${infra.id} FOR UPDATE`
    const waitFor = async (query: string, event: string) => {
      for (let attempt = 0; attempt < 150; attempt++) {
        await tx`SELECT pg_stat_clear_snapshot()`
        const [{ waiting }] = await tx`SELECT EXISTS (SELECT FROM pg_stat_activity WHERE datname = ${database}
          AND wait_event_type = 'Lock' AND wait_event = ${event} AND query LIKE ${query}) AS waiting`
        if (waiting) return
        await Bun.sleep(20)
      }
      assert.fail(`no session waited on ${event} for ${query}`)
    }
    creating = editor.credits.create({ projectId: infra.id, personId: "p-alias-1" })
    await waitFor('insert into "web_acknowledgement_credits"%', "transactionid")
    merging = people.mergePersons(peopleEditor, { keepId: "p-anna", removeId: "p-alias-1", dryRun: false })
    await waitFor("%pg_advisory_xact_lock%web_acknowledgement_projects%", "advisory")
  })
  assert.ok(creating && merging)
  const [createdDuringMerge] = await Promise.all([creating.then(ok), merging])
  for (const [projectId, creditId] of [
    [infra.id, createdDuringMerge.id],
    [auth.id, aCredit.id],
  ]) {
    const credit = (await editor.manage()).projects
      .find(({ id }) => id === projectId)
      ?.credits.find(({ id }) => id === creditId)
    assert.deepEqual([credit?.personId, credit?.name], ["p-anna", "Annalisa Bianchi"])
  }
  checked.push("a People merge preserves existing and concurrent credits under the surviving record")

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
