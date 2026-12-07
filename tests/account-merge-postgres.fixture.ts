import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { SQL } from "bun"
import { eq } from "drizzle-orm"

const port = Number(process.env.SEED_TEST_DB_PORT)
const admin = new SQL({
  hostname: "127.0.0.1",
  port,
  username: "seed_test",
  password: "seed_test",
  database: "postgres",
})
const databaseName = `account_merge_test_${process.pid}`
await admin.unsafe(`CREATE DATABASE ${databaseName}`)
// `@/db` connects to, and migrates, the database the environment names when it is first imported.
Object.assign(process.env, {
  DB_HOST: "127.0.0.1",
  DB_PORT: String(port),
  DB_USER: "seed_test",
  DB_PASS: "seed_test",
  DB_NAME: databaseName,
  ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  LOG_LEVEL: "silent",
})
const { DB } = await import("@/db")
const { schema } = await import("@/db/schema")
const { applyAccountMerge } = await import("@/idp/account-merge")
const { claimRoleSync, createAssociationStore } = await import("@/associations/store-pg")
const { createAssociationService, roleDecision } = await import("@/associations/service")
const { formerSubjects, resolveSubject } = await import("@/idp/merged-subjects")
const { userNames } = await import("@/audit/names")
const { log, newAssignment, newPerson } = await import("@/people/model")
const { createPeoplePgStore } = await import("@/people/store-pg")
const portal = await import("@/db/schema/web/association-portal")
const AP = {
  registry: portal.associationRegistry,
  roleSync: portal.associationRoleSync,
  mail: portal.associationMail,
  promotion: portal.associationPromotion,
  commandKey: portal.associationCommandKey,
}

const P = { persons: schema.peoplePersons, assignments: schema.peopleAssignments, activity: schema.peopleActivity }
const R = {
  documents: schema.regulationsDocuments,
  versions: schema.regulationsVersions,
  drafts: schema.regulationsDrafts,
  assignments: schema.regulationsAssignments,
  deleghe: schema.regulationsDeleghe,
}
const E = { profiles: schema.profiles, requests: schema.requests, signers: schema.signers }
const C = { merges: schema.accountMerges, aliases: schema.mergedSubjects, audit: schema.auditEvents }

