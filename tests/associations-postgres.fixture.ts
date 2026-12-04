import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { SQL } from "bun"
import { and, eq, isNull, ne } from "drizzle-orm"
import { drizzle } from "drizzle-orm/bun-sql"
import { migrate } from "drizzle-orm/bun-sql/migrator"
import { createAssociationService } from "@/associations/service"
import { claimRoleSync, createAssociationStore, STUCK_ATTEMPTS } from "@/associations/store-pg"
import { schema } from "@/db/schema"
import { associationMail, associationRegistry, associationRoleSync } from "@/db/schema/web/association-portal"
import { associations } from "@/db/schema/web/associations"

const connection = {
  hostname: "127.0.0.1",
  port: Number(process.env.SEED_TEST_DB_PORT),
  username: "seed_test",
  password: "seed_test",
}
const admin = new SQL({ ...connection, database: "postgres" })
const name = `association_test_${process.pid}`
await admin.unsafe(`CREATE DATABASE ${name}`)
const client = new SQL({ ...connection, database: name })
const db = drizzle({ client, schema })
const folder = await mkdtemp(join(tmpdir(), "association-migrations-"))
try {
  await cp("drizzle", folder, { recursive: true })
  const journalPath = join(folder, "meta/_journal.json")
  const journal = JSON.parse(await readFile(journalPath, "utf8"))
  // Everything before the portal, so legacy rows exist when its migration copies them.
  const portal = journal.entries.findIndex((e: { tag: string }) => e.tag.endsWith("_association_portal"))
  assert(portal > 0)
  journal.entries = journal.entries.slice(0, portal)
  await writeFile(journalPath, JSON.stringify(journal))
  await migrate(db, { migrationsFolder: folder })
  await db.insert(associations).values(
    ["One", "Two", "Messy"].map((name) => ({
      name,
      descriptionIt: "Italiano",
      descriptionEn: "English",
      createdBySub: "legacy",
      telegram: "https://t.me/test",
      ...(name === "Messy"
        ? {
            telegram: "t.me/foo",
            website: "ftp://x.org",
            email: "nope",
            logo: "/relative.png",
            facebook: "https://fb.com/x",
          }
        : {}),
    }))
  )
  await migrate(db, { migrationsFolder: "./drizzle" })
  const objects = async () =>
    (await client.unsafe(`SELECT DISTINCT jsonb_typeof(state) AS t FROM web_association_registry`)).map(
      (r: { t: string }) => r.t
    )
  assert.deepEqual(await objects(), ["object"])
  const store = createAssociationStore(db)
  const service = createAssociationService(store, "https://admin.example.org")
  const staff = { sub: "staff", name: "Staff", operator: true, manage: true }
  const user = { sub: "new", name: "New", operator: false, manage: true }
  const migrated = await store.list()
  assert.equal(migrated.length, 3)
  assert.equal(new Set(migrated.map((r) => r.id)).size, 3)
  const messy = migrated.find((r) => r.profile.name === "Messy")!
  assert.equal(messy.profile.logo, null)
  assert.equal(messy.profile.email, "")
  assert.deepEqual(
    messy.profile.links.map((l) => l.url),
    ["https://fb.com/x"]
  )
  assert((await service.get(staff, messy.id)).profile.links.length === 1)
  assert.deepEqual((await store.published()).map((r) => r.legacyId).sort(), [1, 2, 3])
  assert((await store.byInvitation("missing")) === null)
  assert.deepEqual(await store.roleIssues(), [])
  assert(migrated.every((r) => r.published && r.members.length === 0 && r.legacyId))
  const profile = {
    name: "New",
    acronym: "",
    descriptionIt: "IT",
    descriptionEn: "EN",
    email: "",
    logo: null,
    links: [],
  }
  const commandId = randomUUID()
  const [a, b] = await Promise.all([
    service.create(user, { profile, explanation: "Test", submit: true, commandId }),
    service.create(user, { profile, explanation: "Test", submit: true, commandId }),
  ])
  assert.equal(a.id, b.id)
  const record = await service.get(staff, a.id)
  const review = {
    id: a.id,
    revision: record.revision,
    commandId: randomUUID(),
    action: "review" as const,
    requestId: record.requests[0].id,
    decision: "approve" as const,
    reason: "Verified",
  }
  const results = await Promise.allSettled([
    service.command(staff, review),
    service.command(staff, { ...review, commandId: randomUUID() }),
  ])
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1)
  // The approval queued the representative role for Auth in the same transaction, once.
  const queued = await db.select().from(associationRoleSync)
  assert.deepEqual(
    queued.map((r) => [r.sub, r.actor, r.intent, r.doneAt]),
    [[user.sub, staff.sub, "give", null]]
  )
  // A person's changes reach Auth one at a time, in order: a `give` backing off holds back their later `drop`.
  const [give] = queued
  await db
    .update(associationRoleSync)
    .set({ nextAttempt: new Date(Date.now() + 60_000) })
    .where(eq(associationRoleSync.id, give.id))
  const unrelated = randomUUID()
  await db.insert(associationRoleSync).values([
    { id: randomUUID(), sub: user.sub, actor: user.sub, intent: "drop", reason: "Left" },
    { id: unrelated, sub: "someone-else", actor: staff.sub, intent: "give", reason: "Approved" },
  ])
  assert.equal((await claimRoleSync(db, 60_000))?.id, unrelated)
  assert.equal(await claimRoleSync(db, 60_000), undefined)
  await db.delete(associationRoleSync).where(ne(associationRoleSync.id, give.id))
  // A change unanswered after a few attempts shows as stuck, with its last error, and holds back the person's later
  // changes until an operator sends it again or dismisses it. A refusal stays listed until an operator resolves it.
  const [stuck, later, refused] = [randomUUID(), randomUUID(), randomUUID()]
  await db.insert(associationRoleSync).values([
    {
      id: stuck,
      sub: "issue",
      actor: staff.sub,
      intent: "give",
      reason: "Approved",
      attempts: STUCK_ATTEMPTS,
      lastError: "503 Unavailable",
      nextAttempt: new Date(Date.now() + 3_600_000),
      createdAt: new Date(Date.now() - 60_000),
    },
    { id: later, sub: "issue", actor: "issue", intent: "drop", reason: "Left" },
    {
      id: refused,
      sub: "refused",
      actor: "former",
      intent: "give",
      reason: "Approved",
      doneAt: new Date(),
      outcome: "Missing associations:review",
    },
  ])
  const issues = async () => (await store.roleIssues()).map((i) => [i.id, i.state, i.message, i.attempts].join(" "))
  assert.deepEqual(
    (await issues()).sort(),
    [`${refused} refused Missing associations:review 0`, `${stuck} stuck 503 Unavailable ${STUCK_ATTEMPTS}`].sort()
  )
  assert.equal(await claimRoleSync(db, 60_000), undefined)
  await service.resolveRoleIssue(staff, { id: stuck, action: "retry" })
  assert.equal((await claimRoleSync(db, 60_000))?.id, stuck)
  await service.resolveRoleIssue(staff, { id: stuck, action: "dismiss" })
  assert.equal((await claimRoleSync(db, 60_000))?.id, later)
  await service.resolveRoleIssue(staff, { id: refused, action: "retry" })
  const retried = await db
    .select()
    .from(associationRoleSync)
    .where(and(eq(associationRoleSync.sub, "refused"), isNull(associationRoleSync.doneAt)))
  assert.deepEqual(
    retried.map((r) => [r.actor, r.intent, r.active]),
    [[staff.sub, "give", null]]
  )
  assert.deepEqual(await issues(), [])
  await assert.rejects(service.resolveRoleIssue(staff, { id: refused, action: "dismiss" }), { code: "CONFLICT" })
  await db.delete(associationRoleSync).where(ne(associationRoleSync.id, give.id))
  // Requests are counted per requester under their lock, across associations.
  assert.equal(await store.change(a.id, (_, effects) => effects.recentRequests, { requester: user.sub }), 0)
  const current = await service.get(staff, a.id)
  await service.command(user, {
    id: a.id,
    revision: current.revision,
    commandId: randomUUID(),
    action: "save",
    requestId: null,
    profile,
    explanation: "Publish",
  })
  let next = await service.get(staff, a.id)
  await service.command(user, {
    id: a.id,
    revision: next.revision,
    commandId: randomUUID(),
    action: "submit",
    requestId: next.requests.at(-1)!.id,
  })
  next = await service.get(staff, a.id)
  await service.command(staff, {
    id: a.id,
    revision: next.revision,
    commandId: randomUUID(),
    action: "review",
    requestId: next.requests.at(-1)!.id,
    decision: "approve",
    reason: "Approved",
  })
  assert.equal((await db.select().from(associations)).length, 4)
  // App-written rows are jsonb objects, so JSON lookups (invitations, publication) find them.
  const invited = await service.get(user, a.id)
  await service.command(user, {
    id: a.id,
    revision: invited.revision,
    commandId: randomUUID(),
    action: "invite",
    email: "invitee@example.org",
    role: "collaborator",
    explanation: "Board member",
  })
  const [invite] = await db.select().from(associationMail)
  const token = new URL(invite.mail.action?.url ?? "").searchParams.get("token") ?? ""
  assert.equal((await service.invitation(token)).associationName, "New")
  assert.deepEqual(await objects(), ["object"])
  assert((await store.published()).some((r) => r.id === a.id))
  // A new service instance sees persisted publication, roles and history.
  const restarted = createAssociationService(createAssociationStore(db), "https://admin.example.org")
  const persisted = await restarted.get(user, a.id)
  assert(persisted.published)
  assert.equal(persisted.role, "responsible")
  await restarted.command(staff, {
    id: a.id,
    revision: persisted.revision,
    commandId: randomUUID(),
    action: "unpublish",
    reason: "Hide",
  })
  assert.equal((await restarted.get(user, a.id)).published, false)
  assert.equal((await db.select().from(associationRegistry)).length, 4)
  console.log(
    JSON.stringify({
      checked: [
        "legacy backfill",
        "stable IDs",
        "concurrent create",
        "concurrent review",
        "publication",
        "restart",
        "unpublish without deletion",
        "jsonb objects and invitation lookup",
        "role changes delivered in order per person",
        "stuck and refused role changes retried or dismissed",
      ],
    })
  )
} finally {
  await client.close()
  await admin.unsafe(`DROP DATABASE ${name}`)
  await admin.close()
  await rm(folder, { recursive: true, force: true })
}
