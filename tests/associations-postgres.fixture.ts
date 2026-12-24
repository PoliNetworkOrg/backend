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
import { pgCourseCatalogue } from "@/associations/courses"
import { openMail } from "@/associations/mail-secret"
import { applyAssociationMerge } from "@/associations/merge"
import { createAssociationService, MAX_DAILY_REQUESTS, type Mail, type Viewer } from "@/associations/service"
import { createAssociationStore } from "@/associations/store-pg"
import { createSupportContactStore } from "@/associations/support-contacts"
import { schema } from "@/db/schema"
import { associationMail, associationRegistry, associationSettings } from "@/db/schema/web/association-portal"
import { associations } from "@/db/schema/web/associations"
import { drainWithEffect } from "./fixtures/effect-outbox"

// One run of the outbox's sender, the delivery-state worker.
const drainAssociationMail = drainWithEffect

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
    courses: [],
    crossProgramme: false,
    campuses: [],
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
  // The directory's query reads app-written rows too: registered and active.
  assert((await store.active()).some((r) => r.id === a.id && r.status === "active"))
  assert((await store.active()).every((r) => r.registered && r.status === "active"))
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
  // Off the website, still in the directory: under its registered name, without the published logo.
  assert.equal((await restarted.directory(user)).find((r) => r.id === a.id)?.logo, null)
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

  // PoliNetwork's support contacts: empty until set; each save returns what it replaced, read under the same lock.
  const supportContacts = createSupportContactStore(db)
  const none = { emails: [], whatsapp: [] }
  assert.deepEqual(await supportContacts.get(), none)
  const byEmail = { emails: ["direttivo@example.org"], whatsapp: [] }
  const byPhone = { emails: [], whatsapp: ["+393000000000"] }
  const both = { emails: ["direttivo@example.org"], whatsapp: ["+393000000000"] }
  assert.deepEqual(await supportContacts.replace(byEmail, "first"), { before: none, after: byEmail })
  const concurrent = await Promise.all([
    supportContacts.replace(byPhone, "second"),
    supportContacts.replace(both, "third"),
  ])
  // Serialized: one replaced the first value, the other the value the first wrote.
  const saved = await supportContacts.get()
  const later = concurrent.find((c) => JSON.stringify(c.after) === JSON.stringify(saved))
  const earlier = concurrent.find((c) => c !== later)
  assert(later && earlier)
  assert.deepEqual([earlier.before, later.before], [byEmail, earlier.after])
  const settings = await db.select().from(associationSettings)
  assert.deepEqual(
    settings.map((row) => [row.key, row.updatedBy]),
    [["supportContacts", later.after === both ? "third" : "second"]]
  )

  // A responsible's confirmation: the outbox writes only while the responsible can answer, once a day per applicant.
  const addresses = new Map([
    ["club-owner", "club-owner@example.org"],
    ["club-partner", "club-partner@example.org"],
    ["club-owner2", "club-owner2@example.org"],
  ])
  const confirming = createAssociationService(
    store,
    "https://admin.example.org",
    undefined,
    undefined,
    undefined,
    async (sub) => ({ email: addresses.get(sub) })
  )
  const clubOwner: Viewer = { sub: "club-owner", name: "Club owner", operator: false }
  const clubPartner: Viewer = { sub: "club-partner", name: "Club partner", operator: false }
  const { id: club } = await confirming.create(clubOwner, {
    profile: { ...profile, name: "Club" },
    explanation: "I represent it",
    submit: true,
    commandId: randomUUID(),
  })
  const clubCommand = async (v: Viewer, command: Change) =>
    confirming.command(v, {
      ...command,
      id: club,
      revision: (await store.get(club))?.revision ?? 0,
      commandId: randomUUID(),
    } as Command)
  await clubCommand(staff, {
    action: "review",
    requestId: (await store.get(club))!.requests[0].id,
    decision: "approve",
    reason: "Verified",
  })
  await store.change(club, (r) => {
    r.members.push({ sub: clubPartner.sub, name: clubPartner.name, role: "responsible", active: true })
  })
  const applicant = (n: number): Viewer => ({
    sub: `applicant-${n}`,
    name: `Applicant ${n}`,
    email: `applicant-${n}@example.org`,
    operator: false,
  })
  const askClub = async (v: Viewer) => {
    await clubCommand(v, {
      action: "access",
      explanation: "Sono il tesoriere",
      verification: { method: "responsible" },
    })
    return (await store.get(club))!.requests.at(-1)!.id
  }
  const delivered: Mail[] = []
  const drainClub = async () => {
    delivered.length = 0
    await drainAssociationMail(db, store, async (mail) => void delivered.push(mail))
    return delivered.flatMap((m) => (m.accessConfirmation ? [[m.to, m.accessConfirmation.requestId]] : []))
  }
  const closedAs = async (requestId: string) =>
    (
      await fixtureClient.unsafe(
        `SELECT mail->>'text' AS text FROM web_association_mail
         WHERE mail->'accessConfirmation'->>'requestId' = $1 ORDER BY id`,
        [requestId]
      )
    ).map((row: { text: string }) => row.text)
  // Withdrawn before its mail went out, and sent again: the responsibles hear about the new request.
  const first = await askClub(applicant(1))
  await clubCommand(applicant(1), { action: "withdraw", requestId: first })
  const second = await askClub(applicant(1))
  assert.deepEqual((await drainClub()).sort(), [
    ["club-owner@example.org", second],
    ["club-partner@example.org", second],
  ])
  assert.deepEqual(await closedAs(first), ["Canceled", "Canceled"])
  // Withdrawn and sent again after they heard: not again the same day; the request waits for them in the portal.
  await clubCommand(applicant(1), { action: "withdraw", requestId: second })
  const third = await askClub(applicant(1))
  assert.deepEqual(await drainClub(), [])
  assert.deepEqual(await closedAs(third), ["Canceled", "Canceled"])
  assert((await confirming.get(clubOwner, club)).requests.find((q) => q.id === third)?.canConfirmAccess)
  // Answered by one responsible before the mail went out: nobody is asked any more; the applicant hears the answer.
  const answered = await askClub(applicant(2))
  await clubCommand(clubOwner, { action: "confirmAccess", requestId: answered, decision: "confirm" })
  assert.deepEqual(await drainClub(), [])
  assert.deepEqual(await closedAs(answered), ["Canceled", "Canceled"])
  assert(delivered.some((m) => m.to === applicant(2).email))
  // A responsible who left is not asked; the one who stayed is.
  const afterLeaving = await askClub(applicant(3))
  await clubCommand(clubPartner, { action: "leave", reason: "Graduated" })
  assert.deepEqual(await drainClub(), [["club-owner@example.org", afterLeaving]])
  // A suspended association asks no one.
  const whileSuspended = await askClub(applicant(4))
  await clubCommand(staff, { action: "status", status: "suspended", hide: false, reason: "Check" })
  assert.deepEqual(await drainClub(), [])
  assert.deepEqual(await closedAs(whileSuspended), ["Canceled"])
  await clubCommand(staff, { action: "status", status: "active", hide: false, reason: "Ok" })
  // An unsent confirmation follows its responsible's account merge, and is still delivered.
  const beforeMerge = await askClub(applicant(5))
  await db.transaction((tx) => applyAssociationMerge(tx as never, { from: "club-owner", into: "club-owner2" }))
  const [moved] = await fixtureClient.unsafe(
    `SELECT mail->'accessConfirmation'->>'sub' AS sub FROM web_association_mail
     WHERE sent_at IS NULL AND mail->'accessConfirmation'->>'requestId' = $1`,
    [beforeMerge]
  )
  assert.equal(moved?.sub, "club-owner2")
  assert.deepEqual(await drainClub(), [["club-owner@example.org", beforeMerge]])
  assert.deepEqual(await closedAs(beforeMerge), ["Delivered"])
  // A delivered confirmation follows the merge too: the surviving account isn't asked again about the same applicant.
  addresses.set("club-owner3", "club-owner3@example.org")
  const heard = await askClub(applicant(6))
  assert.deepEqual(await drainClub(), [["club-owner2@example.org", heard]])
  const sentAt = async (requestId: string) =>
    await fixtureClient.unsafe(
      `SELECT sent_at, mail->'accessConfirmation'->>'sub' AS sub FROM web_association_mail
       WHERE mail->'accessConfirmation'->>'requestId' = $1 ORDER BY id`,
      [requestId]
    )
  const [beforeHeardMerge] = await sentAt(heard)
  await db.transaction((tx) => applyAssociationMerge(tx as never, { from: "club-owner2", into: "club-owner3" }))
  const [afterHeardMerge] = await sentAt(heard)
  assert.equal(afterHeardMerge?.sub, "club-owner3")
  assert.deepEqual(afterHeardMerge?.sent_at, beforeHeardMerge?.sent_at)
  assert.deepEqual(await closedAs(heard), ["Delivered"])
  await clubCommand(applicant(6), { action: "withdraw", requestId: heard })
  const again = await askClub(applicant(6))
  assert.deepEqual(await drainClub(), [])
  assert.deepEqual(await closedAs(again), ["Canceled"])

  // Courses and campuses are checked against polimi_courses and round-trip in the stored profile. Profiles stored before
  // them (the legacy backfill) read with none.
  assert.deepEqual([messy.profile.courses, messy.profile.crossProgramme, messy.profile.campuses], [[], false, []])
  const [offered] = await fixtureClient.unsafe(
    `SELECT code, campuses[1] AS campus FROM polimi_courses WHERE active AND cardinality(campuses) > 0 ORDER BY code LIMIT 1`
  )
  assert(offered)
  // Ingegneria Informatica runs under both regulations: two codes, told apart by it.
  assert.deepEqual(
    (await pgCourseCatalogue(db)())
      .filter((c) => c.name === "Ingegneria Informatica" && c.level === "bachelor")
      .map((c) => [c.code, c.regulation])
      .sort(),
    [
      [358, "270"],
      [531, "96/23"],
    ]
  )
  const withCourses = createAssociationService(
    createAssociationStore(db),
    "https://admin.example.org",
    undefined,
    undefined,
    undefined,
    undefined,
    pgCourseCatalogue(db)
  )
  const courseProfile = { ...profile, name: "Corsi", courses: [offered.code], campuses: [offered.campus] }
  const { id: withCoursesId } = await withCourses.create(staff, {
    profile: courseProfile,
    explanation: "Registered by PoliNetwork",
    submit: true,
    commandId: randomUUID(),
  })
  const coursesRecord = await createAssociationStore(db).get(withCoursesId)
  assert.deepEqual(
    [coursesRecord?.profile.courses, coursesRecord?.profile.campuses],
    [[offered.code], [offered.campus]]
  )
  await assert.rejects(
    withCourses.create(staff, {
      profile: { ...courseProfile, courses: [999_999_999] },
      explanation: "Registered by PoliNetwork",
      submit: true,
      commandId: randomUUID(),
    }),
    { message: "Unknown course 999999999" }
  )
  // The catalogue is read without holding a connection, so registrations arriving together on a cold cache cannot wait
  // for each other: with a pool of one, reading it inside the transaction would never end.
  const single = new SQL({ ...connection, database: name, max: 1 })
  try {
    const singleDb = drizzle({ client: single, schema })
    const cold = createAssociationService(
      createAssociationStore(singleDb),
      "https://admin.example.org",
      undefined,
      undefined,
      undefined,
      undefined,
      pgCourseCatalogue(singleDb)
    )
    const registration = (name: string) => ({
      profile: { ...courseProfile, name },
      explanation: "Registered by PoliNetwork",
      submit: true,
      commandId: randomUUID(),
    })
    const first = registration("Insieme 1")
    const together = await Promise.race([
      Promise.all([
        cold.create(staff, first),
        cold.create(staff, registration("Insieme 2")),
        cold.create(staff, first),
      ]),
      Bun.sleep(10_000).then(() => assert.fail("Registrations wait for each other's connection")),
    ])
    assert.equal(together[0].id, together[2].id)
    assert.notEqual(together[0].id, together[1].id)
  } finally {
    await single.close({ timeout: 0 })
  }

  // Contacts and the collaboration flag round-trip as saved, and a record stored before them reads with none.
  assert.deepEqual(
    [messy.profile.contacts, messy.contacts, messy.collaboration],
    [[], [], { open: false, contactId: null, updatedAt: null }]
  )
  const contactsStore = createAssociationStore(db)
  const contactsService = createAssociationService(contactsStore, "https://admin.example.org", undefined, async () => ({
    sub: "contact-rep",
    name: "Referente",
    email: "contact-rep@example.org",
  }))
  const { id: contactsId } = await contactsService.create(staff, {
    profile: { ...profile, name: "Contatti" },
    explanation: "Registered by PoliNetwork",
    submit: true,
    commandId: randomUUID(),
  })
  const contactsRecord = async () => (await contactsStore.get(contactsId))!
  const contactsCommand = async (v: typeof staff, action: object) =>
    contactsService.command(v, {
      ...action,
      id: contactsId,
      revision: (await contactsRecord()).revision,
      commandId: randomUUID(),
    } as never)
  await contactsCommand(staff, {
    action: "add",
    email: "contact-rep@example.org",
    role: "responsible",
    reason: "Verified",
  })
  const linkedContact = <V extends "public" | "associations">(visibility: V) => ({
    id: randomUUID(),
    function: "events" as const,
    label: "Ufficio eventi",
    email: "eventi@example.org",
    name: "Nome",
    phone: "+39 02 0000000",
    visibility,
    linkedSub: "contact-rep",
  })
  const publicContact = linkedContact("public")
  const reservedContact = linkedContact("associations")
  await contactsCommand(staff, {
    action: "publish",
    profile: { ...profile, name: "Contatti", contacts: [publicContact] },
    note: "",
  })
  await contactsCommand(staff, { action: "contacts", contacts: [publicContact, reservedContact] })
  const savedContacts = await contactsRecord()
  assert.deepEqual([savedContacts.published?.contacts, savedContacts.contacts], [[publicContact], [reservedContact]])
  // The public ones did not change, though jsonb returns their keys in another order: nothing to review.
  assert.equal(savedContacts.requests.filter((q) => q.kind === "content" && q.status === "draft").length, 0)
  await contactsCommand(
    { sub: "contact-rep", name: "Referente", email: "contact-rep@example.org", operator: false } as never,
    { action: "collaboration", open: true, contactId: reservedContact.id }
  )
  // So does a handover: it follows its account into another one, and closes once that one is revoked.
  assert.equal(messy.handover, null)
  await contactsCommand(
    { sub: "contact-rep", name: "Referente", email: "contact-rep@example.org", operator: false } as never,
    { action: "handoverStart" }
  )
  await db.transaction((tx) => applyAssociationMerge(tx as never, { from: "contact-rep", into: "contact-rep-new" }))
  const mergedContacts = await contactsRecord()
  assert.equal(mergedContacts.handover?.outgoingSub, "contact-rep-new")
  assert.deepEqual(
    [
      mergedContacts.published?.contacts[0]?.linkedSub,
      mergedContacts.contacts[0]?.linkedSub,
      mergedContacts.collaboration.contactId,
    ],
    ["contact-rep-new", "contact-rep-new", reservedContact.id]
  )
  const stale = async () => (await contactsService.get(staff, contactsId)).contacts.map((c) => c.stale)
  assert.deepEqual(await stale(), [false, false])
  await contactsCommand(staff, { action: "revoke", sub: "contact-rep-new", reason: "Graduated" })
  assert.deepEqual(await stale(), [true, true])
  const handedOver = await contactsRecord()
  assert.deepEqual(
    [handedOver.handover, handedOver.events.filter((e) => e.action.startsWith("handover.")).map((e) => e.action)],
    [null, ["handover.started", "handover.cancelled"]]
  )

  console.log(
    JSON.stringify({
      checked: [
        "support contacts",
        "access confirmation outbox and account merges",
        "legacy backfill",
        "stable IDs",
        "concurrent create",
        "concurrent review",
        "publication",
        "restart",
        "unpublish without deletion",
        "jsonb objects and invitation lookup",
        "concurrent requests over the daily limit",
        "courses and campuses",
        "contacts and the collaboration flag",
        "handover",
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
