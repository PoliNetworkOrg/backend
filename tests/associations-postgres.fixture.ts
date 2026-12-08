import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { SQL } from "bun"
import { eq, sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/bun-sql"
import { migrate } from "drizzle-orm/bun-sql/migrator"
import { type Command, profileSchema } from "@/associations/contract"
import { drainAssociationMail } from "@/associations/mail-outbox"
import { openMail } from "@/associations/mail-secret"
import { createAssociationService, MAX_DAILY_REQUESTS, type Viewer } from "@/associations/service"
import { createAssociationStore } from "@/associations/store-pg"
import { schema } from "@/db/schema"
import { associationMail, associationRegistry } from "@/db/schema/web/association-portal"
import { associations } from "@/db/schema/web/associations"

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
  const staff = { sub: "staff", name: "Staff", operator: true }
  const user = { sub: "new", name: "New", operator: false }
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

  // The daily request limit holds against concurrent requests from one account to different associations.
  const limited: Viewer = { sub: "limit", name: "Limit", operator: false }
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
  assert.equal(invite.mail.action, undefined)
  assert(invite.mail.sealedAction)
  const token = new URL(openMail(invite.mail).action?.url ?? "").searchParams.get("token") ?? ""
  assert(!JSON.stringify(invite.mail).includes(token))
  assert.equal((await service.invitation(token)).associationName, "New")
  assert.deepEqual(await objects(), ["object"])
  assert((await store.published()).some((r) => r.id === a.id))
  const oldPublicId = (await store.get(a.id))?.legacyId
  assert(oldPublicId != null)
  await db.update(associations).set({ name: "Unreviewed legacy edit" }).where(eq(associations.id, oldPublicId))
  assert.equal((await store.published()).find((r) => r.id === a.id)?.published?.name, "New")
  // A crashed last attempt must be closed without sending again.
  await db.update(associationMail).set({ attempts: 20 }).where(eq(associationMail.id, invite.id))
  let exhaustedSendCalls = 0
  await drainAssociationMail(db, store, async () => {
    exhaustedSendCalls++
  })
  assert.equal(exhaustedSendCalls, 0)
  const [closed] = await db.select().from(associationMail).where(eq(associationMail.id, invite.id))
  assert.equal(closed.mail.text, "Undeliverable")
  assert.equal(closed.mail.sealedAction, undefined)
  await service.command(user, {
    id: a.id,
    revision: invited.revision + 1,
    commandId: randomUUID(),
    action: "invite",
    email: "cancelled@example.org",
    role: "collaborator",
    explanation: "Board member",
  })
  const beforeWithdraw = await service.get(user, a.id)
  const canceledRequest = beforeWithdraw.requests.at(-1)
  assert(canceledRequest)
  await service.command(user, {
    id: a.id,
    revision: beforeWithdraw.revision,
    commandId: randomUUID(),
    action: "withdraw",
    requestId: canceledRequest.id,
  })
  const sent: string[] = []
  const send = async (mail: { to: string }) => {
    sent.push(mail.to)
  }
  await Promise.all([drainAssociationMail(db, store, send), drainAssociationMail(db, store, send)])
  assert.deepEqual(sent, [])
  const [canceled] = await db
    .select()
    .from(associationMail)
    .where(sql`${associationMail.mail}->>'to' = 'cancelled@example.org'`)
  assert.equal(canceled?.mail.text, "Canceled")
  assert.equal(canceled?.mail.sealedAction, undefined)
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
  assert.equal((await db.select().from(associations).where(eq(associations.id, oldPublicId))).length, 0)
  assert(!(await restarted.directory()).some((r) => r.id === a.id))
  type Change = Command extends infer T ? (T extends Command ? Omit<T, "id" | "revision" | "commandId"> : never) : never
  const nextCommand = async (command: Change) => {
    const current = await store.get(a.id)
    assert(current)
    await restarted.command(staff, { ...command, id: a.id, revision: current.revision, commandId: randomUUID() })
  }
  await nextCommand({ action: "save", requestId: null, profile, explanation: "Republish" })
  const requestId = (await store.get(a.id))?.requests.at(-1)?.id
  assert(requestId)
  await nextCommand({ action: "submit", requestId })
  await nextCommand({ action: "review", requestId, decision: "approve", reason: "Verified" })
  assert.equal((await store.get(a.id))?.legacyId, oldPublicId)
  assert.equal((await db.select().from(associations).where(eq(associations.id, oldPublicId)))[0]?.name, "New")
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