const checked: string[] = []
const now = new Date("2026-11-30T10:00:00Z")
const ref = (id: string, name: string) => ({ id, name, email: null })
const B = ref("b-google", "Luca (Google)")
const A = ref("a-aps", "Luca Verdi")
try {
  // People: only B's account is linked, to a record with an admin role.
  const store = createPeoplePgStore(DB)
  await store.transaction(async (u) => {
    const p = newPerson(u.state, { firstName: "Luca", lastName: "Verdi", contactEmail: "", phone: "" }, "hr", now)
    p.accountSub = B.id
    newAssignment(u.state, { personId: p.id, kind: "admin", since: "2026-10-01", assignedBy: "hr", status: "applied" })
    log(u, p.id, "hr", "Seeded", now)
  })

  // Regolamenti: B created a secret draft, both are members of another (B as editor, A as viewer), both hold a
  // delega for the RRI (B's without expiry), and B holds an old revoked one.
  const doc = { key: "rri", title: "RRI", dir: "rri", entry: "RRI.tex", sources: [], outputs: {}, tagPrefix: "rri" }
  await DB.insert(R.documents).values(doc)
  await DB.insert(R.versions).values({
    id: "v1",
    documentKey: "rri",
    label: "v1",
    files: {},
    sourceHash: "x",
    publishedAt: now,
  })
  const draft = (id: string, secret: boolean) => ({
    id,
    documentKey: "rri",
    title: id,
    kind: "modifica" as const,
    state: "bozza" as const,
    baseVersionId: "v1",
    baseFiles: {},
    secret,
    createdBy: B,
    createdAt: now,
    updatedAt: now,
    stateChangedAt: now,
  })
  await DB.insert(R.drafts).values([draft("draft-secret", true), draft("draft-shared", false)])
  const member = (draftId: string, user: typeof A, role: "editor" | "viewer", by: typeof A) => ({
    draftId,
    userSub: user.id,
    user,
    role,
    assignedBy: by,
    assignedAt: now,
  })
  const segretario = ref("segretario", "Segretario")
  await DB.insert(R.assignments).values([
    member("draft-shared", B, "editor", segretario),
    member("draft-shared", A, "viewer", A),
    member("draft-secret", B, "editor", B),
  ])
  const delega = (id: string, grantee: typeof A, extra: object = {}) => ({
    id,
    granteeSub: grantee.id,
    grantee,
    documentKey: "rri",
    grantedBy: segretario,
    createdAt: now,
    ...extra,
  })
  await DB.insert(R.deleghe).values([
    delega("delega-b", B),
    delega("delega-a", A, { expiresAt: new Date("2027-01-31T00:00:00Z") }),
    delega("delega-b-old", B, { revokedAt: now, revokedBy: segretario }),
  ])

  // eSign: B signed in with a CIE once, waits to sign one request and signed another.
  await DB.insert(E.profiles).values({
    sub: B.id,
    name: B.name,
    email: "luca@gmail.com",
    fiscalCode: "VRDLCU00A01F205X",
  })
  const [request] = await DB.insert(E.requests).values({ title: "Verbale", createdBySub: "segretario" }).returning()
  const signer = (position: number, status: "pending" | "signed") => ({
    requestId: request?.id as string,
    position,
    sub: B.id,
    name: B.name,
    places: [],
    status,
  })
  await DB.insert(E.signers).values([signer(0, "signed"), signer(1, "pending")])

  // Associations: B represents one, has a role change waiting for Auth, is the contact on file, has started a
  // handover and has drafted a promotion request.
  const associationId = "00000000-0000-4000-8000-0000000000a1"
  const originalCreationCommand = randomUUID()
  const association = {
    id: associationId,
    legacyId: null,
    revision: 3,
    creator: B.id,
    registered: true,
    status: "active" as const,
    profile: {
      name: "Club",
      acronym: "",
      descriptionIt: "",
      descriptionEn: "",
      logo: null,
      email: "",
      links: [],
      programmes: [],
      campuses: [],
      crossProgramme: false,
      contacts: [],
    },
    published: null,
    members: [{ sub: B.id, name: B.name, role: "responsible" as const, active: true }],
    requests: [],
    events: [],
    invitations: [],
    notes: "",
    commands: [`${B.id}:command-1`],
    contacts: [
      {
        id: "00000000-0000-4000-8000-0000000000c1",
        function: "presidency" as const,
        label: "Presidenza",
        email: "luca@gmail.com",
        name: B.name,
        phone: "",
        visibility: "polinetwork" as const,
        holderSub: B.id,
      },
    ],
    collaboration: { open: false, contactId: null },
    handover: {
      id: "00000000-0000-4000-8000-0000000000d1",
      startedAt: now.toISOString(),
      startedBy: B.id,
      startedByName: B.name,
      confirmedContacts: [],
    },
  }
  await DB.insert(AP.registry).values({
    id: associationId,
    state: association,
    creationKey: `${B.id}:${originalCreationCommand}`,
  })
  await DB.insert(AP.promotion).values({
    id: "00000000-0000-4000-8000-0000000000e1",
    associationId,
    status: "draft",
    content: {
      title: "Evento",
      text: "Testo",
      link: "",
      poster: null,
      channels: [{ channel: "poliassociazioni", programme: null, note: "" }],
      audience: { everyone: true, programmes: [], campuses: [] },
      desiredDate: null,
      deadline: null,
      eventId: null,
    },
    createdBy: B.id,
    createdByName: B.name,
    notify: [],
    createdAt: now,
    updatedAt: now,
  })
  await DB.insert(AP.commandKey).values({ key: `${B.id}:promotion-1`, result: "00000000-0000-4000-8000-0000000000e1" })
  const notificationId = "00000000-0000-4000-8000-0000000000e2"
  await DB.insert(AP.mail).values({
    id: notificationId,
    mail: {
      id: notificationId,
      to: "",
      subject: "Aggiornamento",
      text: "Notifica",
      recipient: { associationId, sub: B.id },
    },
  })
  const refusedId = "00000000-0000-4000-8000-0000000000b4"
  const survivorGrant = randomUUID()
  const survivorDrop = "00000000-0000-4000-8000-0000000000b5"
  await DB.insert(AP.roleSync).values([
    { id: "00000000-0000-4000-8000-0000000000b1", sub: B.id, actor: "staff", intent: "give", reason: "Approved" },
    // B, as an approver, took someone else's role back: the command now acts as A.
    { id: "00000000-0000-4000-8000-0000000000b2", sub: "other", actor: B.id, intent: "drop", reason: "Revoked" },
    // Already attempted, unanswered, and maybe still in flight: Auth may have recorded its payload.
    {
      id: "00000000-0000-4000-8000-0000000000b3",
      sub: B.id,
      actor: B.id,
      intent: "drop",
      reason: "Left",
      active: false,
      attempts: 3,
      lastError: "Auth unavailable",
      lease: "00000000-0000-4000-8000-0000000000c1",
      leasedUntil: new Date(Date.now() + 60_000),
    },
    {
      id: refusedId,
      sub: B.id,
      actor: "staff",
      intent: "give",
      reason: "Approved",
      active: true,
      doneAt: now,
      outcome: "Auth refused",
    },
    {
      id: survivorGrant,
      sub: A.id,
      actor: "staff",
      intent: "give",
      reason: "Previously attempted grant",
      active: true,
      lease: randomUUID(),
    },
    {
      id: survivorDrop,
      sub: A.id,
      actor: "staff",
      intent: "drop",
      reason: "Survivor had no other association",
      active: false,
      lease: randomUUID(),
      leasedUntil: new Date(Date.now() + 60_000),
    },
  ])

  // The event, its retry arriving while it still runs, and a later replay.
  const merge = { jti: "account-merged-1", from: B.id, into: A.id }
  const results = await Promise.all([
    applyAccountMerge(merge, { now: () => now }),
    applyAccountMerge(merge, { now: () => now }),
  ])
  assert.equal(results.filter(Boolean).length, 1)
  assert.deepEqual(results.find(Boolean), {
    people: ["P-0001"],
    regulations: { memberships: 1, mergedMemberships: 1, deleghe: 2, revokedDeleghe: 1 },
    esign: { profile: "copied", signers: 1, jobs: 0 },
    associations: 1,
  })
  assert.equal(await applyAccountMerge(merge, { now: () => now }), null)
  assert.equal((await DB.select().from(C.merges)).length, 1)
  checked.push("an event and its concurrent retry are applied once, and a replay changes nothing")

  const [club] = await DB.select().from(AP.registry)
  assert.deepEqual(
    [club?.state.creator, club?.state.members.map((m) => m.sub), club?.state.commands, club?.state.revision],
    [A.id, [A.id], [`${A.id}:command-1`], 4]
  )
  const queued = (await DB.select().from(AP.roleSync).orderBy(AP.roleSync.seq, AP.roleSync.id)).filter(
    (row) => row.id !== refusedId && row.reason !== "Survivor had no other association" && row.id !== survivorGrant
  )
  assert.deepEqual(
    queued.map((r) => [
      r.id.startsWith("00000000-0000-4000-8000-0000000000b") ? r.id : "new",
      r.sub,
      r.actor,
      r.intent,
      r.active,
      r.outcome,
    ]),
    [
      ["00000000-0000-4000-8000-0000000000b1", A.id, "staff", "give", null, null],
      ["00000000-0000-4000-8000-0000000000b2", "other", A.id, "drop", null, null],
      // The attempted change keeps its payload and is closed; a `sync` for A takes its place, decided at delivery,
      // once the attempt's lease has ended.
      ["00000000-0000-4000-8000-0000000000b3", B.id, B.id, "drop", false, "merged"],
      ["new", A.id, A.id, "sync", null, null],
    ]
  )
  assert.deepEqual([club?.state.contacts.map((c) => c.holderSub), club?.state.handover?.startedBy], [[A.id], A.id])
  assert.deepEqual(
    (await DB.select().from(AP.promotion)).map((p) => p.createdBy),
    [A.id]
  )
  assert.deepEqual(
    (await DB.select().from(AP.commandKey)).map((k) => k.key),
    [`${A.id}:promotion-1`]
  )
  const [notification] = await DB.select().from(AP.mail).where(eq(AP.mail.id, notificationId))
  assert.deepEqual(notification?.mail.recipient, { associationId, sub: A.id })
  const [attempted, replacement] = queued.slice(2)
  assert.equal(replacement?.seq, attempted?.seq)
  assert.equal(replacement?.nextAttempt.getTime(), attempted?.leasedUntil?.getTime())
  const portalStore = createAssociationStore(DB)
  assert(
    (await portalStore.roleIssues()).some(
      (issue) => issue.id === replacement?.id && issue.message === "Auth unavailable"
    )
  )
  const [unchangedGrant] = await DB.select().from(AP.roleSync).where(eq(AP.roleSync.id, survivorGrant))
  assert.equal(unchangedGrant?.doneAt, null)
  const [closedDrop] = await DB.select().from(AP.roleSync).where(eq(AP.roleSync.id, survivorDrop))
  assert.equal(closedDrop?.outcome, "merged")
  const survivorReplacement = (await DB.select().from(AP.roleSync)).find(
    (row) => row.id !== survivorDrop && row.reason === "Survivor had no other association"
  )
  assert(survivorReplacement)
  assert.equal(survivorReplacement.active, null)
  assert.equal(roleDecision(await portalStore.list(), A.id, "drop"), null)
  assert.equal((await claimRoleSync(DB, 60_000))?.sub, "other")
  assert.equal(await claimRoleSync(DB, 60_000), undefined)

  const oldViewer = { sub: B.id, name: B.name, operator: false, manage: true }
  const associationService = createAssociationService(portalStore, "https://admin.example.org")
  await assert.rejects(
    associationService.create(oldViewer, {
      profile: association.profile,
      explanation: "Starting a record",
      submit: false,
      commandId: randomUUID(),
    }),
    { code: "CONFLICT" }
  )
  await assert.rejects(
    associationService.command(oldViewer, {
      action: "access",
      id: associationId,
      revision: 4,
      commandId: randomUUID(),
      explanation: "Applying",
    }),
    { code: "CONFLICT" }
  )
  const { createCreditStore } = await import("@/associations/credits-pg")
  const { createCreditService } = await import("@/associations/credits")
  const { createPromotionStore } = await import("@/associations/promotions-pg")
  const credits = createCreditService(createCreditStore(DB), portalStore, createPromotionStore(DB))
  await assert.rejects(
    credits.saveConfig({ ...oldViewer, creditsManage: true }, await createCreditStore(DB).config()),
    {
      code: "CONFLICT",
    }
  )
  assert.deepEqual(
    await associationService.create(
      { ...oldViewer, sub: A.id, name: A.name },
      {
        profile: association.profile,
        explanation: "Retrying a draft after signing in again",
        submit: false,
        commandId: originalCreationCommand,
      }
    ),
    { id: associationId }
  )
  await portalStore.resolveRoleIssue(refusedId, "retrying-operator", "retry")
  const [retried] = await DB.select().from(AP.roleSync).where(eq(AP.roleSync.actor, "retrying-operator"))
  assert.equal(retried?.sub, A.id)
  checked.push("association representations and pending role changes follow the account")

  const [person] = await DB.select().from(P.persons)
  assert.equal(person?.accountSub, A.id)
  const [role] = await DB.select().from(P.assignments)
  assert.deepEqual([role?.kind, role?.status, role?.endedOn], ["admin", "applied", null])
  const activity = await DB.select().from(P.activity).where(eq(P.activity.personId, "P-0001"))
  assert.ok(activity.some((a) => a.text === "Account merged in PoliNetwork Auth: b-google became part of a-aps"))
  checked.push("People follows the account to the user it was merged into")

  const members = (await DB.select().from(R.assignments)).map((m) => [m.draftId, m.userSub, m.role, m.assignedBy.id])
  assert.deepEqual(members.sort(), [
    ["draft-secret", A.id, "editor", B.id],
    ["draft-shared", A.id, "editor", "segretario"],
  ])
  const [secret] = await DB.select().from(R.assignments).where(eq(R.assignments.draftId, "draft-secret"))
  assert.deepEqual(secret?.user, { ...B, id: A.id })
  checked.push("draft memberships move, keeping the higher access where both were members")

  const deleghe = await DB.select().from(R.deleghe)
  const state = (id: string) => deleghe.find((d) => d.id === id)
  assert.deepEqual([state("delega-b")?.granteeSub, state("delega-b")?.revokedAt], [A.id, null])
  assert.equal(state("delega-a")?.revokedBy?.id, "auth")
  assert.equal(state("delega-b-old")?.granteeSub, A.id)
  assert.equal(state("delega-b-old")?.revokedBy?.id, "segretario")
  const [draftRow] = await DB.select().from(R.drafts).where(eq(R.drafts.id, "draft-secret"))
  assert.equal(draftRow?.createdBy.id, B.id)
  checked.push("deleghe move, one of two for the same document stays, and who did what stays recorded")

  const profiles = await DB.select().from(E.profiles)
  assert.deepEqual(profiles.map((p) => [p.sub, p.fiscalCode]).sort(), [
    [A.id, "VRDLCU00A01F205X"],
    [B.id, "VRDLCU00A01F205X"],
  ])
  const signers = await DB.select().from(E.signers)
  assert.deepEqual(signers.map((s) => [s.position, s.sub]).sort(), [
    [0, B.id],
    [1, A.id],
  ])
  checked.push("eSign moves pending signatures and copies the bound identity, keeping signed ones")

  assert.equal(await resolveSubject(B.id), A.id)
  assert.deepEqual(await formerSubjects(A.id), [B.id])
  const names = await userNames([B.id, A.id, "segretario"])
  assert.equal(names.get(B.id), names.get(A.id))
  const [event] = await DB.select().from(C.audit)
  assert.deepEqual([event?.action, event?.actorKind, event?.targetId], ["people.accountMerged", "service", B.id])
  checked.push("the old subject resolves to the merged user, and the audit log records the merge")

  // A chain: A is merged into C later. B follows to C, and C's record takes the link.
  const chain = await applyAccountMerge({ jti: "account-merged-2", from: A.id, into: "c-new" }, { now: () => now })
  assert.deepEqual(chain?.people, ["P-0001"])
  assert.equal(await resolveSubject(B.id), "c-new")
  assert.deepEqual((await formerSubjects("c-new")).sort(), [A.id, B.id])
  // The same merge under another ID changes nothing more.
  const again = await applyAccountMerge({ jti: "account-merged-3", from: A.id, into: "c-new" }, { now: () => now })
  assert.deepEqual(again, {
    people: [],
    regulations: { memberships: 0, mergedMemberships: 0, deleghe: 0, revokedDeleghe: 0 },
    esign: { profile: "none", signers: 0, jobs: 0 },
    associations: 0,
  })
  checked.push("a chain of merges resolves to the last user, and the same merge twice is harmless")

  // A replay of the first merge, after a manager reset the identity of the last user: B stays an alias of C, and
  // the identity doesn't come back.
  await DB.update(E.profiles).set({ fiscalCode: null, certificateSubject: null }).where(eq(E.profiles.sub, "c-new"))
  const replay = await applyAccountMerge({ jti: "account-merged-4", from: B.id, into: A.id }, { now: () => now })
  assert.deepEqual(replay?.people, [])
  assert.deepEqual(replay?.esign, { profile: "none", signers: 0, jobs: 0 })
  assert.equal(replay?.associations, 0)
  assert.equal(await resolveSubject(B.id), "c-new")
  assert.deepEqual((await formerSubjects("c-new")).sort(), [A.id, B.id])
  const [reset] = await DB.select().from(E.profiles).where(eq(E.profiles.sub, "c-new"))
  assert.equal(reset?.fiscalCode, null)
  checked.push("replaying an earlier merge of a chain keeps the last user, and doesn't bind a reset identity again")

  console.log(JSON.stringify({ checked }))
} finally {
  await DB.$client.close()
  await admin.unsafe(`DROP DATABASE ${databaseName} WITH (FORCE)`)
  await admin.close()
}
