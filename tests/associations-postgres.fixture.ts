import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { SQL } from "bun"
import { and, eq, isNull, ne } from "drizzle-orm"
import { drizzle } from "drizzle-orm/bun-sql"
import { migrate } from "drizzle-orm/bun-sql/migrator"
import { profileSchema } from "@/associations/contract"
import { deliverRoleChanges } from "@/associations/delivery"
import { createAssociationService, MAX_DAILY_REQUESTS, type Viewer } from "@/associations/service"
import { claimRoleSync, createAssociationStore, STUCK_ATTEMPTS, updateLeased } from "@/associations/store-pg"
import { schema } from "@/db/schema"
import { associationMail, associationRegistry, associationRoleSync } from "@/db/schema/web/association-portal"
import { associations } from "@/db/schema/web/associations"
import { type PeopleRoles, RoleChangeError, type RoleResult } from "@/people/roles"

const connection = {
  hostname: "127.0.0.1",
  port: Number(process.env.SEED_TEST_DB_PORT),
  username: "seed_test",
  password: "seed_test",
}
const admin = new SQL({ ...connection, database: "postgres" })
const name = `association_test_${process.pid}`
let created = false
let client: SQL | undefined
let folder: string | undefined
try {
  await admin.unsafe("CREATE DATABASE " + name)
  created = true
  const fixtureClient = new SQL({ ...connection, database: name })
  client = fixtureClient
  const db = drizzle({ client, schema })
  folder = await mkdtemp(join(tmpdir(), "association-migrations-"))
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
      name: name === "One" ? "📚".repeat(101) : name === "Two" ? "\t\t" : name,
      descriptionIt: name === "Messy" ? "A".repeat(20_001) : "Italiano",
      descriptionEn: "English",
      createdBySub: "legacy",
      telegram: "https://t.me/test",
      ...(name === "Messy"
        ? {
            // Each fails profileSchema: no scheme, another scheme, a host no URL parser accepts, an email Zod rejects.
            telegram: "t.me/foo",
            youtube: "ftp://x.org",
            website: "https://[",
            email: ".name@example.org",
            logo: "https://[",
            facebook: "https://fb.com/x",
            linkedin: " \thttps://éxample.org./club ",
            spotify: "https://[2001:db8::1]/club",
            instagram: "https://127.0.0.999/",
          }
        : {}),
    }))
  )
  await migrate(db, { migrationsFolder: "./drizzle" })
  const objects = async () =>
    (await fixtureClient.unsafe(`SELECT DISTINCT jsonb_typeof(state) AS t FROM web_association_registry`)).map(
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
    ["https://fb.com/x", "https://éxample.org./club", "https://[2001:db8::1]/club"]
  )
  assert((await service.get(staff, messy.id)).profile.links.length === 3)
  assert(migrated.some((row) => row.profile.name === "📚".repeat(100)))
  assert(migrated.some((row) => row.profile.name === "Association"))
  await service.command(staff, {
    id: messy.id,
    revision: messy.revision,
    commandId: randomUUID(),
    action: "note",
    note: "Private note",
  })
  const [legacy] = await db.select().from(associations).where(eq(associations.name, "Messy"))
  assert.equal(legacy.descriptionIt.length, 20_001)

  assert.deepEqual((await store.published()).map((r) => r.legacyId).sort(), [1, 2, 3])
  assert((await store.published()).some((r) => r.published?.name === "📚".repeat(101)))
  assert.equal((await store.published()).find((r) => r.id === messy.id)?.published?.descriptionIt.length, 20_001)
  assert((await store.byInvitation("missing")) === null)
  assert.deepEqual(await store.roleIssues(), [])
  assert(migrated.every((r) => r.published && r.members.length === 0 && r.legacyId))
  // Migrated profiles meet the registry contract, working and published alike.
  assert(
    migrated.every((r) => profileSchema.safeParse(r.profile).success && profileSchema.safeParse(r.published).success)
  )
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
  // The dismissed change's attempt may still reach Auth: the later one waits until its lease ends.
  assert.equal(await claimRoleSync(db, 60_000), undefined)
  await db
    .update(associationRoleSync)
    .set({ leasedUntil: new Date(Date.now() - 1000) })
    .where(eq(associationRoleSync.id, stuck))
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

  const recovered = randomUUID()
  await db.insert(associationRoleSync).values({
    id: recovered,
    sub: "recovered",
    actor: staff.sub,
    intent: "give",
    reason: "Recovered",
    attempts: STUCK_ATTEMPTS,
    lastError: "503 Unavailable",
    doneAt: new Date(),
    outcome: "applied",
  })
  assert.equal((await store.roleIssues()).find((issue) => issue.id === recovered)?.state, "recovered")
  await service.resolveRoleIssue(staff, { id: recovered, action: "dismiss" })
  assert(!(await store.roleIssues()).some((issue) => issue.id === recovered))

  // An attempt that lost its lease writes nothing, so it can't record a decision, send it, or close the row over the
  // attempt that holds it now.
  const fenced = randomUUID()
  await db
    .insert(associationRoleSync)
    .values({ id: fenced, sub: "fence", actor: staff.sub, intent: "give", reason: "x" })
  const stale = await claimRoleSync(db, 60_000)
  assert.equal(stale?.id, fenced)
  await db
    .update(associationRoleSync)
    .set({ leasedUntil: new Date(Date.now() - 1000) })
    .where(eq(associationRoleSync.id, fenced))
  const holder = await claimRoleSync(db, 60_000)
  assert(stale && holder && holder.lease !== stale.lease)
  assert.equal(await updateLeased(db, stale, { active: true }), false)
  assert.equal(await updateLeased(db, holder, { doneAt: new Date(), outcome: "skipped" }), true)
  assert.equal(await updateLeased(db, stale, { doneAt: new Date(), outcome: "applied" }), false)
  assert.equal(
    (await db.select().from(associationRoleSync).where(eq(associationRoleSync.id, fenced)))[0]?.outcome,
    "skipped"
  )
  await db.delete(associationRoleSync).where(ne(associationRoleSync.id, give.id))

  // Delivery reads Auth's answer: a success without the role bound to `association` is an issue, not `applied`; an
  // unanswered command backs off with its last error; a held role closes as applied.
  await db.delete(associationRoleSync)
  let answer: () => Promise<RoleResult> = async () => ({ roles: [], held: [], assigned: [] })
  const sent: string[] = []
  const auth: PeopleRoles = {
    directory: async () => ({ roles: [], users: [] }),
    change: async (command) => {
      sent.push(`${command.sub} ${command.changes[0]?.kind}`)
      return answer()
    },
  }
  const bound = { key: "referente", name: "Referente associazione", binding: "association" }
  const queue = (id: string) =>
    db.insert(associationRoleSync).values({ id, sub: user.sub, actor: staff.sub, intent: "give", reason: "Approved" })
  const [unbound, down, held] = [randomUUID(), randomUUID(), randomUUID()]
  await queue(unbound)
  await deliverRoleChanges(db, () => store.list(), auth, 60_000)
  assert.deepEqual(
    (await store.roleIssues()).map((i) => [i.id, i.state, i.message]),
    [[unbound, "refused", "PoliNetwork Auth has no role bound to association"]]
  )
  await service.resolveRoleIssue(staff, { id: unbound, action: "dismiss" })
  // Auth refusing the give for the same reason is a refusal too: listed, with retry, never retried on its own.
  const refusedByAuth = randomUUID()
  await queue(refusedByAuth)
  const noBinding = "No role is bound to association in Auth, so the representative was not approved."
  answer = async () => {
    throw new RoleChangeError(409, noBinding)
  }
  await deliverRoleChanges(db, () => store.list(), auth, 60_000)
  assert.deepEqual(
    (await store.roleIssues()).map((i) => [i.id, i.state, i.message]),
    [[refusedByAuth, "refused", noBinding]]
  )
  await service.resolveRoleIssue(staff, { id: refusedByAuth, action: "dismiss" })
  await queue(down)
  answer = async () => {
    throw new RoleChangeError(503, "PoliNetwork Auth could not be reached")
  }
  await deliverRoleChanges(db, () => store.list(), auth, 60_000)
  const [backedOff] = await db.select().from(associationRoleSync).where(eq(associationRoleSync.id, down))
  assert.deepEqual(
    [backedOff?.attempts, backedOff?.lastError, backedOff?.leasedUntil, backedOff?.doneAt, backedOff?.active],
    [1, "503 PoliNetwork Auth could not be reached", null, null, true]
  )
  await db.delete(associationRoleSync).where(eq(associationRoleSync.id, down))
  await queue(held)
  // Auth may confirm the effective role through inheritance, with no direct assignment.
  answer = async () => ({ roles: [bound], held: [bound.key], assigned: [] })
  await deliverRoleChanges(db, () => store.list(), auth, 60_000)
  assert.equal(
    (await db.select().from(associationRoleSync).where(eq(associationRoleSync.id, held)))[0]?.outcome,
    "applied"
  )
  assert.equal(sent.length, 4)
  const operatorRetry = randomUUID()
  await queue(operatorRetry)
  await db
    .update(associationRoleSync)
    .set({ attempts: STUCK_ATTEMPTS })
    .where(eq(associationRoleSync.id, operatorRetry))
  let attempts = 0
  answer = async () => {
    attempts++
    if (attempts === 1) {
      await service.resolveRoleIssue(staff, { id: operatorRetry, action: "retry" })
      throw new RoleChangeError(503, "Auth is temporarily unavailable")
    }
    return { roles: [bound], held: [bound.key], assigned: [] }
  }
  await deliverRoleChanges(db, () => store.list(), auth, 60_000)
  assert.equal(attempts, 2)
  const [retriedImmediately] = await db
    .select()
    .from(associationRoleSync)
    .where(eq(associationRoleSync.id, operatorRetry))
  assert.equal(retriedImmediately.outcome, "applied")

  await db.delete(associationRoleSync)

  // The daily request limit holds against concurrent requests from one account to different associations.
  const limited: Viewer = { sub: "limit", name: "Limit", operator: false, manage: false }
  const now = new Date().toISOString()
  await store.change(messy.id, (r) => {
    for (let n = 0; n < MAX_DAILY_REQUESTS - 1; n++)
      r.requests.push({
        id: randomUUID(),
        redirectId: null,
        kind: "access",
        status: "withdrawn",
        by: limited.sub,
        byName: limited.name,
        explanation: "Earlier",
        response: "",
        profile: null,
        targetSub: limited.sub,
        targetName: limited.name,
        targetEmail: "",
        role: "collaborator",
        email: "",
        remove: false,
        accepted: true,
        createdAt: now,
        updatedAt: now,
        decidedBy: null,
      })
  })
  const [one, two] = migrated.filter((r) => r.id !== messy.id)
  const ask = async (id: string) =>
    service.command(limited, {
      id,
      revision: (await store.get(id))?.revision ?? 0,
      commandId: randomUUID(),
      action: "access",
      explanation: "I represent it",
    })
  const asked = await Promise.allSettled([ask(one.id), ask(two.id)])
  assert.equal(asked.filter((r) => r.status === "fulfilled").length, 1)
  assert.deepEqual(
    asked.flatMap((r) => (r.status === "rejected" ? [r.reason.code] : [])),
    ["TOO_MANY_REQUESTS"]
  )
  const pendingAsks = (await store.list()).flatMap((r) =>
    r.requests.filter((q) => q.by === limited.sub && q.status !== "withdrawn")
  )
  assert.equal(pendingAsks.length, 1)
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
        "attempts that lost their lease write nothing",
        "Auth answers without the role are issues",
        "concurrent requests over the daily limit",
      ],
    })
  )
} finally {
  try {
    try {
      await client?.close()
    } finally {
      if (created) await admin.unsafe("DROP DATABASE " + name)
    }
  } finally {
    try {
      await admin.close()
    } finally {
      if (folder) await rm(folder, { recursive: true, force: true })
    }
  }
}
