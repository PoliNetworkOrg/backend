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
import { createCreditService } from "@/associations/credits"
import { createCreditStore } from "@/associations/credits-pg"
import { deliverRoleChanges } from "@/associations/delivery"
import { createEventService } from "@/associations/events"
import { createEventStore } from "@/associations/events-pg"
import { createPromotionService } from "@/associations/promotions"
import { createPromotionStore } from "@/associations/promotions-pg"
import { publicAssociations, publicEvents } from "@/associations/public"
import { createAssociationService, MAX_DAILY_REQUESTS, type Viewer } from "@/associations/service"
import { claimRoleSync, createAssociationStore, STUCK_ATTEMPTS, updateLeased } from "@/associations/store-pg"
import { schema } from "@/db/schema"
import { groupLabels } from "@/db/schema/common/group-labels"
import {
  associationCatalogue,
  associationCreditEntry,
  associationEvent,
  associationEventTransition,
  associationMail,
  associationPromotion,
  associationPromotionTransition,
  associationRegistry,
  associationRoleSync,
} from "@/db/schema/web/association-portal"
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
let databaseCreated = false
let client: SQL | undefined
let folder: string | undefined
try {
  await admin.unsafe("CREATE DATABASE " + name)
  databaseCreated = true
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
  // Group labels before the catalogue migration, which seeds programmes from them.
  await db
    .insert(groupLabels)
    .values(
      [
        "didattica.design.triennale.design-della-moda.25-26",
        "didattica.design.triennale.design-della-moda.26-27",
        "didattica.design",
        "ita",
        "bovisa",
        "extra.affitti",
      ].map((label) => ({ label, createdBySub: "legacy" }))
    )
  await migrate(db, { migrationsFolder: "./drizzle" })
  // 0062: one programme per course across cohorts, the six campuses, and backfilled JSON on every record.
  const catalogueRows = await db.select().from(associationCatalogue)
  assert.deepEqual(
    catalogueRows.filter((e) => e.kind === "programme").map((e) => [e.slug, e.nameIt, e.nameEn]),
    [["didattica.design.triennale.design-della-moda", "Design Della Moda (triennale)", "Design Della Moda (bachelor)"]]
  )
  assert.deepEqual(
    catalogueRows
      .filter((e) => e.kind === "campus")
      .map((e) => e.slug)
      .sort(),
    ["bovisa", "cremona", "lecco", "leonardo", "mantova", "piacenza"]
  )
  for (const row of await db.select().from(associationRegistry)) {
    assert.deepEqual(row.state.contacts, [])
    for (const p of [row.state.profile, row.state.published])
      assert.deepEqual([p?.programmes, p?.campuses, p?.crossProgramme, p?.contacts], [[], [], false, []])
  }
  const objects = async () =>
    (await fixtureClient.unsafe(`SELECT DISTINCT jsonb_typeof(state) AS t FROM web_association_registry`)).map(
      (r: { t: string }) => r.t
    )
  assert.deepEqual(await objects(), ["object"])
  const store = createAssociationStore(db)
  const service = createAssociationService(store, "https://admin.example.org")
  const staff = { sub: "staff", name: "Staff", operator: true, manage: true, creditsManage: true }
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
    programmes: [],
    campuses: ["leonardo"],
    crossProgramme: false,
    contacts: [],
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
  // Contacts: the public one goes through review, the others are saved at once and never reach the website.
  const contact = (visibility: "public" | "associations" | "polinetwork") => ({
    id: randomUUID(),
    function: "events" as const,
    label: visibility,
    email: `${visibility}@example.org`,
    name: visibility === "polinetwork" ? "Personal Name" : "",
    phone: "",
    visibility,
    holderSub: null,
  })
  let latest = await service.get(user, a.id)
  await service.command(user, {
    id: a.id,
    revision: latest.revision,
    commandId: randomUUID(),
    action: "contacts",
    contacts: [contact("public"), contact("associations"), contact("polinetwork")],
  })
  latest = await service.get(user, a.id)
  const contactDraft = latest.requests.filter((q) => q.kind === "content").at(-1)
  assert(contactDraft?.status === "draft")
  await service.command(user, {
    id: a.id,
    revision: latest.revision,
    commandId: randomUUID(),
    action: "submit",
    requestId: contactDraft.id,
  })
  latest = await service.get(staff, a.id)
  await service.command(staff, {
    id: a.id,
    revision: latest.revision,
    commandId: randomUUID(),
    action: "review",
    requestId: contactDraft.id,
    decision: "approve",
    reason: "OK",
  })
  const site = (await publicAssociations(store)).find((p) => p.name === "New")
  assert.deepEqual(site?.campuses, [{ slug: "leonardo", nameIt: "Milano Leonardo", nameEn: "Milan Leonardo" }])
  assert.deepEqual(
    site?.contacts?.map((c) => c.label),
    ["public"]
  )
  assert.equal(JSON.stringify(await publicAssociations(store)).includes("Personal Name"), false)
  // Promotion requests: concurrent decisions, retried commands, append-only transitions and the SQL queue.
  const promotions = createPromotionService(createPromotionStore(db), store, "https://admin.example.org")
  const userWithMail = { ...user, email: "new@example.org" }
  const day = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)
  const promotionContent = {
    title: "Evento",
    text: "Testo",
    link: "",
    poster: null,
    channels: [{ channel: "poliassociazioni" as const, programme: null, note: "" }],
    audience: { everyone: true, programmes: [], campuses: [] },
    desiredDate: day,
    deadline: null,
    eventId: null,
  }
  const createKey = randomUUID()
  const [p1, p2] = await Promise.all([
    promotions.create(userWithMail, { associationId: a.id, content: promotionContent, commandId: createKey }),
    promotions.create(userWithMail, { associationId: a.id, content: promotionContent, commandId: createKey }),
  ])
  assert.equal(p1.id, p2.id)
  assert.equal((await db.select().from(associationPromotion)).length, 1)
  const submitKey = randomUUID()
  await Promise.all([
    promotions.command(userWithMail, { id: p1.id, revision: 0, commandId: submitKey, action: "submit" }),
    promotions.command(userWithMail, { id: p1.id, revision: 0, commandId: submitKey, action: "submit" }),
  ])
  const decisions = await Promise.allSettled([
    promotions.command(staff, {
      id: p1.id,
      revision: 1,
      commandId: randomUUID(),
      action: "approve",
      note: "",
      cost: null,
    }),
    promotions.command(staff, { id: p1.id, revision: 1, commandId: randomUUID(), action: "reject", note: "No" }),
  ])
  assert.equal(decisions.filter((d) => d.status === "fulfilled").length, 1)
  const decided = await promotions.get(staff, p1.id)
  assert.equal(decided.transitions.filter((t) => t.to === "submitted").length, 1)
  assert.equal(decided.transitions.filter((t) => t.to === "approved" || t.to === "rejected").length, 1)
  let appendOnly = false
  try {
    await db.update(associationPromotionTransition).set({ note: "edited" })
  } catch {
    appendOnly = true
  }
  assert(appendOnly, "transitions must reject UPDATE")
  assert.equal(
    (await promotions.queue(staff, { from: day, to: day })).length,
    1,
    "the queue filters by the desired day in SQL"
  )
  const [promotionMail] = (await db.select().from(associationMail)).filter(
    (m) => m.mail.template?.kind === "association-promotion"
  )
  // The row names the representative, not an address: delivery looks the address up then.
  assert.equal(promotionMail?.mail.recipient?.sub, userWithMail.sub)
  assert.equal(promotionMail?.mail.recipient?.associationId, a.id)
  // Events: approval publishes them in SQL, past ones drop out, transitions are append-only.
  const eventStore = createEventStore(db)
  const events = createEventService(eventStore, store, "https://admin.example.org")
  const starts = new Date(Date.now() + 3 * 86_400_000).toISOString()
  const created = await events.create(userWithMail, {
    associationId: a.id,
    content: {
      title: "Serata",
      descriptionIt: "IT",
      descriptionEn: "EN",
      startsAt: starts,
      endsAt: null,
      online: true,
      venue: "",
      campus: null,
      link: "",
      poster: null,
    },
    commandId: randomUUID(),
  })
  await events.command(userWithMail, { id: created.id, revision: 0, commandId: randomUUID(), action: "submit" })
  assert.equal((await publicEvents(store, eventStore)).length, 0)
  await events.command(staff, { id: created.id, revision: 1, commandId: randomUUID(), action: "approve", note: "" })
  const calendar = await publicEvents(store, eventStore)
  assert.deepEqual(
    calendar.map((e) => [e.title, e.associationName, e.startsAt]),
    [["Serata", "New", starts]]
  )
  await db
    .update(associationEvent)
    .set({ startsAt: new Date(Date.now() - 3 * 86_400_000) })
    .where(eq(associationEvent.id, created.id))
  assert.equal((await publicEvents(store, eventStore)).length, 0, "past events leave the calendar")
  let eventAppendOnly = false
  try {
    await db.delete(associationEventTransition)
  } catch {
    eventAppendOnly = true
  }
  assert(eventAppendOnly, "event transitions must reject DELETE")
  for (const row of await db.select().from(associationRegistry))
    assert.deepEqual(row.state.collaboration ?? { open: false, contactId: null }, { open: false, contactId: null })
  const [backfilled] = await client.unsafe(
    `SELECT count(*)::int AS n FROM web_association_registry WHERE NOT state ? 'collaboration'`
  )
  assert.equal(backfilled.n, 0)
  // Credits: seeded rules are off; with them on, concurrent approvals never overspend nor debit twice.
  const creditStore = createCreditStore(db)
  const credits = createCreditService(creditStore, store, createPromotionStore(db))
  assert.equal((await credits.config(staff)).enabled, false)
  assert.equal((await credits.config(staff)).semesterGrant, 300)
  await credits.saveConfig(staff, { ...(await credits.config(staff)), enabled: true })
  await credits.operate(staff, {
    associationId: a.id,
    kind: "credit",
    amount: 100,
    reason: "Prova",
    commandId: randomUUID(),
  })
  const paid = {
    ...promotionContent,
    channels: [
      { channel: "course_broadcast" as const, programme: "didattica.design.triennale.design-della-moda", note: "" },
    ],
  }
  const pair = await Promise.all(
    [1, 2].map(async () => {
      const { id } = await promotions.create(userWithMail, {
        associationId: a.id,
        content: paid,
        commandId: randomUUID(),
      })
      await promotions.command(userWithMail, { id, revision: 0, commandId: randomUUID(), action: "submit" })
      return id
    })
  )
  const approvals = await Promise.allSettled(
    [...pair, pair[0]].map((id) =>
      promotions.command(staff, { id, revision: 1, commandId: randomUUID(), action: "approve", note: "", cost: null })
    )
  )
  assert.equal(approvals.filter((r) => r.status === "fulfilled").length, 1, "100 credits pay for one approval only")
  const ledger = await creditStore.entries(a.id)
  assert.deepEqual(
    ledger.map((e) => [e.kind, e.amount]),
    [
      ["credit", 100],
      ["debit", -100],
    ]
  )
  const debited = ledger[1]
  let secondDebit = false
  try {
    await db.insert(associationCreditEntry).values({
      id: randomUUID(),
      associationId: a.id,
      kind: "debit",
      amount: -1,
      reason: "x",
      authorSub: "x",
      authorName: "x",
      promotionId: debited.promotionId,
    })
  } catch {
    secondDebit = true
  }
  assert(secondDebit, "a second debit for the same request must be rejected by the database")
  let ledgerAppendOnly = false
  try {
    await db.update(associationCreditEntry).set({ amount: 1000 })
  } catch {
    ledgerAppendOnly = true
  }
  assert(ledgerAppendOnly, "the ledger must reject UPDATE")
  const winner = debited.promotionId as string
  const winning = await promotions.get(staff, winner)
  await promotions.command(staff, {
    id: winner,
    revision: winning.revision,
    commandId: randomUUID(),
    action: "reject",
    note: "No",
  })
  assert.equal((await credits.account(staff, a.id)).balance, 100, "rejection after approval reverses the debit")
  // Every active registered association gets the semester's credits, once per period.
  const semester = { period: "S1", amount: 300, resetUnused: true, reason: "S" }
  const active = (await store.list()).filter((r) => r.registered && r.status === "active").length
  assert.deepEqual(await credits.semester(staff, semester), { granted: active })
  assert.deepEqual(await credits.semester(staff, semester), { granted: 0 })
  assert.equal((await credits.account(staff, a.id)).balance, 300)
  const visible = async (viewer: { sub: string; name: string; operator: boolean; manage: boolean }) =>
    ((await service.directory(viewer)).find((r) => r.id === a.id)?.contacts ?? []).map((c) => c.label).sort()
  assert.deepEqual(await visible({ sub: "nobody", name: "Nobody", operator: false, manage: false }), ["public"])
  assert.deepEqual(await visible(staff), ["associations", "polinetwork", "public"])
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
        "catalogue seed",
        "registry backfill",
        "contact visibility",
        "promotion idempotency and concurrent decisions",
        "event publication and append-only transitions",
        "concurrent debits and append-only ledger",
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
      if (databaseCreated) await admin.unsafe("DROP DATABASE " + name)
    }
  } finally {
    try {
      await admin.close()
    } finally {
      if (folder) await rm(folder, { recursive: true, force: true })
    }
  }
}
