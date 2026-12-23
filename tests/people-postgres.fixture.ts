import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { SQL } from "bun"
import { eq, sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/bun-sql"
import { migrate } from "drizzle-orm/bun-sql/migrator"
import { schema } from "@/db/schema"
import { mergedSubjects } from "@/db/schema/common/account-merges"
import { activity, assignments, checklists, invites, mail, persons } from "@/db/schema/people"
import { personRecordSchema, TEAM_IDS } from "@/people/contract"
import { applyAccountMerge } from "@/people/merge"
import { createPeopleService } from "@/people/service"
import { createPeoplePgStore } from "@/people/store-pg"
import type { Viewer } from "@/people/types"
import { fakeAuth } from "./people-auth"

const connection = {
  hostname: "127.0.0.1",
  port: Number(process.env.SEED_TEST_DB_PORT),
  username: "seed_test",
  password: "seed_test",
}
const admin = new SQL({ ...connection, database: "postgres" })
const databaseName = `people_test_${process.pid}`
await admin.unsafe(`CREATE DATABASE ${databaseName}`)
const client = new SQL({ ...connection, database: databaseName })
const db = drizzle({ client, schema })
const checked: string[] = []
try {
  await migrate(db, { migrationsFolder: "./drizzle" })
  const store = createPeoplePgStore(db)
  const permissionSet = new Set([
    "admin:access",
    "people:self",
    "people:read",
    "people:write",
    "people:appoint",
    "people:link",
    "people:delete",
  ])
  const viewer = (sub: string): Viewer => ({
    sub,
    telegramId: null,
    can: (p) => permissionSet.has(p),
    holdsRole: () => false,
    access: () => null,
    linkedTelegram: () => null,
    entraObjectId: () => null,
  })
  const hr = viewer("hr")
  const directory = [
    { sub: "mario", name: "Mario Rossi", email: "mario@example.org" },
    { sub: "anna", name: "Anna Bianchi", email: "anna@example.org" },
  ]
  const auth = fakeAuth()
  const sent: string[] = []
  /** A new service reads Auth again instead of its cached answer. */
  const service = () =>
    createPeopleService({
      store,
      dashboardUrl: "https://admin.example.org",
      directory: async () => directory,
      peopleRoles: auth.auth,
      telegramUsernames: async () => new Map(),
      sendMail: async (m) => {
        sent.push(m.id)
      },
    })
  const people = service()
  const input = (firstName: string) => ({
    firstName,
    lastName: "Neri",
    contactEmail: `${firstName.toLowerCase()}@example.org`,
    phone: "",
  })

  const created = await Promise.all(["Sara", "Paolo", "Luca"].map((name) => people.createPerson(hr, input(name))))
  assert.deepEqual(created.map((c) => c.id).sort(), ["P-0001", "P-0002", "P-0003"])
  checked.push("concurrent writes are serialized")

  await people.assignAdmin(hr, { personId: "P-0001", since: "2026-10-01", capoId: null })
  await people.linkAccount(hr, { personId: "P-0001", accountId: "mario", reason: "Checked in person" })
  assert.deepEqual(auth.held("mario"), ["admin"])
  await people.appointCapo(hr, { personId: "P-0001", since: "2026-10-01", scope: "Ingegneria Informatica" })
  await people.assignAdmin(hr, { personId: "P-0002", since: "2026-10-01", capoId: "P-0001" })
  const record = await people.getPerson(hr, { id: "P-0001" })
  assert.deepEqual(
    record.assignments.map((a) => [a.kind, a.status, a.endedOn]),
    [
      ["admin", "applied", null],
      ["capo", "applied", null],
    ]
  )
  assert.equal(
    record.activity[0].text,
    "PoliNetwork Auth confirmed: Appointed Capo Admin from People (Ingegneria Informatica)"
  )
  assert.equal((await people.listCapos(hr))[0].admins[0].id, "P-0002")
  checked.push("assignments, role commands and the Capo relation round-trip")

  // Changing a team role in Auth ends one assignment and starts another for the same concept in one transaction.
  auth.give("anna", "it-member", "Anna Bianchi")
  assert.equal((await service().listPeople(hr)).length, 4)
  auth.take("anna", "it-member")
  auth.give("anna", "it-lead")
  const anna = (await service().listPeople(hr)).find((p) => p.account.status === "linked" && p.account.sub === "anna")
  assert.deepEqual(
    anna?.assignments.map((a) => [a.teamRole, a.endedOn === null]),
    [
      ["member", false],
      ["lead", true],
    ]
  )
  checked.push("a record is created for a role given in Auth, and follows it")

  // Linking HR's record to that account folds the automatic one into it, in one transaction.
  const automaticId = anna?.id as string
  const retiredId = crypto.randomUUID()
  await db.insert(assignments).values({
    id: retiredId,
    personId: automaticId,
    kind: "team",
    team: "intl",
    teamRole: "member",
    since: "2026-10-01",
    assignedBy: "hr",
    change: "start",
    status: "pending",
  })
  assert.deepEqual(
    (await people.listTeams(hr)).map((team) => team.id),
    ["it", "hr", "design", "events"]
  )
  const beforeLink = personRecordSchema.parse(await people.getPerson(hr, { id: automaticId }))
  assert.deepEqual(
    beforeLink.assignments.map((a) => a.team),
    ["it", "it"]
  )
  const { id: hrAnna } = await people.createPerson(hr, input("Anna"))
  // As a member: the automatic record already leads IT, and an older answer from Auth must not undo that.
  await people.addTeamMember(hr, { teamId: "it", personId: hrAnna, role: "member", since: "2026-10-01", fields: {} })
  await service().linkAccount(hr, { personId: hrAnna, accountId: "anna", reason: "Same person" })
  const absorbed = await service().getPerson(hr, { id: hrAnna })
  assert.equal(absorbed.assignments.filter((a) => !a.endedOn).length, 1)
  assert.ok(absorbed.activity.some((a) => a.text === "Created from a role held in PoliNetwork Auth"))
  assert.equal((await db.select().from(persons).where(eq(persons.id, automaticId))).length, 0)
  assert.equal((await db.select().from(assignments).where(eq(assignments.id, retiredId)))[0].personId, hrAnna)
  checked.push("an automatic record is absorbed by the record linked to its account")

  await assert.rejects(
    people.linkAccount(hr, { personId: "P-0003", accountId: "mario", reason: "Wrong person" }),
    /already linked/
  )
  await assert.rejects(
    db.insert(assignments).values({
      id: crypto.randomUUID(),
      personId: "P-0001",
      kind: "admin",
      since: "2026-10-01",
      assignedBy: "x",
      change: "start",
      status: "applied",
    })
  )
  const [{ count }] = await client`select count(*)::int as count from people_persons where account_sub = 'mario'`
  assert.equal(count, 1)
  assert.equal((await db.select().from(persons)).length, 4)
  checked.push("constraints hold one account and one current assignment per concept")

  // Unlinking takes the roles back in Auth, then detaches the account with its link details.
  await service().unlinkAccount(hr, { personId: "P-0001", reason: "Wrong person" })
  assert.deepEqual(auth.held("mario"), [])
  const [unlinked] = await db.select().from(persons).where(eq(persons.id, "P-0001"))
  assert.equal(unlinked.accountSub, null)
  assert.equal(unlinked.linkedAt, null)
  const recent = await service().listRecentLinks(hr)
  assert.deepEqual(
    recent.map((r) => [r.person.id, r.method]),
    [[hrAnna, "manual"]]
  )
  checked.push("unlinking revokes in Auth and detaches, with link details")

  await people.sendInvite(hr, { personId: "P-0003" })
  await Promise.all([people.deliverPending(), people.deliverPending()])
  assert.equal(sent.length, 1)
  assert.equal((await people.listInvites(hr))[0].personId, "P-0003")
  checked.push("an invitation is delivered once from the durable outbox")

  // The sent email keeps no usable link, and the outbox's attempts round-trip.
  const [delivered] = await db.select().from(mail)
  assert.equal(delivered.attempts, 1)
  assert.equal(delivered.retryAt, null)
  assert.match(delivered.text, /invite\?token=\[redacted\]/)
  assert.deepEqual((await people.listInvites(hr))[0].mail, {
    status: "sent",
    error: null,
    attemptedAt: delivered.attemptedAt?.toISOString(),
  })
  checked.push("a sent invite email is redacted, with its attempts saved")

  // The migration redacts the links of invite emails that won't be sent again, and only those.
  const link = (n: number) => `https://admin.example.org/people/invite?token=${String(n).repeat(43)}`
  await db.insert(mail).values(
    ["sent", "failed", "cancelled", "pending"].map((status, n) => ({
      id: `invite:legacy-${status}`,
      personId: "P-0003",
      to: "luca@example.org",
      subject: "Invite",
      text: `Apri ${link(n)}\n\n${link(n)}&x=1`,
      status: status as "sent",
    }))
  )
  const migration = readFileSync("./drizzle/0058_people_invite_mail_status.sql", "utf8").split(
    "--> statement-breakpoint"
  )
  await client.unsafe(migration.find((statement) => statement.includes("UPDATE")) as string)
  const legacy = await db.select().from(mail)
  const text = (status: string) => legacy.find((m) => m.id === `invite:legacy-${status}`)?.text
  for (const status of ["sent", "failed", "cancelled"])
    assert.equal(
      text(status),
      "Apri https://admin.example.org/people/invite?token=[redacted]\n\nhttps://admin.example.org/people/invite?token=[redacted]&x=1"
    )
  assert.equal(text("pending"), `Apri ${link(3)}\n\n${link(3)}&x=1`)
  await db.update(mail).set({ status: "cancelled" }).where(eq(mail.id, "invite:legacy-pending"))
  checked.push("the migration redacts the links of finished invite emails")

  // A service that hasn't read Auth yet makes the automatic record and absorbs it in the linking transaction.
  directory.push({ sub: "luca", name: "Luca Neri", email: "luca@example.org" })
  const { id: hrLuca } = await people.createPerson(hr, input("Luca"))
  auth.give("luca", "it-member", "Luca Neri")
  await service().linkAccount(hr, { personId: hrLuca, accountId: "luca", reason: "Same person" })
  const luca = await service().getPerson(hr, { id: hrLuca })
  assert.deepEqual(
    luca.assignments.filter((a) => !a.endedOn).map((a) => [a.team, a.teamRole]),
    [["it", "member"]]
  )
  assert.ok(luca.activity.some((a) => a.text === "Created from a role held in PoliNetwork Auth"))
  const absorbedId = luca.activity.find((a) => a.text.startsWith("Absorbed "))?.text.split(/[ ,]/)[1] as string
  const { id: next } = await people.createPerson(hr, input("Giulia"))
  assert.ok(next > absorbedId, `${next} reuses or precedes the absorbed ${absorbedId}`)
  checked.push("a record made and absorbed in one transaction keeps its history, and its ID isn't given again")

  // The profile round-trips, with the course read from the course list the migrations loaded.
  const { id: chiara } = await people.createPerson(hr, {
    ...input("Chiara"),
    courseCode: 531,
    campus: "cremona",
    otherAssociations: ["Svoltastudenti", "POuL"],
    representativeRoles: ["ccs", "other"],
    representativeOther: "Comitato Sportivo",
  })
  const profiled = personRecordSchema.parse(await people.getPerson(hr, { id: chiara }))
  assert.deepEqual(
    {
      course: profiled.course && { code: profiled.course.code, school: profiled.course.school },
      campus: profiled.campus,
      otherAssociations: profiled.otherAssociations,
      representativeRoles: profiled.representativeRoles,
      representativeOther: profiled.representativeOther,
    },
    {
      course: { code: 531, school: "3i" },
      campus: "cremona",
      otherAssociations: ["Svoltastudenti", "POuL"],
      representativeRoles: ["ccs", "other"],
      representativeOther: "Comitato Sportivo",
    }
  )
  await assert.rejects(db.update(persons).set({ representativeOther: null }).where(eq(persons.id, chiara)))
  await assert.rejects(db.update(persons).set({ courseCode: null }).where(eq(persons.id, chiara)))
  await assert.rejects(db.update(persons).set({ courseCode: 99999 }).where(eq(persons.id, chiara)))
  await assert.rejects(
    db
      .update(persons)
      .set({ campus: "como" as never })
      .where(eq(persons.id, chiara))
  )
  checked.push("the profile round-trips, and the database refuses what the rules refuse")

  // A bulk call: a dry run saves nothing, and a row that fails a check leaves the others, and the IDs, as they were.
  const countPersons = async () => (await db.select({ id: persons.id }).from(persons)).length
  const bulkBefore = await countPersons()
  const batch = [input("Marta"), { ...input("Pietro"), courseCode: 99999 }, input("Irene")]
  const preview = await people.createPeople(hr, { people: batch, allowDuplicates: [], dryRun: true })
  assert.deepEqual(
    preview.map((row) => row.status),
    ["done", "failed", "done"]
  )
  assert.equal(await countPersons(), bulkBefore)
  const bulk = await people.createPeople(hr, { people: batch, allowDuplicates: [], dryRun: false })
  const [first, , third] = bulk.map((row) => Number(row.personId?.slice(2)))
  assert.equal(third, first + 1)
  const invited = await people.sendInvites(hr, { personIds: [`P-${String(first).padStart(4, "0")}`], dryRun: false })
  assert.deepEqual([invited.rows[0].status, invited.queuedEmails], ["done", 1])
  assert.equal(await countPersons(), bulkBefore + 2)
  checked.push("a bulk call saves its rows in one transaction, and a dry run saves nothing")

  // A bulk role change on a linked record goes to Auth, and its answer is saved with the others'.
  const joined = await service()
    .addTeamMembers(hr, {
      teamId: "hr",
      since: "2026-10-01",
      members: [{ personId: hrLuca, role: "member", fields: {} }],
      dryRun: false,
    })
    .then((r) => r.rows)
  assert.deepEqual(
    joined.map((row) => [row.status, row.message]),
    [["done", "Given in PoliNetwork Auth."]]
  )
  assert.deepEqual(auth.held("luca"), ["hr-member", "it-member"])
  checked.push("a bulk call sends linked records' roles to Auth and saves its answers")

  // Deleting a test record removes every row of its own, and the reference an admin had to it as Capo Admin.
  const { id: test } = await people.createPerson(hr, input("Prova"))
  await people.assignAdmin(hr, { personId: test, since: "2026-10-01", capoId: null })
  await people.appointCapo(hr, { personId: test, since: "2026-10-01", scope: "Prova" })
  const { id: under } = await people.createPerson(hr, input("Sotto"))
  await people.assignAdmin(hr, { personId: under, since: "2026-10-01", capoId: test })
  await people.setNote(hr, { id: test, note: "Made by mistake" })
  await people.sendInvite(hr, { personId: test })
  await people.deletePerson(hr, { personId: test, dryRun: false })
  for (const [table, column] of [
    [persons, persons.id],
    [assignments, assignments.personId],
    [invites, invites.personId],
    [mail, mail.personId],
    [activity, activity.personId],
  ] as const)
    assert.equal((await db.select().from(table).where(eq(column, test))).length, 0)
  const [underAdmin] = await db.select().from(assignments).where(eq(assignments.personId, under))
  assert.equal(underAdmin.capoOfReferenceId, null)
  checked.push("a deleted record goes with every row of its own")

  // Merging an automatic record into HR's: the admin role Auth holds stays, the link moves, and so does the history.
  const { id: elena } = await people.createPerson(hr, input("Elena"))
  await people.assignAdmin(hr, { personId: elena, since: "2026-10-01", capoId: null })
  await people.sendInvite(hr, { personId: elena })
  auth.give("elena", "admin", "Elena Neri")
  const automatic = (await service().listPeople(hr)).find(
    (p) => p.account.status === "linked" && p.account.sub === "elena"
  )?.id as string
  await service().mergePersons(hr, { keepId: elena, removeId: automatic, dryRun: false })
  assert.equal((await db.select().from(persons).where(eq(persons.id, automatic))).length, 0)
  assert.equal((await db.select().from(activity).where(eq(activity.personId, automatic))).length, 0)
  const [kept] = await db.select().from(persons).where(eq(persons.id, elena))
  assert.equal(kept.accountSub, "elena")
  const keptAdmins = await db.select().from(assignments).where(eq(assignments.personId, elena))
  assert.deepEqual(
    // Bun's driver returns `date` columns as a `Date` at UTC midnight.
    keptAdmins.map((a) => [a.kind, new Date(a.since).toISOString().slice(0, 10), a.status, a.assignedBy]),
    [["admin", "2026-10-01", "applied", "auth"]]
  )
  assert.deepEqual(
    (await db.select().from(invites).where(eq(invites.personId, elena))).map((i) => i.revokeReason),
    ["linked"]
  )
  const mergedHistory = (await service().getPerson(hr, { id: elena })).activity.map((a) => a.text)
  assert.ok(mergedHistory[0].startsWith(`Merged ${automatic} (Elena Neri) into this record`))
  assert.ok(mergedHistory.includes("Created from a role held in PoliNetwork Auth"))
  checked.push("a merge folds a duplicate assignment, moves the link and the history")

  // My area's checklist: kept per account, with or without a record, and folded into the other on an account merge.
  await people.updateMyChecklist(viewer("socio-only"), { notSocio: true, done: true })
  await people.updateMyChecklist(viewer("mario"), { passkeyDismissed: true })
  assert.deepEqual((await service().getMyArea(viewer("socio-only"))).checklist, {
    notSocio: true,
    passkeyDismissed: false,
    doneSince: (await db.select().from(checklists).where(eq(checklists.id, "socio-only")))[0].doneSince?.toISOString(),
  })
  await store.transaction(async (u) =>
    applyAccountMerge(u, { from: "socio-only", into: "mario" }, { date: "2026-12-02", now: new Date() })
  )
  assert.deepEqual(
    (await db.select().from(checklists)).map((c) => [c.id, c.notSocio, c.passkeyDismissed, c.doneSince]),
    [["mario", true, true, null]]
  )
  // A choice that waited for the lock while the merge committed lands on the account it became.
  await db.insert(mergedSubjects).values({ sub: "socio-only", intoSub: "mario", mergedAt: new Date() })
  await people.updateMyChecklist(viewer("socio-only"), { notSocio: false })
  assert.deepEqual(
    (await db.select().from(checklists)).map((c) => [c.id, c.notSocio]),
    [["mario", false]]
  )
  checked.push("the checklist round-trips per account, and follows an account merge")

  // The dashboard's numbers, against the list they replace: with someone in two teams, someone only in a team that no
  // longer exists, a Capo in none, and a role that ended.
  const role = (personId: string, team: string | null, since: string, endedOn: string | null = null) => ({
    id: randomUUID(),
    personId,
    kind: team ? ("team" as const) : ("capo" as const),
    team,
    teamRole: team ? ("member" as const) : null,
    since,
    endedOn,
    assignedBy: "hr",
    change: endedOn ? ("end" as const) : ("start" as const),
    status: "needs_approval" as const,
  })
  const added = []
  for (const name of ["Uno", "Due", "Tre", "Quattro"]) added.push((await people.createPerson(hr, input(name))).id)
  const [both, retired, capo, left] = added
  await db
    .insert(assignments)
    .values([
      role(both, "design", "2024-01-31"),
      role(both, "events", "2024-02-01"),
      role(retired, "marketing", "2024-01-01"),
      role(capo, null, "2024-03-31"),
      role(left, "design", "2024-01-01", "2024-02-29"),
    ])
  const listed = (await service().listPeople(hr)).map((person) => person.assignments.filter((a) => !a.endedOn))
  const counts = await service().countPeople(hr)
  assert.deepEqual(counts, {
    volunteers: listed.filter((current) => current.length).length,
    inTeams: listed.filter((current) => current.some((a) => a.team)).length,
    teams: TEAM_IDS.map((team) => ({
      team,
      people: listed.filter((current) => current.some((a) => a.team === team)).length,
    })),
  })
  assert.ok(counts.inTeams > 0 && counts.volunteers > counts.inTeams)
  assert.equal((await service().countApprovals(hr)).count, (await service().listApprovals(hr)).length)
  // Measured on the last day of each month: a role counts from its first day, and no more on the day it ended.
  assert.deepEqual(await store.volunteersByMonth(new Date("2024-04-15T10:00:00Z"), 5), [
    { month: "2023-12", count: 0 },
    { month: "2024-01", count: 2 },
    { month: "2024-02", count: 1 },
    { month: "2024-03", count: 2 },
    { month: "2024-04", count: 2 },
  ])
  assert.equal((await service().volunteersByMonth(hr, 1))[0].count, counts.volunteers)
  // Without the lock a write may hold for long.
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(198074, 1)`)
    assert.deepEqual(await store.counts(), counts)
    await store.awaitingApproval()
  })
  checked.push("the dashboard's counts match the lists, without the register's lock")
  console.log(JSON.stringify({ checked }))
} finally {
  await client.close()
  await admin.unsafe(`DROP DATABASE ${databaseName} WITH (FORCE)`)
  await admin.close()
}
