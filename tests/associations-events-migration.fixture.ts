import assert from "node:assert/strict"
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { SQL } from "bun"
import { drizzle } from "drizzle-orm/bun-sql"
import { migrate } from "drizzle-orm/bun-sql/migrator"

// A disposable database on the integration server, with the fixed test credentials used in CI.
const config = { hostname: "127.0.0.1", port: Number(process.env.SEED_TEST_DB_PORT), username: "seed_test" }
const password = "seed_test"
const database = `association_events_migration_test_${process.pid}`
const admin = new SQL({ ...config, password, database: "postgres" })
const connection = new SQL({ ...config, password, database })
const checked: string[] = []
const CONSENT_MIGRATION = "0064_association_event_collaborations"
const migrateWith = async (folder: string) => {
  const db = drizzle({ connection: { ...config, password, database, user: config.username } })
  try {
    await migrate(db, { migrationsFolder: folder })
  } finally {
    await db.$client.close()
  }
}
let folder: string | undefined
let createdDatabase = false
try {
  await admin.unsafe(`CREATE DATABASE ${database}`)
  createdDatabase = true
  folder = await mkdtemp(join(tmpdir(), "association-events-migrations-"))
  // The migrations before co-organizer consent, then events as #201 left them.
  await cp("drizzle", folder, { recursive: true })
  const journalPath = join(folder, "meta", "_journal.json")
  const journal = JSON.parse(await readFile(journalPath, "utf8"))
  const at = journal.entries.findIndex((entry: { tag: string }) => entry.tag === CONSENT_MIGRATION)
  assert.ok(at > 0, "the consent migration is in the journal")
  await writeFile(journalPath, JSON.stringify({ ...journal, entries: journal.entries.slice(0, at) }))
  await migrateWith(folder)

  const [alfa, beta, gamma] = [
    "00000000-0000-4000-8000-00000000000a",
    "00000000-0000-4000-8000-00000000000b",
    "00000000-0000-4000-8000-00000000000c",
  ]
  for (const id of [alfa, beta, gamma])
    await connection`INSERT INTO web_association_registry (id, state, creation_key) VALUES (${id}, '{}'::jsonb, ${id})`
  const content = (coOrganizerIds: string[]) => ({
    title: "Serata",
    descriptionIt: "Giochi",
    descriptionEn: "Games",
    startsAt: "2099-01-10T18:00:00.000Z",
    endsAt: null,
    online: false,
    venue: "Aula 1",
    link: "",
    poster: null,
    coOrganizerIds,
  })
  const events = {
    approved: ["00000000-0000-4000-8000-000000000001", "approved", [beta, gamma, beta]],
    cancelled: ["00000000-0000-4000-8000-000000000002", "cancelled", []],
    submitted: ["00000000-0000-4000-8000-000000000003", "submitted", [beta]],
    draft: ["00000000-0000-4000-8000-000000000004", "draft", [beta]],
    changes: ["00000000-0000-4000-8000-000000000005", "changes_requested", [gamma]],
  } as const
  for (const [id, status, coOrganizerIds] of Object.values(events))
    await connection.unsafe(
      `INSERT INTO web_association_event
        (id, association_id, status, revision, content, created_by, created_by_name, created_by_email, created_at, updated_at)
       VALUES ($1, $2, $3, 1, $4::text::jsonb, 'owner', 'Owner', '', '2026-11-01T10:00:00Z', '2026-11-20T10:00:00Z')`,
      [id, alfa, status, JSON.stringify(content([...coOrganizerIds]))]
    )
  // The approved event was approved twice; the cancelled one has no approval in its history.
  for (const at of ["2026-11-05T09:00:00Z", "2026-11-12T09:00:00Z"])
    await connection.unsafe(
      `INSERT INTO web_association_event_transition (id, event_id, kind, from_status, to_status, actor_name, at)
       VALUES (gen_random_uuid(), $1, 'transition', 'submitted', 'approved', 'Staff', $2)`,
      [events.approved[0], at]
    )

  // The submitted event was sent twice; the latest submission is the one waiting for review.
  const latestSubmission = "00000000-0000-4000-8000-0000000000f2"
  for (const [id, at] of [
    ["00000000-0000-4000-8000-0000000000f1", "2026-11-02T09:00:00Z"],
    [latestSubmission, "2026-11-03T09:00:00Z"],
  ])
    await connection.unsafe(
      `INSERT INTO web_association_event_transition (id, event_id, kind, from_status, to_status, actor_name, at)
       VALUES ($1, $2, 'transition', 'draft', 'submitted', 'Owner', $3)`,
      [id, events.submitted[0], at]
    )

  await migrateWith("drizzle")
  const rows = await connection.unsafe(
    `SELECT id, collaboration_decisions AS decisions, published, submission_id, submitted_revision
     FROM web_association_event ORDER BY id`
  )
  const row = (key: keyof typeof events) => rows.find((r: { id: string }) => r.id === events[key][0])

  assert.deepEqual(row("approved").decisions, { [beta]: "legacy", [gamma]: "legacy" })
  assert.deepEqual(row("submitted").decisions, { [beta]: "legacy" })
  for (const key of ["cancelled", "draft", "changes"] as const) assert.deepEqual(row(key).decisions, {}, key)
  checked.push("co-organizers of published and submitted events count as confirmed; drafts start over")

  assert.deepEqual(row("approved").published.content, content([beta, gamma, beta]))
  assert.deepEqual(row("approved").published.collaborationDecisions, { [beta]: "legacy", [gamma]: "legacy" })
  assert.equal(Date.parse(row("approved").published.approvedAt), Date.parse("2026-11-12T09:00:00Z"))
  assert.equal(Date.parse(row("cancelled").published.approvedAt), Date.parse("2026-11-20T10:00:00Z"))
  for (const key of ["submitted", "draft", "changes"] as const) assert.equal(row(key).published, null, key)
  checked.push("approved and cancelled events keep their current content as the published version")

  assert.deepEqual([row("submitted").submission_id, row("submitted").submitted_revision], [latestSubmission, 1])
  for (const key of ["approved", "cancelled", "draft", "changes"] as const)
    assert.deepEqual([row(key).submission_id, row(key).submitted_revision], [null, null], key)
  checked.push("an event waiting for review answers to its latest submission")

  console.log(JSON.stringify({ checked }))
} finally {
  try {
    try {
      await connection.close()
    } finally {
      if (createdDatabase) await admin.unsafe(`DROP DATABASE ${database} WITH (FORCE)`)
    }
  } finally {
    await Promise.all([admin.close(), folder && rm(folder, { recursive: true, force: true })])
  }
}
