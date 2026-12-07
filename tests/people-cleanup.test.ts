import { describe, expect, it } from "vitest"
import { mergeResultSchema } from "@/people/contract"
import { newAssignment } from "@/people/model"
import { DIRECTORY_TTL_MS } from "@/people/service"
import { harness, master, permissions, profile, viewer } from "./people-fixtures"

const since = "2026-10-05"
/** HR who may also delete records. */
const deleter = viewer("president", [...permissions, "people:delete"])
/** HR who may write but not link. */
const writer = viewer("president", ["admin:access", "people:read", "people:write"])

const tokenOf = (h: ReturnType<typeof harness>, personId: string) =>
  Object.values(h.state().mail)
    .find((m) => m.personId === personId && m.status === "pending")
    ?.text.match(/invite\?token=([A-Za-z0-9_-]{43})/)?.[1] ?? ""
const rowsOf = (h: ReturnType<typeof harness>, personId: string) => ({
  assignments: Object.values(h.state().assignments).filter((a) => a.personId === personId),
  invites: Object.values(h.state().invites).filter((i) => i.personId === personId),
  mail: Object.values(h.state().mail).filter((m) => m.personId === personId),
  history: h.history().filter((a) => a.personId === personId),
})

describe("Deleting a record", () => {
  /** P-0004, never linked: a pending admin role, an ended team, an HR note and an open invite. */
  async function testRecord(h: ReturnType<typeof harness>) {
    await h.seed()
    const { id } = await h.service.createPerson(master, profile("Persona", "DiTest"))
    await h.service.assignAdmin(master, { personId: id, since: "2026-10-01", capoId: null })
    await h.service.addTeamMember(master, {
      teamId: "hr",
      personId: id,
      role: "member",
      since: "2026-10-01",
      fields: {},
    })
    await h.service.endTeamMembership(master, { teamId: "hr", personId: id, reason: "Test" })
    await h.service.setNote(master, { id, note: "Made to try the invite" })
    await h.service.sendInvite(master, { personId: id })
    return id
  }

  it("deletes a record that never became real, withdrawing its invite first", async () => {
    const h = harness()
    const id = await testRecord(h)
    const token = tokenOf(h, id)
    expect((await h.service.getPerson(deleter, { id })).deletion).toEqual({
      allowed: true,
      reason: null,
      message: null,
    })
    const activity = rowsOf(h, id).history.length

    const summary = {
      person: { id, name: "Persona DiTest" },
      assignments: 2,
      note: true,
      activity,
      invitesRevoked: 1,
    }
    const dry = await h.service.deletePerson(deleter, { personId: id, dryRun: true })
    expect(dry.deleted).toEqual(summary)
    expect(h.state().persons[id]).toBeDefined()

    const { deleted, snapshot } = await h.service.deletePerson(deleter, { personId: id, dryRun: false })
    expect(deleted).toEqual(summary)
    expect(h.state().persons[id]).toBeUndefined()
    expect(rowsOf(h, id)).toEqual({ assignments: [], invites: [], mail: [], history: [] })
    await expect(h.service.getPerson(deleter, { id })).rejects.toMatchObject({
      code: "NOT_FOUND",
      cause: { reason: "person_not_found" },
    })
    // Its email never goes out, and its link no longer works.
    await h.service.deliverPending()
    expect(h.sendMail).not.toHaveBeenCalled()
    await expect(h.service.previewInvite(viewer("someone", []), { token })).rejects.toMatchObject({
      cause: { reason: "invite_invalid" },
    })
    // The audit log's copy: the structure, without the note, the phone or the history.
    expect(snapshot).toMatchObject({
      id,
      name: "Persona DiTest",
      contactEmail: "persona@example.org",
      assignments: [
        { kind: "admin", since: "2026-10-01", endedOn: null, status: "pending", assignedBy: "president" },
        { kind: "team", team: "hr", teamRole: "member", endedOn: "2026-10-18", status: "pending" },
      ],
      invites: [{ email: "persona@example.org", sentBy: "president", state: "open" }],
      counts: { note: 1, phone: 1, profileFields: 0, activity },
    })
    expect(JSON.stringify(snapshot)).not.toContain("Made to try the invite")
    expect(JSON.stringify(snapshot)).not.toContain("+3902000000")
    // Its ID is never given again.
    expect((await h.service.createPerson(master, profile("Nuova", "Persona"))).id).toBe("P-0005")
  })

  it("needs people:delete", async () => {
    const h = harness()
    const id = await testRecord(h)
    await expect(h.service.deletePerson(master, { personId: id, dryRun: false })).rejects.toMatchObject({
      code: "FORBIDDEN",
      cause: { reason: "missing_permission" },
    })
    expect(h.state().persons[id]).toBeDefined()
  })

  it("refuses a record that is or was linked, or was created for a role held in Auth", async () => {
    const h = harness()
    await h.seed()
    const refused = { code: "CONFLICT", cause: { reason: "record_was_linked" } }
    await expect(h.service.deletePerson(deleter, { personId: "P-0003", dryRun: true })).rejects.toMatchObject(refused)

    // Linked by hand without any role, then unlinked: only its history remembers.
    await h.service.unlinkAccount(master, { personId: "P-0003", reason: "Wrong account" })
    expect(h.state().persons["P-0003"]?.accountSub).toBeNull()
    await expect(h.service.deletePerson(deleter, { personId: "P-0003", dryRun: false })).rejects.toMatchObject(refused)
    const deletion = (await h.service.getPerson(deleter, { id: "P-0003" })).deletion
    expect(deletion).toMatchObject({ allowed: false, reason: "record_was_linked" })
    expect(deletion.message).toContain("End their roles instead, or merge the record into the right one.")

    h.auth.give("anna-google", "admin", "Anna Bianchi")
    h.advance(DIRECTORY_TTL_MS + 1)
    await h.service.listPeople(master)
    expect(h.state().persons["P-0004"]).toMatchObject({ createdBy: "auth", accountSub: "anna-google" })
    await expect(h.service.deletePerson(deleter, { personId: "P-0004", dryRun: false })).rejects.toMatchObject(refused)
  })

  it("refuses a record once one of its roles was sent to Auth", async () => {
    const h = harness()
    await h.seed()
    const { id } = await h.service.createPerson(master, profile("Paolo", "Neri"))
    // As an account merge in Auth can leave it: unlinked, with a role Auth held once and has since ended.
    await h.store.transaction(async (u) => {
      newAssignment(u.state, {
        personId: id,
        kind: "admin",
        since: "2026-09-01",
        endedOn: "2026-10-01",
        change: "end",
        assignedBy: "president",
        status: "applied",
      })
    })
    await expect(h.service.deletePerson(deleter, { personId: id, dryRun: false })).rejects.toMatchObject({
      code: "CONFLICT",
      cause: { reason: "role_was_sent" },
    })
  })

  it("leaves the admins who had it as Capo Admin of reference without one", async () => {
    const h = harness()
    await h.seed(false)
    await h.service.assignAdmin(master, { personId: "P-0001", since: "2026-10-01", capoId: null })
    await h.service.appointCapo(master, { personId: "P-0001", since: "2026-10-01", scope: "Ingegneria" })
    await h.service.assignAdmin(master, { personId: "P-0002", since: "2026-10-01", capoId: "P-0001" })
    const { snapshot } = await h.service.deletePerson(deleter, { personId: "P-0001", dryRun: false })
    // The Capo scope is free text: only whether there was one.
    expect(snapshot.assignments.map((a) => [a.kind, a.capoScope])).toEqual([
      ["admin", false],
      ["capo", true],
    ])
    expect(JSON.stringify(snapshot)).not.toContain("Ingegneria")
    const admin = Object.values(h.state().assignments).find((a) => a.personId === "P-0002")
    expect(admin?.capoOfReferenceId).toBeNull()
    expect(h.history().at(-1)).toMatchObject({
      personId: "P-0002",
      text: "Their Capo Admin of reference, P-0001, was deleted",
    })
  })

  it("waits for an email the outbox is sending", async () => {
    const h = harness()
    const id = await testRecord(h)
    await h.store.transaction(async (u) => {
      for (const mail of Object.values(u.state.mail)) mail.status = "sending"
    })
    await expect(h.service.deletePerson(deleter, { personId: id, dryRun: false })).rejects.toMatchObject({
      code: "CONFLICT",
      cause: { reason: "mail_sending" },
    })
    expect((await h.service.getPerson(deleter, { id })).deletion).toMatchObject({
      allowed: false,
      reason: "mail_sending",
    })
  })
})

