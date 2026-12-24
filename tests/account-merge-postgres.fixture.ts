import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { SQL } from "bun"
import { eq } from "drizzle-orm"
import { migratedDb } from "./fixtures/migrated-db"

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
// `migratedDb()` migrates the database the environment names, then `@/db` connects to it.
Object.assign(process.env, {
  DB_HOST: "127.0.0.1",
  DB_PORT: String(port),
  DB_USER: "seed_test",
  DB_PASS: "seed_test",
  DB_NAME: databaseName,
  ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  LOG_LEVEL: "silent",
})
const { DB } = await migratedDb()
const { schema } = await import("@/db/schema")
const { applyAccountMerge } = await import("@/idp/account-merge")
const { createAssociationStore } = await import("@/associations/store-pg")
const { createAssociationService, fingerprint } = await import("@/associations/service")
const { formerSubjects, resolveSubject } = await import("@/idp/merged-subjects")
const { userNames } = await import("@/audit/names")
const { log, newAssignment, newPerson } = await import("@/people/model")
const { createPeoplePgStore } = await import("@/people/store-pg")
const { associationRegistry } = await import("@/db/schema/web/association-portal")
const { projectInvites, projectMail, projectOwners, projectRequests } = await import("@/db/schema/web/project-portal")
const { projects } = await import("@/db/schema/web/projects")
const { createProjectPortalService } = await import("@/projects/service")
const { memoryProjectSupportContacts } = await import("@/projects/support-contacts")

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

  // Associations: B represents one.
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
      courses: [],
      crossProgramme: false,
      campuses: [],
      contacts: [],
    },
    published: null,
    members: [{ sub: B.id, name: B.name, role: "responsible" as const, active: true }],
    requests: [],
    events: [],
    invitations: [],
    contacts: [
      {
        id: "00000000-0000-4000-8000-0000000000c1",
        function: "presidency" as const,
        label: "Presidenza",
        email: "presidenza@example.org",
        name: "",
        phone: "",
        visibility: "associations" as const,
        linkedSub: B.id,
      },
    ],
    collaboration: { open: false, contactId: null, updatedAt: null },
    handover: {
      id: "00000000-0000-4000-8000-0000000000d1",
      outgoingSub: B.id,
      startedAt: "2026-07-20T10:00:00.000Z",
      contactsConfirmedAt: null,
      openItemsReviewedAt: null,
    },
    notes: "",
    commands: [`${B.id}:command-1`],
  }
  // Saved before profiles had courses and contacts: its fingerprint covers the profile without them.
  const { courses: _, crossProgramme: __, campuses: ___, contacts: ____, ...savedProfile } = association.profile
  await DB.insert(associationRegistry).values({
    id: associationId,
    state: {
      ...association,
      creationFingerprint: fingerprint({
        profile: savedProfile,
        explanation: "Retrying a draft after signing in again",
        submit: false,
      }),
    },
    creationKey: `${B.id}:${originalCreationCommand}`,
  })

  // Progetti: B manages one project alone and one with A, and both wait on a claim for a third, which B also lost once.
  const [solo, sharedProject, wanted, taken] = await DB.insert(projects)
    .values(
      ["solo", "shared", "wanted", "taken"].map((slug) => ({
        title: slug,
        slug,
        descriptionIt: "",
        descriptionEn: "",
        createdBySub: "it-lead",
      }))
    )
    .returning()
  const ownerRow = (projectId: number, ownerSub: string) => ({
    projectId,
    ownerSub,
    source: "operator" as const,
    addedBy: "it-lead",
    updatedAt: now,
  })
  await DB.insert(projectOwners).values([
    ownerRow(solo.id, B.id),
    ownerRow(sharedProject.id, B.id),
    ownerRow(sharedProject.id, A.id),
    ownerRow(taken.id, A.id),
  ])
  const claimRow = (requesterSub: string, status: "submitted" | "rejected", projectId = wanted.id) => ({
    id: randomUUID(),
    kind: "claim" as const,
    status,
    projectId,
    requesterSub,
    message: "È mio.",
    verification: { method: "email" as const, email: "luca@example.org" },
    submittedAt: now,
    createdAt: now,
    updatedAt: now,
  })
  // Each also waits on a project the other one manages.
  const [bClaim, bLost, aClaim, bOnTaken, aOnSolo] = await DB.insert(projectRequests)
    .values([
      claimRow(B.id, "submitted"),
      claimRow(B.id, "rejected"),
      claimRow(A.id, "submitted"),
      claimRow(B.id, "submitted", taken.id),
      claimRow(A.id, "submitted", solo.id),
    ])
    .returning()
  // An owner's copy of a decision, still to be sent to B.
  const mailId = randomUUID()
  await DB.insert(projectMail).values({
    id: mailId,
    mail: {
      id: mailId,
      kind: "decision",
      to: { sub: B.id, ownerOf: solo.id },
      requestId: bLost.id,
      outcome: "update",
      subject: "Aggiornamento",
      text: "",
      action: { label: "Apri", url: "https://admin.example.org" },
    },
  })

  // The invitation B became an owner with.
  const inviteToken = "t".repeat(43)
  const [invitation] = await DB.insert(projectInvites)
    .values({
      id: randomUUID(),
      projectId: solo.id,
      email: "luca@example.org",
      tokenHash: createHash("sha256").update(inviteToken).digest("hex"),
      invitedBy: "it-lead",
      expiresAt: new Date(now.getTime() + 86_400_000),
      acceptedBy: B.id,
      acceptedAt: now,
      updatedAt: now,
    })
    .returning()

  // Favorites: B starred two sections of the dashboard, one of which A did too.
  await DB.insert(schema.dashboardFavorites).values([
    { sub: B.id, section: "telegram/users" },
    { sub: B.id, section: "people/soci" },
    { sub: A.id, section: "people/soci" },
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
    projects: { owners: 2, requests: 3, closedClaims: 3 },
    favorites: 2,
  })
  assert.equal(await applyAccountMerge(merge, { now: () => now }), null)
  assert.equal((await DB.select().from(C.merges)).length, 1)
  checked.push("an event and its concurrent retry are applied once, and a replay changes nothing")

  const owners = await DB.select().from(projectOwners)
  assert.deepEqual(
    owners.map((o) => `${o.projectId}:${o.ownerSub}`).sort(),
    [`${solo.id}:${A.id}`, `${sharedProject.id}:${A.id}`, `${taken.id}:${A.id}`].sort()
  )
  const requestsAfter = new Map((await DB.select().from(projectRequests)).map((q) => [q.id, q]))
  assert.deepEqual(
    [bClaim, bLost, aClaim, bOnTaken, aOnSolo].map((q) => {
      const after = requestsAfter.get(q.id)
      return [after?.requesterSub, after?.status, after?.revision, after?.verification !== null]
    }),
    [
      [A.id, "closed", 2, false],
      [A.id, "rejected", 1, true],
      [A.id, "submitted", 0, true],
      // Nothing left to ask: A manages both projects now.
      [A.id, "closed", 2, false],
      [A.id, "closed", 1, false],
    ]
  )
  const [mail] = await DB.select().from(projectMail).where(eq(projectMail.id, mailId))
  assert.deepEqual(mail && "to" in mail.mail ? mail.mail.to : null, { sub: A.id, ownerOf: solo.id })
  // B's old session can no longer write: its rows would land under a retired subject.
  const portal = createProjectPortalService({
    db: DB,
    identity: async (sub) => ({ name: sub }),
    findAccount: async () => null,
    contacts: memoryProjectSupportContacts(),
    dashboardUrl: "https://admin.example.org",
  })
  await assert.rejects(
    portal.leave({ sub: B.id, reviewer: false }, solo.id),
    (error: { cause?: { reason?: string } }) => {
      assert.equal(error.cause?.reason, "ACCOUNT_MERGED")
      return true
    }
  )
  assert.deepEqual(
    (await portal.mine({ sub: A.id, reviewer: false })).projects.map((p) => p.id).sort(),
    [solo.id, sharedProject.id, taken.id].sort()
  )
  // A accepting B's invitation again gets B's answer.
  const [movedInvite] = await DB.select().from(projectInvites).where(eq(projectInvites.id, invitation.id))
  assert.equal(movedInvite?.acceptedBy, A.id)
  const replayed = await portal.invites.accept({ sub: A.id, reviewer: false }, { token: inviteToken })
  assert.deepEqual(replayed, { result: { projectId: solo.id, outcome: "owner", request: null }, replay: true })
  checked.push("projects and requests follow the merge, duplicates collapse, and the old subject cannot write")

  const [club] = await DB.select().from(associationRegistry)
  assert.deepEqual(
    [club?.state.creator, club?.state.members.map((m) => m.sub), club?.state.commands, club?.state.revision],
    [A.id, [A.id], [`${A.id}:command-1`], 4]
  )
  assert.deepEqual(
    club?.state.contacts.map((c) => c.linkedSub),
    [A.id]
  )
  assert.equal(club?.state.handover?.outgoingSub, A.id)
  const oldViewer = { sub: B.id, name: B.name, operator: false }
  const associationService = createAssociationService(createAssociationStore(DB), "https://admin.example.org")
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
  checked.push("association representations, requests and command keys follow the account")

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

  const favorites = await DB.select().from(schema.dashboardFavorites)
  assert.deepEqual(favorites.map((f) => [f.sub, f.section]).sort(), [
    [A.id, "people/soci"],
    [A.id, "telegram/users"],
  ])
  checked.push("the dashboard's favorites move, once each")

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
    projects: { owners: 0, requests: 0, closedClaims: 0 },
    favorites: 0,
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