describe("Merging two records", () => {
  it("folds overlapping assignments, keeping the earlier start, and moves notes, fields, invites and history", async () => {
    const h = harness()
    await h.seed(false)
    // P-0002 is kept; P-0004, the duplicate, is removed.
    const { id: removeId } = await h.service.createPerson(master, {
      ...profile("Anna", "Bianchi"),
      contactEmail: "anna.b@example.org",
      courseCode: 531,
      campus: "leonardo",
      otherAssociations: ["Poliradio"],
      representativeRoles: ["ccs"],
    })
    await h.store.transaction(async (u) => {
      Object.assign(u.state.persons["P-0002"], { phone: null })
    })
    await h.service.assignAdmin(master, { personId: "P-0002", since: "2026-10-01", capoId: null })
    await h.service.assignAdmin(master, { personId: removeId, since: "2026-09-01", capoId: null })
    await h.service.addTeamMember(master, {
      teamId: "it",
      personId: removeId,
      role: "member",
      since: "2026-09-15",
      fields: {},
    })
    await h.service.addTeamMember(master, { teamId: "hr", personId: removeId, role: "member", since, fields: {} })
    await h.service.endTeamMembership(master, { teamId: "hr", personId: removeId, reason: "Left" })
    await h.service.setNote(master, { id: "P-0002", note: "Kept note" })
    await h.service.setNote(master, { id: removeId, note: "Duplicate's note" })
    await h.service.sendInvite(master, { personId: removeId })
    const token = tokenOf(h, removeId)
    // P-0003 has the duplicate as Capo Admin of reference.
    await h.service.appointCapo(master, { personId: removeId, since: "2026-09-01", scope: "Informatica" })
    await h.service.assignAdmin(master, { personId: "P-0003", since: "2026-10-01", capoId: removeId })
    const before = h.state()

    const input = { keepId: "P-0002", removeId, dryRun: true }
    const preview = await h.service.mergePersons(master, input)
    expect(h.state()).toEqual(before)
    const result = await h.service.mergePersons(master, { ...input, dryRun: false })
    expect(result).toEqual(preview)
    expect(result).toMatchObject({
      keep: { id: "P-0002", name: "Anna Bianchi" },
      remove: { id: removeId, name: "Anna Bianchi" },
      filled: ["phone", "courseCode", "campus", "otherAssociations", "representativeRoles"],
      noteAppended: true,
      link: "none",
      invitesClosed: 1,
    })
    expect(result.assignments.map((a) => [a.kind, a.team, a.since, a.endedOn, a.from, a.outcome])).toEqual([
      ["admin", null, "2026-09-01", null, "P-0002", "kept"],
      ["capo", null, "2026-09-01", null, removeId, "moved"],
      ["team", "it", "2026-09-15", null, removeId, "moved"],
      ["team", "hr", since, "2026-10-18", removeId, "moved"],
      ["admin", null, "2026-09-01", null, removeId, "dropped"],
    ])

    const s = h.state()
    expect(s.persons[removeId]).toBeUndefined()
    expect(s.persons["P-0002"]).toMatchObject({
      contactEmail: "anna@example.org",
      phone: "+3902000000",
      courseCode: 531,
      campus: "leonardo",
      otherAssociations: ["Poliradio"],
      representativeRoles: ["ccs"],
      notes: `Kept note\n\n--- From ${removeId} (Anna Bianchi) ---\nDuplicate's note`,
      updatedBy: "president",
    })
    expect(Object.values(s.assignments).filter((a) => a.personId === removeId)).toEqual([])
    expect(Object.values(s.assignments).filter((a) => a.personId === "P-0002" && !a.endedOn)).toHaveLength(3)
    expect(Object.values(s.assignments).find((a) => a.personId === "P-0003")?.capoOfReferenceId).toBe("P-0002")
    expect(Object.values(s.invites).map((i) => [i.personId, i.revokeReason])).toEqual([["P-0002", "revoked"]])
    expect(Object.values(s.mail).map((m) => [m.personId, m.status])).toEqual([["P-0002", "cancelled"]])
    // Its old link says it was withdrawn.
    await expect(h.service.previewInvite(viewer("someone", []), { token })).rejects.toMatchObject({
      cause: { reason: "invite_revoked" },
    })

    // One history, with the merge in it.
    const record = await h.service.getPerson(master, { id: "P-0002" })
    const texts = record.activity.map((a) => a.text)
    expect(texts[0]).toBe(
      `Merged ${removeId} (Anna Bianchi) into this record: 3 assignments moved; 1 held by both kept once, from the earlier start date (admin); filled phone, course, campus, other associations, representative seats; HR note appended; 1 open invite closed`
    )
    expect(texts).toContain("Created the record")
    expect(texts).toContain("Updated the HR note")
    expect(texts.filter((t) => t === "Made admin")).toHaveLength(2)
    expect(h.history().filter((a) => a.personId === removeId)).toEqual([])
  })

  it("moves the link of an automatic record, sending the kept record's pending roles to Auth", async () => {
    const h = harness()
    await h.seed()
    const { id: keepId } = await h.service.createPerson(master, profile("Giulia", "Neri"))
    await h.service.assignAdmin(master, { personId: keepId, since: "2026-09-01", capoId: null })
    await h.service.addTeamMember(master, { teamId: "it", personId: keepId, role: "member", since, fields: {} })
    await h.service.sendInvite(master, { personId: keepId })
    // Given the admin role by hand in Auth, she got an automatic record too.
    h.auth.give("giulia-google", "admin", "Giulia Neri", "2026-10-10")
    h.advance(DIRECTORY_TTL_MS + 1)
    await h.service.listPeople(master)
    const removeId = "P-0005"
    expect(h.state().persons[removeId]).toMatchObject({ createdBy: "auth", accountSub: "giulia-google" })

    await expect(h.service.mergePersons(writer, { keepId, removeId, dryRun: true })).rejects.toMatchObject({
      code: "FORBIDDEN",
      cause: { reason: "missing_permission" },
    })
    const result = await h.service.mergePersons(master, { keepId, removeId, dryRun: false })
    expect(result).toMatchObject({ link: "moved", invitesClosed: 1, filled: [] })
    expect(result.assignments.map((a) => [a.kind, a.since, a.from, a.outcome, a.status])).toEqual([
      // The one Auth holds stays, from the earlier start date.
      ["admin", "2026-09-01", removeId, "moved", "applied"],
      ["team", since, keepId, "kept", "sent"],
      ["admin", "2026-09-01", keepId, "dropped", "pending"],
    ])

    const s = h.state()
    expect(s.persons[removeId]).toBeUndefined()
    expect(s.persons[keepId]).toMatchObject({ accountSub: "giulia-google", linkMethod: "auth", linkedBy: "auth" })
    expect(Object.values(s.invites).map((i) => i.revokeReason)).toEqual(["linked"])
    expect(h.auth.held("giulia-google")).toEqual(["admin", "it-member"])
    expect(
      Object.values(s.assignments)
        .filter((a) => a.personId === keepId && !a.endedOn)
        .map((a) => [a.kind, a.status])
        .sort()
    ).toEqual([
      ["admin", "applied"],
      ["team", "applied"],
    ])
    const texts = (await h.service.getPerson(master, { id: keepId })).activity.map((a) => a.text)
    expect(texts).toContain("Created from a role held in PoliNetwork Auth")
    expect(texts.some((t) => t.includes("account giulia-google moved here"))).toBe(true)
  })

  it("sends the roles that moved onto an already linked record to Auth, acting as whoever merged", async () => {
    const h = harness()
    await h.seed()
    const { id: removeId } = await h.service.createPerson(master, profile("Luca", "Verdi"))
    await h.service.addTeamMember(master, { teamId: "it", personId: removeId, role: "member", since, fields: {} })
    const result = await h.service.mergePersons(master, { keepId: "P-0003", removeId, dryRun: false })
    expect(result.link).toBe("kept")
    expect(result.assignments.map((a) => [a.kind, a.outcome, a.status])).toEqual([["team", "moved", "sent"]])
    expect(h.auth.held("member")).toEqual(["it-member"])
    expect(h.auth.state.calls.at(-1)).toMatchObject({ actor: "president", sub: "member" })
  })

  it("waits for a role change still on its way to Auth", async () => {
    const h = harness()
    await h.seed()
    const { id: removeId } = await h.service.createPerson(master, profile("Luca", "Verdi"))
    h.auth.state.mode = "down"
    await h.service.assignAdmin(master, { personId: "P-0003", since, capoId: null }).catch(() => {})
    expect(Object.values(h.state().commands).map((c) => c.status)).toEqual(["queued"])
    await expect(h.service.mergePersons(master, { keepId: "P-0003", removeId, dryRun: false })).rejects.toMatchObject({
      code: "CONFLICT",
      cause: { reason: "auth_pending" },
    })
  })

  it("keeps the removed record's attention flag, unless it named the kept record", async () => {
    const h = harness()
    await h.seed(false)
    const flag = (id: string) =>
      `Its account was merged into the account of ${id} (Someone) in PoliNetwork Auth: merge the two records.`
    await h.store.transaction(async (u) => {
      u.state.persons["P-0002"].needsAttention = flag("P-0001")
      u.state.persons["P-0003"].needsAttention = flag("P-0001")
    })
    await h.service.mergePersons(master, { keepId: "P-0001", removeId: "P-0002", dryRun: false })
    expect(h.state().persons["P-0001"].needsAttention).toBeNull()
    const { id: other } = await h.service.createPerson(master, profile("Paolo", "Neri"))
    await h.service.mergePersons(master, { keepId: other, removeId: "P-0003", dryRun: false })
    expect(h.state().persons[other].needsAttention).toBe(flag("P-0001"))
  })

  it("keeps every other association, the kept record's first, even past what an update accepts", async () => {
    const h = harness()
    await h.seed(false)
    const names = (prefix: string) => Array.from({ length: 6 }, (_, i) => `${prefix} ${i}`)
    await h.service.updatePerson(master, { id: "P-0002", ...profile("Anna", "Bianchi"), otherAssociations: names("A") })
    await h.service.updatePerson(master, { id: "P-0003", ...profile("Luca", "Verdi"), otherAssociations: names("B") })
    await h.service.mergePersons(master, { keepId: "P-0002", removeId: "P-0003", dryRun: false })
    expect(h.state().persons["P-0002"].otherAssociations).toEqual([...names("A"), ...names("B")])
  })

  it("keeps the team fields of both assignments of a team, the staying one's value where both set a key", async () => {
    const h = harness()
    await h.seed(false)
    const join = (personId: string, fields: Record<string, string | string[]>) =>
      h.service.addTeamMember(master, { teamId: "it", personId, role: "member", since, fields })
    await join("P-0002", { areas: ["Backend"], github: "anna" })
    await join("P-0003", { github: "alice", areas: ["Bot"] })
    await h.store.transaction(async (u) => {
      for (const a of Object.values(u.state.assignments)) if (a.personId === "P-0003") a.fields = { github: "alice" }
    })
    await h.service.updateTeamFields(master, { teamId: "it", personId: "P-0002", fields: { areas: ["Backend"] } })
    await h.service.mergePersons(master, { keepId: "P-0002", removeId: "P-0003", dryRun: false })
    const it = Object.values(h.state().assignments).filter((a) => a.team === "it")
    expect(it.map((a) => [a.personId, a.fields])).toEqual([["P-0002", { areas: ["Backend"], github: "alice" }]])
  })

  it("moves an assignment of a retired team as history, leaving it out of the answer as every view does", async () => {
    const h = harness()
    await h.seed(false)
    await h.store.transaction(async (u) => {
      newAssignment(u.state, {
        personId: "P-0003",
        kind: "team",
        team: "intl" as never,
        teamRole: "member",
        since: "2026-01-01",
        assignedBy: "president",
        status: "pending",
      })
    })
    const result = await h.service.mergePersons(master, { keepId: "P-0002", removeId: "P-0003", dryRun: false })
    expect(result.assignments).toEqual([])
    expect(mergeResultSchema.safeParse(result).success).toBe(true)
    expect(Object.values(h.state().assignments).map((a) => [a.personId, a.team])).toEqual([["P-0002", "intl"]])
  })

  it("refuses two records linked to different accounts", async () => {
    const h = harness()
    await h.seed()
    await expect(
      h.service.mergePersons(master, { keepId: "P-0002", removeId: "P-0003", dryRun: true })
    ).rejects.toMatchObject({ code: "CONFLICT", cause: { reason: "records_both_linked" } })
    expect(Object.keys(h.state().persons)).toEqual(["P-0001", "P-0002", "P-0003"])
  })

  it("refuses a merge into the viewer's own record, whose roles would be self-grants", async () => {
    const h = harness()
    await h.seed()
    const { id } = await h.service.createPerson(master, profile("Mario", "Rossi"))
    await expect(
      h.service.mergePersons(master, { keepId: "P-0001", removeId: id, dryRun: false })
    ).rejects.toMatchObject({ code: "FORBIDDEN", cause: { reason: "self_link" } })
  })

  it("needs people:write", async () => {
    const h = harness()
    await h.seed(false)
    const reader = viewer("president", ["admin:access", "people:read", "people:link"])
    await expect(
      h.service.mergePersons(reader, { keepId: "P-0002", removeId: "P-0003", dryRun: true })
    ).rejects.toMatchObject({ code: "FORBIDDEN", cause: { reason: "missing_permission" } })
  })
})
