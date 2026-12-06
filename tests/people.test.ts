import { describe, expect, it, vi } from "vitest"
import { myAreaSchema, UNLINK_REASON, unlinkAccountInputSchema } from "@/people/contract"
import { applyAccountMerge } from "@/people/merge"
import { newAssignment } from "@/people/model"
import { DIRECTORY_MAX_AGE_MS, DIRECTORY_TTL_MS } from "@/people/service"
import { fakeAuth, harness, master, permissions, profile, viewer } from "./people-fixtures"

const since = "2026-10-01"
const assignmentsOf = (h: ReturnType<typeof harness>, personId: string) =>
  Object.values(h.state().assignments).filter((a) => a.personId === personId)

describe("People records and Auth", () => {
  it("keeps assignments of an unlinked record pending, without telling Auth", async () => {
    const h = harness()
    const { id } = await h.service.createPerson(master, profile("Sara", "Neri"))
    await h.service.assignAdmin(master, { personId: id, since, capoId: null })
    await h.service.addTeamMember(master, { teamId: "it", personId: id, role: "member", since, fields: {} })
    expect(assignmentsOf(h, id).map((a) => [a.kind, a.status, a.assignedBy])).toEqual([
      ["admin", "pending", "president"],
      ["team", "pending", "president"],
    ])
    expect(h.auth.state.calls).toEqual([])
    const record = await h.service.getPerson(master, { id })
    expect(record.account).toEqual({ status: "none" })
    expect(record.activity.map((a) => a.text)).toEqual(["Joined it as member", "Made admin", "Created the record"])
  })
  it("sends a linked record's change to Auth and shows it applied once Auth confirms it", async () => {
    const h = harness()
    await h.seed()
    await h.service.assignAdmin(master, { personId: "P-0003", since, capoId: null })
    expect(h.auth.state.calls).toEqual([
      {
        id: expect.any(String),
        actor: "president",
        sub: "member",
        reason: "Made admin from People",
        changes: [{ kind: "admin", active: true }],
      },
    ])
    expect(h.auth.held("member")).toEqual(["admin"])
    expect(assignmentsOf(h, "P-0003")).toMatchObject([
      { kind: "admin", status: "applied", change: "start", commandId: null },
    ])
    await h.service.endAdmin(master, { personId: "P-0003", reason: "Graduated" })
    expect(h.auth.held("member")).toEqual([])
    expect(assignmentsOf(h, "P-0003")).toMatchObject([{ endedOn: "2026-10-18", change: "end", status: "applied" }])
  })
  it("shows Auth's refusal on the record and fails the dashboard call with it", async () => {
    const h = harness()
    await h.seed()
    h.auth.state.refusal = { status: 403, message: "This role grants permissions you do not hold (people:read)." }
    await expect(
      h.service.addTeamMember(master, { teamId: "hr", personId: "P-0003", role: "member", since, fields: {} })
    ).rejects.toMatchObject({ code: "FORBIDDEN", message: expect.stringContaining("you do not hold (people:read)") })
    expect(assignmentsOf(h, "P-0003")).toMatchObject([
      {
        team: "hr",
        status: "refused",
        refusal: "This role grants permissions you do not hold (people:read).",
        endedOn: "2026-10-18",
      },
    ])
    expect((await h.service.getMyStatus(viewer("member", []))).assignments).toMatchObject([
      { team: "hr", status: "refused", refusal: "This role grants permissions you do not hold (people:read)." },
    ])
    expect(Object.values(h.state().commands)).toMatchObject([{ status: "refused" }])
    expect((await h.service.getPerson(master, { id: "P-0003" })).activity[0].text).toMatch(/PoliNetwork Auth refused/)
  })
  it("keeps the role current when Auth refuses to end it", async () => {
    const h = harness()
    await h.seed()
    await h.service.assignAdmin(master, { personId: "P-0003", since, capoId: null })
    h.auth.state.refusal = { status: 409, message: "The admin role is inherited. Change its granting role in Auth." }
    await expect(h.service.endAdmin(master, { personId: "P-0003", reason: "Done" })).rejects.toMatchObject({
      code: "CONFLICT",
    })
    expect(assignmentsOf(h, "P-0003")).toMatchObject([
      { endedOn: null, change: "end", status: "refused", refusal: expect.stringContaining("inherited") },
    ])
  })
  it("creates a linked record for someone given a bound role by hand in Auth, and follows Auth afterwards", async () => {
    const h = harness()
    h.auth.give("giulia", "it-member", "Giulia Gialli Neri", "2026-09-01")
    const [p] = await h.service.listPeople(master)
    expect(p).toMatchObject({
      firstName: "Giulia",
      lastName: "Gialli Neri",
      contactEmail: "giulia@polinetwork.org",
      account: { status: "linked", sub: "giulia" },
      assignments: [{ kind: "team", team: "it", teamRole: "member", since: "2026-09-01", assignedBy: "auth" }],
    })
    h.auth.take("giulia", "it-member")
    h.auth.give("giulia", "it-lead")
    h.advance(DIRECTORY_TTL_MS + 1)
    const [after] = await h.service.listPeople(master)
    expect(after.assignments.map((a) => [a.teamRole, a.endedOn, a.endReason])).toEqual([
      ["member", "2026-10-18", "Changed in PoliNetwork Auth"],
      ["lead", null, null],
    ])
    expect(after.assignments[1].since).toBe("2026-10-18")
    h.auth.take("giulia", "it-lead")
    h.advance(DIRECTORY_TTL_MS + 1)
    const [gone] = await h.service.listPeople(master)
    expect(gone.assignments.every((a) => a.endedOn)).toBe(true)
    expect(Object.keys(h.state().persons)).toEqual(["P-0001"])
  })
  it("relates admins to their Capo Admin's record", async () => {
    const h = harness()
    await h.seed()
    await h.service.assignAdmin(master, { personId: "P-0002", since, capoId: null })
    await h.service.appointCapo(master, { personId: "P-0002", since, scope: "Ingegneria Informatica" })
    expect(h.auth.held("vice")).toEqual(["admin", "capo-admin"])
    await expect(h.service.assignAdmin(master, { personId: "P-0003", since, capoId: "P-0001" })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    })
    await h.service.assignAdmin(master, { personId: "P-0003", since, capoId: "P-0002" })
    const capos = await h.service.listCapos(master)
    expect(capos).toMatchObject([
      { person: { id: "P-0002" }, capo: { capoScope: "Ingegneria Informatica" }, admins: [{ id: "P-0003" }] },
    ])
    const admins = await h.service.listAdmins(master)
    expect(admins.find((a) => a.person.id === "P-0003")?.admin.capoOfReference).toEqual({
      id: "P-0002",
      name: "Anna Bianchi",
    })
    const area = await h.service.getCapoArea(viewer("vice", ["people:self"]))
    expect(area).toMatchObject({
      scope: "Ingegneria Informatica",
      admins: [{ id: "P-0003", contactEmail: null, phone: null }],
    })
    await expect(h.service.endAdmin(master, { personId: "P-0002", reason: "x" })).rejects.toMatchObject({
      code: "CONFLICT",
    })
    await h.service.endCapo(master, { personId: "P-0002", reason: "Stepped down" })
    expect(Object.values(h.state().assignments).find((a) => a.personId === "P-0003")?.capoOfReferenceId).toBeNull()
    expect(h.auth.held("vice")).toEqual(["admin"])
  })
  it("retries a command whose answer was lost with the same ID, and Auth applies it once", async () => {
    const h = harness()
    await h.seed()
    h.auth.state.mode = "lost"
    await h.service.assignAdmin(master, { personId: "P-0003", since, capoId: null })
    expect(assignmentsOf(h, "P-0003")).toMatchObject([{ status: "sent" }])
    const [command] = Object.values(h.state().commands)
    expect(command).toMatchObject({ status: "queued", attempts: 1 })
    await expect(h.service.endAdmin(master, { personId: "P-0003", reason: "x" })).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("waiting for PoliNetwork Auth"),
    })
    await h.service.deliverPending()
    expect(h.auth.state.calls.map((c) => c.id)).toEqual([command.id, command.id])
    expect(h.auth.applied.size).toBe(1)
    expect(assignmentsOf(h, "P-0003")).toMatchObject([{ status: "applied" }])
    await h.service.deliverPending()
    expect(h.auth.state.calls).toHaveLength(2)
  })
  it("keeps working on Auth's last answer during a short outage, and stops after an hour", async () => {
    const h = harness()
    await h.seed()
    h.auth.give("member", "it-member")
    expect((await h.service.listTeams(master)).find((t) => t.id === "it")?.members).toHaveLength(1)
    h.auth.state.mode = "down"
    h.advance(DIRECTORY_TTL_MS + 1)
    await h.service.assignAdmin(master, { personId: "P-0002", since, capoId: null })
    expect(assignmentsOf(h, "P-0002")).toMatchObject([{ status: "sent" }])
    h.auth.state.mode = "up"
    await h.service.deliverPending()
    expect(assignmentsOf(h, "P-0002")).toMatchObject([{ status: "applied" }])
    h.auth.state.mode = "down"
    h.advance(DIRECTORY_MAX_AGE_MS + 1)
    await expect(h.service.listPeople(master)).rejects.toMatchObject({ code: "PRECONDITION_FAILED" })
  })
  it("refuses concepts Auth doesn't bind, or binds ambiguously", async () => {
    const h = harness()
    await h.seed()
    await expect(
      h.service.addTeamMember(master, { teamId: "design", personId: "P-0003", role: "member", since, fields: {} })
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining("No role is bound") })
    const teams = await h.service.listTeams(master)
    expect(teams.find((t) => t.id === "design")?.assignable).toEqual({ member: false, lead: false })
    expect(teams.find((t) => t.id === "hr")?.assignable).toEqual({ member: true, lead: false })
  })
})

describe("Review regressions", () => {
  it("ends a Capo Admin whose binding Auth removed, and takes their area away", async () => {
    const h = harness()
    await h.seed()
    await h.service.assignAdmin(master, { personId: "P-0002", since, capoId: null })
    await h.service.appointCapo(master, { personId: "P-0002", since, scope: "Design" })
    await h.service.assignAdmin(master, { personId: "P-0003", since, capoId: "P-0002" })
    const capoRole = h.auth.roles.findIndex((r) => r.binding === "capo")
    h.auth.roles.splice(capoRole, 1)
    h.advance(DIRECTORY_TTL_MS + 1)
    await expect(h.service.getCapoArea(viewer("vice", ["people:self"]))).rejects.toMatchObject({ code: "FORBIDDEN" })
    await h.service.listPeople(master)
    expect(Object.values(h.state().assignments).find((a) => a.kind === "capo")).toMatchObject({
      endReason: "No role is bound to it in PoliNetwork Auth",
    })
    expect(Object.values(h.state().assignments).find((a) => a.personId === "P-0003")?.capoOfReferenceId).toBeNull()
  })
  it("keeps the admins' Capo Admin when Auth refuses to end the appointment", async () => {
    const h = harness()
    await h.seed()
    await h.service.assignAdmin(master, { personId: "P-0002", since, capoId: null })
    await h.service.appointCapo(master, { personId: "P-0002", since, scope: "Design" })
    await h.service.assignAdmin(master, { personId: "P-0003", since, capoId: "P-0002" })
    h.auth.state.refusal = { status: 409, message: "The capo role is inherited. Change its granting role in Auth." }
    await expect(h.service.endCapo(master, { personId: "P-0002", reason: "x" })).rejects.toMatchObject({
      code: "CONFLICT",
    })
    expect((await h.service.listCapos(master))[0].admins).toEqual([{ id: "P-0003", name: "Luca Verdi" }])
    h.auth.state.refusal = null
    await h.service.endCapo(master, { personId: "P-0002", reason: "Stepped down" })
    expect(await h.service.listCapos(master)).toEqual([])
    expect(Object.values(h.state().assignments).find((a) => a.personId === "P-0003")?.capoOfReferenceId).toBeNull()
  })
  it("keeps Auth's last answer as the outage fallback after a confirmed change", async () => {
    const h = harness()
    await h.seed()
    await h.service.assignAdmin(master, { personId: "P-0003", since, capoId: null })
    h.auth.state.mode = "down"
    await expect(h.service.listPeople(master)).resolves.toHaveLength(3)
    h.advance(DIRECTORY_MAX_AGE_MS + 1)
    await expect(h.service.listPeople(master)).rejects.toMatchObject({ code: "PRECONDITION_FAILED" })
  })
  it("keeps a command queued when Auth refuses the backend itself, not the change", async () => {
    const h = harness()
    await h.seed()
    h.auth.state.refusal = { status: 403, message: "Forbidden" }
    await h.service.assignAdmin(master, { personId: "P-0003", since, capoId: null })
    expect(assignmentsOf(h, "P-0003")).toMatchObject([{ status: "sent", endedOn: null }])
    h.auth.state.refusal = null
    await h.service.deliverPending()
    expect(assignmentsOf(h, "P-0003")).toMatchObject([{ status: "applied" }])
  })
  it("sends Auth reasons it accepts, however long the link reason", async () => {
    const h = harness()
    await h.seed(false)
    await h.service.assignAdmin(master, { personId: "P-0003", since, capoId: null })
    await h.service.linkAccount(master, { personId: "P-0003", accountId: "member", reason: "x".repeat(500) })
    expect(h.auth.state.calls[0].reason.length).toBeLessThanOrEqual(500)
  })
  it("lets anyone allowed end a pending assignment even when Auth doesn't send role permissions", async () => {
    const h = harness()
    for (const role of h.auth.roles) {
      delete role.permissions
      delete role.bindings
    }
    const { id } = await h.service.createPerson(master, profile("Sara", "Neri"))
    const writer = viewer("vice", ["admin:access", "people:write", "people:read"])
    await expect(h.service.assignAdmin(writer, { personId: id, since, capoId: null })).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: expect.stringContaining("didn't say which permissions"),
    })
    await h.service.assignAdmin(viewer("president", permissions, ["master-admin"]), {
      personId: id,
      since,
      capoId: null,
    })
    await h.service.endAdmin(writer, { personId: id, reason: "Mistake" })
    expect(assignmentsOf(h, id)).toMatchObject([{ endedOn: "2026-10-18", status: "pending" }])
  })
  it("never lays an answer from Auth over one from a read that started later", async () => {
    const auth = fakeAuth()
    const gates: (() => void)[] = []
    let hold = true
    const h = harness({
      peopleRoles: {
        change: auth.auth.change,
        async directory() {
          const answer = await auth.auth.directory()
          if (hold) await new Promise<void>((resolve) => gates.push(resolve))
          return answer
        },
      },
    })
    auth.give("member", "it-member", "Luca Verdi")
    const slow = h.service.listPeople(master)
    await vi.waitFor(() => expect(gates).toHaveLength(1))
    hold = false
    auth.take("member", "it-member")
    h.advance(1)
    await expect(h.service.listPeople(master)).resolves.toEqual([])
    gates[0]()
    await expect(slow).resolves.toEqual([])
    expect(h.state().persons).toEqual({})
  })
})

describe("Linking absorbs the record made for roles given in Auth", () => {
  it("folds the automatic record into the one HR made, keeping what Auth holds and HR's data", async () => {
    const h = harness()
    h.auth.give("member", "it-member", "Luca Verdi", "2026-09-01")
    expect((await h.service.listPeople(master)).map((p) => p.id)).toEqual(["P-0001"])
    const { id } = await h.service.createPerson(master, profile("Luca", "Verdi"))
    await h.service.addTeamMember(master, {
      teamId: "it",
      personId: id,
      role: "member",
      since,
      fields: { github: "luca" },
    })
    await h.service.assignAdmin(master, { personId: id, since, capoId: null })
    await h.service.linkAccount(viewer("vice", permissions), {
      personId: id,
      accountId: "member",
      reason: "Same person",
    })
    expect(Object.keys(h.state().persons)).toEqual([id])
    const record = await h.service.getPerson(master, { id })
    expect(record.contactEmail).toBe("luca@example.org")
    const current = record.assignments.filter((a) => !a.endedOn)
    expect(current.map((a) => [a.kind, a.status, a.assignedBy])).toEqual([
      ["team", "applied", "auth"],
      ["admin", "applied", "president"],
    ])
    expect(current[0]).toMatchObject({ since: "2026-09-01", fields: { github: "luca" } })
    expect(h.auth.state.calls).toMatchObject([{ actor: "vice", changes: [{ kind: "admin", active: true }] }])
    expect(record.activity.map((a) => a.text)).toContain("Created from a role held in PoliNetwork Auth")
  })
  it("never gives the absorbed record's ID to another record", async () => {
    const h = harness()
    const { id } = await h.service.createPerson(master, profile("Luca", "Verdi"))
    h.auth.give("member", "it-member", "Luca Verdi")
    h.advance(DIRECTORY_TTL_MS + 1)
    await h.service.linkAccount(viewer("vice", permissions), { personId: id, accountId: "member", reason: "Same" })
    expect(h.history().map((a) => a.text)).toContain(
      "Absorbed P-0002, created for the account's roles in PoliNetwork Auth"
    )
    expect(await h.service.createPerson(master, profile("Sara", "Neri"))).toEqual({ id: "P-0003" })
  })
  it("never merges records people made", async () => {
    const h = harness()
    h.auth.give("member", "it-member", "Luca Verdi")
    await h.service.setNote(master, { id: "P-0001", note: "Checked" })
    const { id } = await h.service.createPerson(master, profile("Luca", "Verdi"))
    await expect(
      h.service.linkAccount(master, { personId: id, accountId: "member", reason: "Same person" })
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("already linked to Luca Verdi (P-0001)"),
      cause: { reason: "account_linked" },
    })
  })
})

describe("Pending assignments follow Auth's rules", () => {
  it("refuses self-grants on one's own linked record", async () => {
    const h = harness()
    await h.seed()
    await expect(h.service.assignAdmin(master, { personId: "P-0001", since, capoId: null })).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "Nobody can give themselves a role.",
    })
  })
  it("needs the right permission per kind", async () => {
    const h = harness()
    const { id } = await h.service.createPerson(master, profile("Sara", "Neri"))
    const writer = viewer("vice", ["admin:access", "people:write", "people:read"])
    await expect(
      h.service.addTeamMember(writer, { teamId: "it", personId: id, role: "lead", since, fields: {} })
    ).rejects.toMatchObject({ code: "FORBIDDEN", message: expect.stringContaining("people:appoint") })
    await h.service.assignAdmin(writer, { personId: id, since, capoId: null })
    await expect(h.service.appointCapo(writer, { personId: id, since, scope: "Design" })).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: expect.stringContaining("Capo Admin needs"),
    })
  })
  it("lets the Lead Auth knows of manage their team's members, within the permissions they hold", async () => {
    const h = harness()
    await h.seed()
    h.auth.give("vice", "it-lead")
    h.auth.give("vice", "hr-member")
    const lead = viewer("vice", ["admin:access", "people:self", "people:read"])
    const { id } = await h.service.createPerson(master, profile("Sara", "Neri"))
    await h.service.addTeamMember(lead, { teamId: "it", personId: id, role: "member", since, fields: {} })
    expect(assignmentsOf(h, id)).toMatchObject([{ team: "it", status: "pending", assignedBy: "vice" }])
    await expect(
      h.service.addTeamMember(lead, { teamId: "hr", personId: "P-0003", role: "member", since, fields: {} })
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect((await h.service.listTeams(viewer("vice", ["people:self"]))).map((t) => t.id)).toEqual(["it"])
    await h.service.endTeamMembership(lead, { teamId: "it", personId: id, reason: "Left" })
    expect(assignmentsOf(h, id)).toMatchObject([{ endedOn: "2026-10-18", status: "pending" }])
  })
  it("refuses a pending role whose permissions the assigner lacks, even when Auth would only see it at link time", async () => {
    const h = harness()
    await h.seed()
    h.auth.give("vice", "it-lead")
    const lead = viewer("vice", ["admin:access"])
    const { id } = await h.service.createPerson(master, profile("Sara", "Neri"))
    await expect(
      h.service.addTeamMember(lead, { teamId: "it", personId: id, role: "member", since, fields: {} })
    ).resolves.toBeUndefined()
    await expect(
      h.service.addTeamMember(master, { teamId: "hr", personId: id, role: "member", since, fields: {} })
    ).resolves.toBeUndefined()
    const writer = viewer("vice", ["admin:access", "people:write"])
    await expect(h.service.appointCapo(writer, { personId: id, since, scope: "x" })).rejects.toMatchObject({
      code: "FORBIDDEN",
    })
    const { id: other } = await h.service.createPerson(master, profile("Paolo", "Neri"))
    await expect(
      h.service.addTeamMember(writer, { teamId: "hr", personId: other, role: "member", since, fields: {} })
    ).rejects.toMatchObject({ code: "FORBIDDEN", message: expect.stringContaining("(people:read)") })
  })
})

const tokenOf = (h: ReturnType<typeof harness>) =>
  Object.values(h.state().mail)
    .at(-1)
    ?.text.match(/invite\?token=([A-Za-z0-9_-]{43})/)?.[1] ?? ""

describe("Linking by invite", () => {
  it("links whichever account accepts, acting as each assigner, without People permissions or a matching email", async () => {
    const h = harness()
    await h.seed(false)
    const vice = viewer("vice", permissions)
    await h.service.assignAdmin(master, { personId: "P-0003", since, capoId: null })
    await h.service.addTeamMember(vice, { teamId: "it", personId: "P-0003", role: "member", since, fields: {} })
    await h.service.sendInvite(master, { personId: "P-0003" })
    // Signed in with an account whose email isn't the invited one, holding no People permission.
    const invitee = viewer("luca-google", [])
    expect(await h.service.previewInvite(invitee, { token: tokenOf(h) })).toEqual({
      personId: "P-0003",
      name: "Luca Verdi",
      expiresOn: "2026-11-01",
      account: { linkedTo: null },
    })
    await h.service.acceptInvite(invitee, { token: tokenOf(h) })
    expect(h.auth.state.calls.map((c) => [c.actor, c.sub, c.changes]).sort()).toEqual([
      ["president", "luca-google", [{ kind: "admin", active: true }]],
      ["vice", "luca-google", [{ kind: "team", team: "it", role: "member" }]],
    ])
    expect(h.auth.held("luca-google")).toEqual(["admin", "it-member"])
    expect((await h.service.getPerson(master, { id: "P-0003" })).account).toEqual({
      status: "linked",
      sub: "luca-google",
      method: "invite",
      linkedOn: "2026-10-18",
      linkedBy: "luca-google",
    })
  })
  it("uses each token once, until it expires, and only the latest one, saying why a link no longer works", async () => {
    const h = harness()
    await h.seed(false)
    const closed = (reason: string, message: string) => ({
      code: "NOT_FOUND",
      message: expect.stringContaining(message),
      cause: { reason },
    })
    await h.service.sendInvite(master, { personId: "P-0003" })
    const first = tokenOf(h)
    h.advance(60_000)
    await h.service.sendInvite(master, { personId: "P-0003" })
    const second = tokenOf(h)
    const someone = viewer("someone", [])
    await expect(h.service.acceptInvite(someone, { token: first })).rejects.toMatchObject(
      closed("invite_replaced", "A newer invite was sent to you on 18 October 2026")
    )
    await h.service.revokeInvite(master, { personId: "P-0003" })
    await expect(h.service.previewInvite(someone, { token: second })).rejects.toMatchObject(
      closed("invite_revoked", "This invite was withdrawn")
    )
    await h.service.sendInvite(master, { personId: "P-0002" })
    const late = tokenOf(h)
    h.advance(14 * 86_400_000 + 1)
    await expect(h.service.acceptInvite(someone, { token: late })).rejects.toMatchObject(
      closed("invite_expired", "This invite expired on 1 November 2026")
    )
    await h.service.sendInvite(master, { personId: "P-0002" })
    const fresh = tokenOf(h)
    await h.service.acceptInvite(someone, { token: fresh })
    await expect(h.service.acceptInvite(viewer("other", []), { token: fresh })).rejects.toMatchObject(
      closed("invite_used", "This invite was already used on 1 November 2026")
    )
    expect(h.state().persons["P-0002"].accountSub).toBe("someone")
    await expect(h.service.previewInvite(someone, { token: "x".repeat(43) })).rejects.toMatchObject(
      closed("invite_invalid", "isn't valid")
    )
  })
  it("tells an invitee whose record was linked by other means to sign in with that account", async () => {
    const h = harness()
    await h.seed(false)
    await h.service.sendInvite(master, { personId: "P-0003" })
    const token = tokenOf(h)
    await h.service.linkAccount(master, { personId: "P-0003", accountId: "member", reason: "Linked by hand" })
    await expect(h.service.previewInvite(viewer("someone", []), { token })).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: expect.stringContaining("Luca Verdi is already linked to an account"),
      cause: { reason: "record_linked" },
    })
    expect(Object.values(h.state().invites).map((i) => i.revokeReason)).toEqual(["linked"])
  })
  it("judges an old link by what the record is now, not by how the invite closed", async () => {
    const h = harness()
    await h.seed(false)
    const someone = viewer("someone", [])
    const reasonOf = async (token: string) =>
      h.service.previewInvite(someone, { token }).then(
        () => null,
        (error) => (error as { cause: { reason: string } }).cause.reason
      )
    // Withdrawn, then linked by hand: the person is set up, not sent to HR
    await h.service.sendInvite(master, { personId: "P-0003" })
    const withdrawn = tokenOf(h)
    await h.service.revokeInvite(master, { personId: "P-0003" })
    await h.service.linkAccount(master, { personId: "P-0003", accountId: "member", reason: "By hand" })
    expect(await reasonOf(withdrawn)).toBe("record_linked")
    // Linked, then unlinked: the record has no account any more
    await h.service.unlinkAccount(master, { personId: "P-0003", reason: "Wrong account" })
    expect(await reasonOf(withdrawn)).toBe("invite_revoked")
    // Replaced, but the newer invite is gone too: no pointing at a dead link
    await h.service.sendInvite(master, { personId: "P-0002" })
    const old = tokenOf(h)
    h.advance(60_000)
    await h.service.sendInvite(master, { personId: "P-0002" })
    expect(await reasonOf(old)).toBe("invite_replaced")
    await h.service.revokeInvite(master, { personId: "P-0002" })
    await expect(h.service.previewInvite(someone, { token: old })).rejects.toMatchObject({
      message: expect.stringContaining("no longer works either"),
      cause: { reason: "invite_revoked" },
    })
  })
  it("marks an accepted invite as accepted only, not closed", async () => {
    const h = harness()
    await h.seed(false)
    await h.service.sendInvite(master, { personId: "P-0003" })
    await h.service.acceptInvite(viewer("someone", []), { token: tokenOf(h) })
    expect(Object.values(h.state().invites)).toMatchObject([{ revokedAt: null, revokeReason: null }])
  })
  it("tells HR, not the invitee, what to do when linking by hand an account linked elsewhere", async () => {
    const h = harness()
    await h.seed()
    const { id } = await h.service.createPerson(master, profile("Sara", "Neri"))
    await expect(
      h.service.linkAccount(master, { personId: id, accountId: "vice", reason: "Test" })
    ).rejects.toMatchObject({
      message: expect.stringContaining("unlink it there first"),
      cause: { reason: "account_linked" },
    })
  })
  it("says Auth's directory is unreachable instead of failing with an internal error", async () => {
    const h = harness({
      directory: async () => {
        throw new Error("Auth is down")
      },
    })
    await h.seed(false)
    await expect(h.service.searchAccounts(master, { query: "" })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      cause: { reason: "auth_unavailable" },
    })
  })
  it("warns before the click when the signed-in account is linked to another record", async () => {
    const h = harness()
    await h.seed()
    const { id } = await h.service.createPerson(master, profile("Sara", "Neri"))
    await h.service.sendInvite(master, { personId: id })
    const token = tokenOf(h)
    expect((await h.service.previewInvite(viewer("member", []), { token })).account).toEqual({
      linkedTo: { id: "P-0003", name: "Luca Verdi" },
    })
    expect((await h.service.previewInvite(viewer("newcomer", []), { token })).account).toEqual({ linkedTo: null })
  })
  it("says why an invite can't be sent or withdrawn", async () => {
    const h = harness()
    await h.seed()
    await expect(h.service.sendInvite(master, { personId: "P-0003" })).rejects.toMatchObject({
      code: "CONFLICT",
      cause: { reason: "record_linked" },
    })
    const { id } = await h.service.createPerson(master, { ...profile("Sara", "Neri"), contactEmail: "" })
    await expect(h.service.sendInvite(master, { personId: id })).rejects.toMatchObject({
      code: "CONFLICT",
      message: "Sara Neri has no contact email: add one to send an invite.",
      cause: { reason: "no_contact_email" },
    })
    await expect(h.service.revokeInvite(master, { personId: id })).rejects.toMatchObject({
      code: "CONFLICT",
      cause: { reason: "invite_not_open" },
    })
  })
  it("tells an invitee to retry when PoliNetwork Auth has been down for long", async () => {
    const h = harness()
    await h.seed(false)
    await h.service.sendInvite(master, { personId: "P-0003" })
    h.auth.state.mode = "down"
    h.advance(DIRECTORY_MAX_AGE_MS + 1)
    await expect(h.service.acceptInvite(viewer("someone", []), { token: tokenOf(h) })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      cause: { reason: "auth_unavailable" },
    })
  })
  it("shows invite and link dates in Rome", async () => {
    const h = harness()
    await h.seed(false)
    // 23:30 UTC on 18 October is already 19 October in Rome, and the invite expires on 2 November there
    h.advance(13.5 * 3_600_000)
    await h.service.sendInvite(master, { personId: "P-0003" })
    expect(await h.service.listInvites(master)).toMatchObject([{ sentOn: "2026-10-19", expiresOn: "2026-11-02" }])
    expect(await h.service.previewInvite(viewer("someone", []), { token: tokenOf(h) })).toMatchObject({
      expiresOn: "2026-11-02",
    })
    await h.service.acceptInvite(viewer("someone", []), { token: tokenOf(h) })
    expect((await h.service.getPerson(master, { id: "P-0003" })).account).toMatchObject({ linkedOn: "2026-10-19" })
  })
  it("refuses an account already linked to another record", async () => {
    const h = harness()
    await h.seed()
    const { id } = await h.service.createPerson(master, profile("Sara", "Neri"))
    await h.service.sendInvite(master, { personId: id })
    await expect(h.service.acceptInvite(viewer("member", []), { token: tokenOf(h) })).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("This account is already linked to Luca Verdi (P-0003)"),
      cause: { reason: "account_linked" },
    })
    expect(h.state().persons[id].accountSub).toBeNull()
  })
  it("lets a Lead invite their team's members, and nobody else's", async () => {
    const h = harness()
    await h.seed(false)
    h.auth.give("vice", "it-lead")
    await h.service.addTeamMember(master, { teamId: "it", personId: "P-0003", role: "member", since, fields: {} })
    const lead = viewer("vice", ["admin:access", "people:self"])
    await h.service.sendInvite(lead, { personId: "P-0003" })
    await expect(h.service.sendInvite(lead, { personId: "P-0001" })).rejects.toMatchObject({ code: "FORBIDDEN" })
    await h.service.revokeInvite(lead, { personId: "P-0003" })
  })
  it("leaves what Auth refuses at linking waiting for approval, and applies the rest", async () => {
    const h = harness()
    await h.seed(false)
    await h.service.assignAdmin(master, { personId: "P-0003", since, capoId: null })
    await h.service.addTeamMember(viewer("vice", permissions), {
      teamId: "it",
      personId: "P-0003",
      role: "member",
      since,
      fields: {},
    })
    h.auth.state.refuse = (c) =>
      c.actor === "vice" ? { status: 403, message: "Changing this role needs people:write and admin:access." } : null
    await h.service.sendInvite(master, { personId: "P-0003" })
    await h.service.acceptInvite(viewer("member", []), { token: tokenOf(h) })
    expect(assignmentsOf(h, "P-0003").map((a) => [a.kind, a.status, a.endedOn, a.since])).toEqual([
      ["admin", "applied", null, since],
      ["team", "needs_approval", null, since],
    ])
    expect(h.auth.held("member")).toEqual(["admin"])
  })
  it("previews an invite without asking Auth, even when it has been down for long", async () => {
    const h = harness()
    await h.seed(false)
    await h.service.sendInvite(master, { personId: "P-0003" })
    h.auth.state.mode = "down"
    h.advance(DIRECTORY_MAX_AGE_MS + 1)
    const reads = h.auth.state.reads
    await expect(h.service.previewInvite(viewer("someone", []), { token: tokenOf(h) })).resolves.toMatchObject({
      personId: "P-0003",
    })
    expect(h.auth.state.reads).toBe(reads)
  })
  it("lets a Lead invite their team's members without Auth, as they manage the team", async () => {
    const h = harness({ peopleRoles: null })
    await h.seed()
    const { id } = await h.service.createPerson(master, profile("Sara", "Neri"))
    await h.store.transaction(async (u) => {
      const team = { kind: "team", team: "it", since, assignedBy: "seed", status: "applied" } as const
      newAssignment(u.state, { ...team, personId: "P-0002", teamRole: "lead" })
      newAssignment(u.state, { ...team, personId: id, teamRole: "member" })
    })
    await h.service.sendInvite(viewer("vice", ["admin:access", "people:self"]), { personId: id })
    await expect(h.service.sendInvite(viewer("vice", ["admin:access"]), { personId: id })).rejects.toMatchObject({
      code: "FORBIDDEN",
    })
  })
  it("says in the email that any account will do", async () => {
    const h = harness()
    await h.seed(false)
    await h.service.sendInvite(master, { personId: "P-0003" })
    const [mail] = Object.values(h.state().mail)
    expect(mail.text).toContain("Ciao Luca,")
    expect(mail.text).toContain("Non deve per forza essere questo indirizzo")
    expect(mail.text).toContain("scade il 1 novembre 2026")
  })
})

describe("Linking by hand", () => {
  it("needs people:link, and acts as whoever links", async () => {
    const h = harness()
    await h.seed(false)
    await h.service.assignAdmin(master, { personId: "P-0003", since, capoId: null })
    const writer = viewer("vice", ["admin:access", "people:write", "people:read"])
    await expect(
      h.service.linkAccount(writer, { personId: "P-0003", accountId: "member", reason: "x" })
    ).rejects.toMatchObject({ code: "FORBIDDEN", message: expect.stringContaining("people:link") })
    await expect(h.service.searchAccounts(writer, { query: "" })).rejects.toMatchObject({ code: "FORBIDDEN" })
    await h.service.linkAccount(viewer("vice", permissions), {
      personId: "P-0003",
      accountId: "member",
      reason: "Checked in person",
    })
    expect(h.auth.state.calls).toMatchObject([
      { actor: "vice", sub: "member", changes: [{ kind: "admin", active: true }] },
    ])
    expect(assignmentsOf(h, "P-0003")).toMatchObject([{ status: "applied" }])
    expect(await h.service.listRecentLinks(master)).toEqual([
      {
        person: { id: "P-0003", name: "Luca Verdi" },
        sub: "member",
        email: "luca@example.org",
        method: "manual",
        linkedOn: "2026-10-18",
        linkedBy: "vice",
      },
    ])
    h.advance(31 * 86_400_000)
    expect(await h.service.listRecentLinks(master)).toEqual([])
  })
  it("lists recent links without asking the IdP directory when there are none", async () => {
    const directory = vi.fn(async () => [])
    const h = harness({ directory })
    await h.seed()
    expect(await h.service.listRecentLinks(master)).toEqual([])
    expect(directory).not.toHaveBeenCalled()
  })
  it("keeps an assignment Auth refuses at link time on the record, waiting for approval", async () => {
    const h = harness()
    await h.seed(false)
    await h.service.assignAdmin(master, { personId: "P-0003", since, capoId: null })
    h.auth.state.refusal = { status: 403, message: "Changing this role needs people:write and admin:access." }
    await h.service.linkAccount(viewer("vice", permissions), { personId: "P-0003", accountId: "member", reason: "x" })
    expect(h.state().persons["P-0003"].accountSub).toBe("member")
    expect(assignmentsOf(h, "P-0003")).toMatchObject([
      { status: "needs_approval", endedOn: null, refusal: expect.stringContaining("people:write") },
    ])
  })
  it("refuses your own account and one linked elsewhere", async () => {
    const h = harness()
    await h.seed()
    await expect(
      h.service.linkAccount(master, { personId: "P-0003", accountId: "president", reason: "Test" })
    ).rejects.toMatchObject({ code: "FORBIDDEN", cause: { reason: "self_link" } })
    const { id } = await h.service.createPerson(master, profile("Sara", "Neri"))
    await expect(
      h.service.linkAccount(master, { personId: id, accountId: "vice", reason: "Test" })
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("(P-0002)"),
      cause: { reason: "account_linked" },
    })
  })
})

describe("Unlinking", () => {
  it("takes the roles back in Auth, then detaches the account and puts the assignments back to pending", async () => {
    const h = harness()
    await h.seed()
    await h.service.assignAdmin(master, { personId: "P-0003", since, capoId: null })
    await h.service.addTeamMember(master, { teamId: "it", personId: "P-0003", role: "member", since, fields: {} })
    await expect(
      h.service.unlinkAccount(viewer("vice", ["admin:access", "people:write"]), { personId: "P-0003", reason: "x" })
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    await h.service.unlinkAccount(viewer("vice", permissions), { personId: "P-0003", reason: "Wrong person" })
    expect(h.auth.held("member")).toEqual([])
    expect(h.auth.state.calls.at(-1)).toMatchObject({
      actor: "vice",
      changes: [
        { kind: "admin", active: false },
        { kind: "team", team: "it", role: null },
      ],
    })
    expect(h.state().persons["P-0003"]).toMatchObject({ accountSub: null, linkMethod: null })
    expect(assignmentsOf(h, "P-0003").map((a) => [a.kind, a.status, a.endedOn])).toEqual([
      ["admin", "pending", null],
      ["team", "pending", null],
    ])
    // Linking again sends them as for any pending assignment.
    await h.service.linkAccount(viewer("vice", permissions), {
      personId: "P-0003",
      accountId: "member",
      reason: "Right one",
    })
    expect(h.auth.held("member")).toEqual(["admin", "it-member"])
  })
  it("retries a lost answer with the same ID before detaching", async () => {
    const h = harness()
    await h.seed()
    await h.service.assignAdmin(master, { personId: "P-0003", since, capoId: null })
    h.auth.state.mode = "lost"
    await h.service.unlinkAccount(master, { personId: "P-0003", reason: "Wrong person" })
    expect(h.state().persons["P-0003"].accountSub).toBe("member")
    expect(assignmentsOf(h, "P-0003")).toMatchObject([{ status: "sent" }])
    await h.service.deliverPending()
    const ids = h.auth.state.calls.slice(-2).map((c) => c.id)
    expect(ids[0]).toBe(ids[1])
    expect(h.state().persons["P-0003"].accountSub).toBeNull()
    expect(assignmentsOf(h, "P-0003")).toMatchObject([{ status: "pending", endedOn: null }])
  })
  it("keeps the account linked when Auth refuses", async () => {
    const h = harness()
    await h.seed()
    await h.service.assignAdmin(master, { personId: "P-0003", since, capoId: null })
    h.auth.state.refusal = { status: 409, message: "The admin role is inherited. Change its granting role in Auth." }
    await expect(h.service.unlinkAccount(master, { personId: "P-0003", reason: "x" })).rejects.toMatchObject({
      code: "CONFLICT",
    })
    expect(h.state().persons["P-0003"].accountSub).toBe("member")
    expect(assignmentsOf(h, "P-0003")).toMatchObject([{ status: "applied", endedOn: null }])
  })
  it("keeps the account linked when Auth still holds a role given meanwhile", async () => {
    const h = harness()
    await h.seed()
    await h.service.assignAdmin(master, { personId: "P-0003", since, capoId: null })
    // Given by hand in Auth after People read it, just before the unlink reaches Auth.
    h.auth.state.before = (c) => {
      if (c.reason.startsWith("Unlinked")) h.auth.give("member", "it-member")
    }
    await expect(h.service.unlinkAccount(master, { personId: "P-0003", reason: "x" })).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("still holds roles"),
    })
    expect(h.state().persons["P-0003"].accountSub).toBe("member")
    expect(assignmentsOf(h, "P-0003").map((a) => [a.kind, a.status, a.endedOn])).toEqual([
      ["admin", "applied", "2026-10-18"],
      ["team", "applied", null],
    ])
    // Unlinking again ends as if the first unlink had gone through: what it took back is pending too.
    h.auth.state.before = null
    await h.service.unlinkAccount(master, { personId: "P-0003", reason: "Wrong person" })
    expect(h.state().persons["P-0003"].accountSub).toBeNull()
    expect(assignmentsOf(h, "P-0003").map((a) => [a.kind, a.status, a.endedOn])).toEqual([
      ["admin", "pending", null],
      ["team", "pending", null],
    ])
    expect(h.history().map((a) => a.text)).toContain("Unlinked account member: Wrong person")
  })
  it("keeps an earlier refusal on the record when Auth refuses the unlink", async () => {
    const h = harness()
    await h.seed()
    await h.service.assignAdmin(master, { personId: "P-0003", since, capoId: null })
    h.auth.state.refusal = { status: 409, message: "The admin role is inherited." }
    await expect(h.service.endAdmin(master, { personId: "P-0003", reason: "x" })).rejects.toMatchObject({
      code: "CONFLICT",
    })
    h.auth.state.refusal = { status: 409, message: "Not now." }
    await expect(h.service.unlinkAccount(master, { personId: "P-0003", reason: "x" })).rejects.toMatchObject({
      code: "CONFLICT",
    })
    expect(assignmentsOf(h, "P-0003")).toMatchObject([
      { status: "refused", refusal: "The admin role is inherited.", endedOn: null },
    ])
  })
  it("gives assignments made in Auth a real actor, so the next link can send them", async () => {
    const h = harness()
    h.auth.give("giulia", "it-member", "Giulia Neri")
    await h.service.listPeople(master)
    await h.service.unlinkAccount(master, { personId: "P-0001", reason: "Old account" })
    expect(assignmentsOf(h, "P-0001")).toMatchObject([{ status: "pending", assignedBy: "president" }])
    await h.service.updatePerson(master, { id: "P-0001", ...profile("Giulia", "Neri") })
    await h.service.sendInvite(master, { personId: "P-0001" })
    await h.service.acceptInvite(viewer("giulia-new", []), { token: tokenOf(h) })
    expect(h.auth.state.calls.at(-1)).toMatchObject({ actor: "president", sub: "giulia-new" })
    expect(assignmentsOf(h, "P-0001")).toMatchObject([{ status: "applied" }])
  })
  it("asks Auth afresh, so a role given by hand since the last answer is taken back too", async () => {
    const h = harness()
    await h.seed()
    await h.service.listPeople(master)
    h.auth.give("member", "it-member")
    await h.service.unlinkAccount(master, { personId: "P-0003", reason: "Wrong person" })
    expect(h.auth.held("member")).toEqual([])
    expect(h.state().persons["P-0003"].accountSub).toBeNull()
    expect(assignmentsOf(h, "P-0003")).toMatchObject([{ kind: "team", status: "pending", endedOn: null }])
  })
  it("refuses to unlink without a fresh answer from Auth", async () => {
    const h = harness()
    await h.seed()
    await h.service.listPeople(master)
    h.auth.state.mode = "down"
    await expect(h.service.unlinkAccount(master, { personId: "P-0003", reason: "x" })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    })
    expect(h.state().persons["P-0003"].accountSub).toBe("member")
  })
  it("takes reasons that still fit Auth's 500 characters once prefixed", () => {
    const max = 500 - UNLINK_REASON.length
    expect(unlinkAccountInputSchema.safeParse({ personId: "P-0001", reason: "x".repeat(max) }).success).toBe(true)
    expect(unlinkAccountInputSchema.safeParse({ personId: "P-0001", reason: "x".repeat(max + 1) }).success).toBe(false)
  })
  it("detaches at once when Auth holds nothing for the record", async () => {
    const h = harness()
    await h.seed()
    await h.service.unlinkAccount(master, { personId: "P-0003", reason: "Wrong person" })
    expect(h.state().persons["P-0003"].accountSub).toBeNull()
    expect(h.auth.state.calls).toEqual([])
  })
})

describe("People projections", () => {
  it("shows the signed-in person their own record without HR notes or activity", async () => {
    const h = harness()
    await h.seed()
    await h.service.setNote(master, { id: "P-0003", note: "HR only" })
    const mine = await h.service.getMyArea(viewer("member", ["people:self"]))
    expect(myAreaSchema.parse(mine)).toMatchObject({
      state: "linked",
      person: { id: "P-0003", notes: null, activity: [], contactEmail: "luca@example.org" },
    })
    expect(await h.service.getPerson(master, { id: "P-0003" })).toMatchObject({ notes: "HR only" })
  })
  it("hides contacts and account links without people:read", async () => {
    const h = harness()
    await h.seed()
    h.auth.give("vice", "it-lead")
    h.auth.give("member", "it-member")
    const [team] = await h.service.listTeams(viewer("vice", ["people:self"]))
    expect(team.members.find((p) => p.id === "P-0003")).toMatchObject({ account: { status: "none" } })
  })
  it("gives no area to an account without a record", async () => {
    const h = harness()
    const v = viewer("stranger", ["people:self"])
    expect(await h.service.getMyArea(v)).toEqual({
      state: "none",
      identity: { telegramLinked: false, microsoft365Linked: false, socio: false },
      checklist: { notSocio: false, passkeyDismissed: false, doneSince: null },
    })
    expect(await h.service.getMyRoles(v)).toEqual({ capoScope: null, leads: [] })
    await expect(h.service.getCapoArea(v)).rejects.toMatchObject({ code: "FORBIDDEN" })
  })
})

/** An error as Microsoft Graph's client throws it: `statusCode` -1 when the request got no answer. */
const graphError = (statusCode: number, message: string, headers: Record<string, string> = {}) =>
  Object.assign(new Error(message), { statusCode, headers: new Headers(headers) })

describe("People mail outbox", () => {
  async function invited() {
    const h = harness()
    await h.seed(false)
    await h.service.sendInvite(master, { personId: "P-0003" })
    const [mail] = Object.values(h.state().mail)
    return { h, mail }
  }
  it("sends a queued invitation once across concurrent workers", async () => {
    const { h, mail } = await invited()
    await Promise.all([h.service.deliverPending(), h.service.deliverPending()])
    expect(h.sendMail).toHaveBeenCalledTimes(1)
    expect(h.sendMail).toHaveBeenCalledWith(
      {
        id: mail.id,
        to: "luca@example.org",
        subject: mail.subject,
        text: expect.stringContaining("https://admin.example.org/people/invite?token="),
      },
      { signal: expect.any(AbortSignal) }
    )
    expect(h.state().mail[mail.id]).toMatchObject({ status: "sent", error: null })
    await h.service.deliverPending()
    expect(h.sendMail).toHaveBeenCalledTimes(1)
  })
  it("records a permanent failure, does not retry it, and shows it on the invite", async () => {
    const { h, mail } = await invited()
    h.sendMail.mockRejectedValueOnce(graphError(400, "The recipient address is not valid"))
    await h.service.deliverPending()
    expect(h.state().mail[mail.id]).toMatchObject({ status: "failed", error: "The recipient address is not valid" })
    h.advance(3_600_000)
    await h.service.deliverPending()
    expect(h.sendMail).toHaveBeenCalledTimes(1)
    const failed = {
      status: "failed",
      error: "The recipient address is not valid",
      attemptedAt: "2026-10-18T10:00:00.000Z",
    }
    expect(await h.service.listInvites(master)).toEqual([
      expect.objectContaining({ personId: "P-0003", status: "open", mail: failed }),
    ])
    expect((await h.service.getPerson(master, { id: "P-0003" })).account).toMatchObject({
      status: "invite",
      mail: failed,
    })
    expect((await h.service.getPerson(master, { id: "P-0003" })).activity[0].text).toBe(
      "Email failed: The recipient address is not valid"
    )
    // Nobody received it: sending invites in bulk replaces it, with a new link.
    const { rows } = await h.service.sendInvites(master, { personIds: ["P-0003"], dryRun: false })
    expect(rows).toMatchObject([{ status: "done", message: "Invite queued again: the last email failed." }])
    expect(await h.service.listInvites(master)).toMatchObject([{ mail: { status: "pending", error: null } }])
  })
  it("retries Graph's throttling with backoff, stops the minute's sending, and then sends", async () => {
    const h = harness()
    await h.seed(false)
    await h.service.sendInvites(master, { personIds: ["P-0002", "P-0003"], dryRun: false })
    const [first, second] = Object.values(h.state().mail)
    h.sendMail.mockRejectedValueOnce(graphError(429, "MailboxConcurrency limit exceeded"))
    await h.service.deliverPending()
    // The mailbox takes no more this minute: the second email waits too.
    expect(h.sendMail).toHaveBeenCalledTimes(1)
    expect(h.state().mail[first.id]).toMatchObject({
      status: "pending",
      error: "MailboxConcurrency limit exceeded",
      attempts: 1,
      retryAt: "2026-10-18T10:01:00.000Z",
    })
    expect(await h.service.listInvites(master)).toMatchObject([
      { personId: "P-0002", mail: { status: "pending", error: "MailboxConcurrency limit exceeded" } },
      { personId: "P-0003", mail: { status: "pending", error: null, attemptedAt: null } },
    ])
    h.advance(30_000)
    await h.service.deliverPending()
    expect(h.sendMail.mock.calls.map(([m]) => m.id)).toEqual([first.id, second.id])
    h.advance(30_000)
    await h.service.deliverPending()
    expect(h.sendMail.mock.calls.map(([m]) => m.id)).toEqual([first.id, second.id, first.id])
    expect(h.state().mail[first.id]).toMatchObject({ status: "sent", error: null, attempts: 2, retryAt: null })
  })
  it("waits as long as Graph's Retry-After asks, up to 12 minutes", async () => {
    const { h, mail } = await invited()
    h.sendMail.mockRejectedValueOnce(graphError(429, "Throttled", { "Retry-After": "300" }))
    await h.service.deliverPending()
    expect(h.state().mail[mail.id].retryAt).toBe("2026-10-18T10:05:00.000Z")
    h.sendMail.mockRejectedValueOnce(graphError(503, "Unavailable", { "Retry-After": "86400" }))
    h.advance(5 * 60_000)
    await h.service.deliverPending()
    expect(h.state().mail[mail.id].retryAt).toBe("2026-10-18T10:17:00.000Z")
  })
  it("gives up on transient failures after 5 attempts within an hour", async () => {
    const { h, mail } = await invited()
    h.sendMail.mockRejectedValue(graphError(503, "Service unavailable"))
    for (let minute = 0; minute <= 60; minute++) {
      await h.service.deliverPending()
      h.advance(60_000)
    }
    expect(h.sendMail).toHaveBeenCalledTimes(5)
    expect(h.state().mail[mail.id]).toMatchObject({
      status: "failed",
      error: "Service unavailable (gave up after 5 attempts)",
      attemptedAt: "2026-10-18T10:15:00.000Z",
    })
  })
  it("tries again after a timeout or a lost connection", async () => {
    const h = harness({ mailTimeoutMs: 5 })
    await h.seed(false)
    await h.service.sendInvite(master, { personId: "P-0003" })
    const [mail] = Object.values(h.state().mail)
    let signal: AbortSignal | undefined
    h.sendMail.mockImplementationOnce((_, options) => {
      signal = options.signal
      return new Promise(() => {})
    })
    await h.service.deliverPending()
    expect(h.state().mail[mail.id]).toMatchObject({
      status: "pending",
      error: "Microsoft Graph didn't answer within 0.005 seconds",
    })
    // The request it gave up on is cancelled, so that it can't send the email too.
    expect(signal?.aborted).toBe(true)
    h.sendMail.mockRejectedValueOnce(graphError(-1, "fetch failed"))
    h.advance(60_000)
    await h.service.deliverPending()
    expect(h.state().mail[mail.id]).toMatchObject({ status: "pending", error: "fetch failed", attempts: 2 })
  })
  it("redacts the invite link once the email is sent, failed or cancelled, and the link still works", async () => {
    const h = harness()
    await h.seed(false)
    await h.service.sendInvites(master, { personIds: ["P-0001", "P-0002", "P-0003"], dryRun: false })
    const tokens = Object.values(h.state().mail).map((m) => m.text.match(/token=([A-Za-z0-9_-]{43})/)?.[1])
    expect(tokens.every(Boolean)).toBe(true)
    await h.service.revokeInvite(master, { personId: "P-0001" })
    h.sendMail.mockResolvedValueOnce(undefined).mockRejectedValueOnce(graphError(400, "Mailbox refused"))
    await h.service.deliverPending()
    // What Graph was given still had the link.
    expect(h.sendMail.mock.calls.map(([m]) => m.text.includes(`token=${tokens[1]}`))).toEqual([true, false])
    expect(h.sendMail.mock.calls[1][0].text).toContain(`token=${tokens[2]}`)
    const stored = Object.values(h.state().mail)
    expect(stored.map((m) => m.status)).toEqual(["cancelled", "sent", "failed"])
    for (const [i, m] of stored.entries()) {
      expect(m.text).not.toContain(tokens[i])
      expect(m.text).toContain("https://admin.example.org/people/invite?token=[redacted]")
    }
    await h.service.acceptInvite(viewer("anna-google", []), { token: tokens[1] as string })
    expect((await h.service.getPerson(master, { id: "P-0002" })).account).toMatchObject({ status: "linked" })
  })
  it("doesn't count an expired invite as open, and lists it as expired to send again", async () => {
    const { h, mail } = await invited()
    await h.service.deliverPending()
    const token = h.sendMail.mock.calls[0][0].text.match(/token=([A-Za-z0-9_-]{43})/)?.[1] as string
    h.advance(14 * 86_400_000)
    expect(await h.service.listInvites(master)).toEqual([
      {
        personId: "P-0003",
        name: "Luca Verdi",
        email: "luca@example.org",
        sentOn: "2026-10-18",
        expiresOn: "2026-11-01",
        sentBy: "president",
        status: "expired",
        mail: { status: "sent", error: null, attemptedAt: "2026-10-18T10:00:00.000Z" },
      },
    ])
    expect((await h.service.getPerson(master, { id: "P-0003" })).account).toEqual({ status: "none" })
    // It can be withdrawn, to take it off the list.
    expect(await h.service.revokeInvites(master, { personIds: ["P-0003"], dryRun: true })).toMatchObject([
      { status: "done", message: "Will be withdrawn." },
    ])
    const { rows } = await h.service.sendInvites(master, { personIds: ["P-0003"], dryRun: false })
    expect(rows).toMatchObject([{ status: "done", message: "Invite queued." }])
    expect(await h.service.listInvites(master)).toMatchObject([
      { status: "open", expiresOn: "2026-11-15", mail: { status: "pending" } },
    ])
    expect(h.state().mail[mail.id].status).toBe("sent")
    // The old link points to the new email.
    await expect(h.service.previewInvite(viewer("someone", []), { token })).rejects.toMatchObject({
      cause: { reason: "invite_replaced" },
    })
    h.advance(14 * 86_400_000)
    await h.service.revokeInvite(master, { personId: "P-0003" })
    expect(await h.service.listInvites(master)).toEqual([])
    await expect(h.service.revokeInvite(master, { personId: "P-0003" })).rejects.toMatchObject({
      cause: { reason: "invite_not_open" },
    })
  })
  it("does not resend mail whose outcome is unknown after a crash", async () => {
    const { h, mail } = await invited()
    await h.store.transaction(async ({ state }) => {
      Object.assign(state.mail[mail.id], { status: "sending", attemptedAt: "2026-10-18T09:00:00Z" })
    })
    await h.service.deliverPending()
    expect(h.sendMail).not.toHaveBeenCalled()
    expect(h.state().mail[mail.id]).toMatchObject({
      status: "failed",
      error: expect.stringContaining("outcome unknown"),
      text: expect.stringContaining("invite?token=[redacted]"),
    })
    expect((await h.service.getPerson(master, { id: "P-0003" })).activity[0].text).toMatch(
      /^Email failed: Delivery outcome unknown/
    )
  })
  it("cancels and redacts an email waiting for a retry once its invite expires", async () => {
    const { h, mail } = await invited()
    h.sendMail.mockRejectedValue(graphError(503, "Service unavailable"))
    await h.service.deliverPending()
    expect(h.state().mail[mail.id]).toMatchObject({ status: "pending", attempts: 1 })
    h.advance(14 * 86_400_000)
    await h.service.deliverPending()
    expect(h.sendMail).toHaveBeenCalledOnce()
    expect(h.state().mail[mail.id]).toMatchObject({
      status: "cancelled",
      error: "Not sent: the invite had closed",
      retryAt: null,
      text: expect.stringContaining("invite?token=[redacted]"),
    })
  })
  it("stops the minute's sending on any transient failure, and names an error Graph gave no message for", async () => {
    const h = harness()
    await h.seed(false)
    await h.service.sendInvites(master, { personIds: ["P-0002", "P-0003"], dryRun: false })
    h.sendMail.mockRejectedValueOnce(graphError(502, ""))
    await h.service.deliverPending()
    expect(h.sendMail).toHaveBeenCalledOnce()
    expect(await h.service.listInvites(master)).toMatchObject([
      { personId: "P-0002", mail: { status: "pending", error: "Microsoft Graph answered HTTP 502" } },
      { personId: "P-0003", mail: { status: "pending", error: null } },
    ])
  })
  it("sends emails due for a retry before new ones", async () => {
    const h = harness({ mailPerMinute: 1 })
    await h.seed(false)
    await h.service.sendInvite(master, { personId: "P-0002" })
    h.sendMail.mockRejectedValueOnce(graphError(429, "Throttled"))
    await h.service.deliverPending()
    await h.service.sendInvite(master, { personId: "P-0003" })
    h.advance(60_000)
    await h.service.deliverPending()
    expect(h.sendMail.mock.calls.map(([m]) => m.to)).toEqual(["anna@example.org", "anna@example.org"])
    h.advance(60_000)
    await h.service.deliverPending()
    expect(h.sendMail.mock.calls.at(-1)?.[0].to).toBe("luca@example.org")
  })
})

describe("Roles waiting for approval", () => {
  /** Vice could give admins when assigning, and holds only admin:access by the time the invite is accepted. */
  const demoted = viewer("vice", ["admin:access"])
  const access = (sub: string) => (sub === "vice" ? demoted : sub === "president" ? master : null)
  const hr = { ...master, access }
  async function invited(assigner = viewer("vice", permissions), personId = "P-0003") {
    const h = harness()
    await h.seed(false)
    await h.service.assignAdmin(assigner, { personId, since, capoId: null })
    await h.service.sendInvite(master, { personId })
    return h
  }
  it("doesn't send a role its assigner can no longer give, and keeps it waiting for approval", async () => {
    const h = await invited()
    await h.service.acceptInvite({ ...viewer("member", []), access }, { token: tokenOf(h) })
    expect(h.auth.state.calls).toEqual([])
    expect(assignmentsOf(h, "P-0003")).toMatchObject([
      {
        kind: "admin",
        since,
        endedOn: null,
        assignedBy: "vice",
        status: "needs_approval",
        refusal: "Changing this role needs people:write and admin:access.",
      },
    ])
    expect(await h.service.getMyStatus(viewer("member", []))).toEqual({
      person: { id: "P-0003", name: "Luca Verdi" },
      assignments: [
        { kind: "admin", team: null, teamRole: null, since, status: "needs_approval", refusal: expect.any(String) },
      ],
    })
    // Auth doesn't hold it, and the next read of Auth keeps it waiting.
    h.advance(DIRECTORY_TTL_MS + 1)
    expect(await h.service.listApprovals(master)).toMatchObject([
      { person: { id: "P-0003" }, assignment: { kind: "admin", assignedBy: "vice" }, problem: expect.any(String) },
    ])
  })
  it("gives a waiting role once someone who may approves it, acting as them", async () => {
    const h = await invited()
    await h.service.acceptInvite({ ...viewer("member", []), access }, { token: tokenOf(h) })
    const [a] = assignmentsOf(h, "P-0003")
    // Vice still can't.
    expect(await h.service.approveAssignments(demoted, { assignmentIds: [a.id], dryRun: false })).toEqual([
      {
        index: 0,
        assignmentId: a.id,
        personId: "P-0003",
        status: "failed",
        reason: "role_change_forbidden",
        message: "Changing this role needs people:write and admin:access.",
      },
    ])
    expect(await h.service.approveAssignments(master, { assignmentIds: [a.id], dryRun: true })).toMatchObject([
      { status: "done" },
    ])
    expect(h.auth.state.calls).toEqual([])
    expect(assignmentsOf(h, "P-0003")[0].status).toBe("needs_approval")
    expect(await h.service.approveAssignments(master, { assignmentIds: [a.id], dryRun: false })).toMatchObject([
      { status: "done", message: "Given in PoliNetwork Auth." },
    ])
    expect(h.auth.state.calls).toMatchObject([
      { actor: "president", sub: "member", changes: [{ kind: "admin", active: true }] },
    ])
    expect(h.auth.held("member")).toEqual(["admin"])
    expect(assignmentsOf(h, "P-0003")).toMatchObject([
      { status: "applied", refusal: null, assignedBy: "president", since, endedOn: null },
    ])
    expect(await h.service.listApprovals(master)).toEqual([])
    expect(await h.service.approveAssignments(master, { assignmentIds: [a.id], dryRun: false })).toMatchObject([
      { status: "skipped", reason: "not_awaiting_approval" },
    ])
  })
  it("keeps waiting a role Auth refuses on approval", async () => {
    const h = await invited()
    await h.service.acceptInvite({ ...viewer("member", []), access }, { token: tokenOf(h) })
    const [a] = assignmentsOf(h, "P-0003")
    h.auth.state.refusal = { status: 403, message: "This role grants permissions you do not hold (admin:access)." }
    expect(await h.service.approveAssignments(master, { assignmentIds: [a.id], dryRun: false })).toMatchObject([
      { status: "failed", reason: "auth_refused", message: expect.stringContaining("(admin:access)") },
    ])
    expect(assignmentsOf(h, "P-0003")).toMatchObject([
      { status: "needs_approval", endedOn: null, refusal: expect.stringContaining("(admin:access)") },
    ])
  })
  it("reports a refused approval when an account merge leaves the role pending", async () => {
    const h = await invited()
    await h.service.acceptInvite({ ...viewer("member", []), access }, { token: tokenOf(h) })
    await h.service.linkAccount(master, { personId: "P-0002", accountId: "vice", reason: "Verified account" })
    const [a] = assignmentsOf(h, "P-0003")
    const change = h.auth.auth.change
    const message = "Auth refused the grant."
    h.auth.state.refusal = { status: 403, message }
    vi.spyOn(h.auth.auth, "change").mockImplementationOnce(async (command) => {
      h.auth.merge("member", "vice")
      await h.store.transaction(async (u) =>
        applyAccountMerge(
          u,
          { from: "member", into: "vice" },
          { date: "2026-10-18", now: new Date("2026-10-18T10:00:00Z") }
        )
      )
      return change(command)
    })
    const rows = await h.service.approveAssignments(master, { assignmentIds: [a.id], dryRun: false })
    expect(h.state().persons["P-0003"].accountSub).toBeNull()
    expect(assignmentsOf(h, "P-0003")).toMatchObject([{ status: "pending", endedOn: null, refusal: null }])
    expect(rows).toMatchObject([
      { status: "failed", reason: "auth_refused", message: `PoliNetwork Auth refused the change: ${message}` },
    ])
  })
  it("keeps a role someone gave themselves waiting for someone else's approval", async () => {
    const vice = viewer("vice", permissions)
    const h = await invited(vice, "P-0002")
    await h.service.acceptInvite({ ...vice, access }, { token: tokenOf(h) })
    expect(h.auth.state.calls).toEqual([])
    const [a] = assignmentsOf(h, "P-0002")
    expect(a).toMatchObject({ status: "needs_approval", refusal: "Nobody can give themselves a role." })
    expect(await h.service.approveAssignments(vice, { assignmentIds: [a.id], dryRun: false })).toMatchObject([
      { status: "failed", reason: "role_change_forbidden", message: "Nobody can give themselves a role." },
    ])
    await h.service.approveAssignments(master, { assignmentIds: [a.id], dryRun: false })
    expect(h.auth.held("vice")).toEqual(["admin"])
  })
  it("ends a waiting role without asking Auth, keeping why it waited", async () => {
    const h = await invited()
    await h.service.acceptInvite({ ...viewer("member", []), access }, { token: tokenOf(h) })
    await h.service.endAdmin(master, { personId: "P-0003", reason: "Not needed" })
    expect(h.auth.state.calls).toEqual([])
    expect(assignmentsOf(h, "P-0003")).toMatchObject([
      { endedOn: "2026-10-18", change: "end", status: "refused", refusal: expect.stringContaining("people:write") },
    ])
  })
  it("clears the admins' reference when a waiting Capo Admin appointment ends", async () => {
    const h = await invited()
    await h.service.appointCapo(viewer("vice", permissions), { personId: "P-0003", since, scope: "Design" })
    await h.service.assignAdmin(master, { personId: "P-0002", since, capoId: "P-0003" })
    await h.service.acceptInvite({ ...viewer("member", []), access }, { token: tokenOf(h) })
    expect(assignmentsOf(h, "P-0003").map((a) => [a.kind, a.status])).toEqual([
      ["admin", "needs_approval"],
      ["capo", "needs_approval"],
    ])
    await h.service.endCapo(master, { personId: "P-0003", reason: "Not needed" })
    expect(h.auth.state.calls).toEqual([])
    expect(assignmentsOf(h, "P-0002")).toMatchObject([{ kind: "admin", capoOfReferenceId: null }])
  })
  it("marks a waiting role given once Auth holds it, however it got there", async () => {
    const h = await invited()
    await h.service.acceptInvite({ ...viewer("member", []), access }, { token: tokenOf(h) })
    h.auth.give("member", "admin")
    h.advance(DIRECTORY_TTL_MS + 1)
    await h.service.listPeople(master)
    expect(assignmentsOf(h, "P-0003")).toMatchObject([{ status: "applied", refusal: null, endedOn: null }])
  })
  it("unlinks a record with a waiting role, which goes back to pending", async () => {
    const h = await invited()
    await h.service.acceptInvite({ ...viewer("member", []), access }, { token: tokenOf(h) })
    await h.service.unlinkAccount(master, { personId: "P-0003", reason: "Wrong account" })
    expect(h.auth.state.calls).toEqual([])
    expect(assignmentsOf(h, "P-0003")).toMatchObject([{ status: "pending", refusal: null, endedOn: null }])
  })
  it("finds roles that won't pass at linking, and lets someone who may give them take them over", async () => {
    const h = await invited()
    expect(await h.service.checkPending(hr)).toMatchObject([
      {
        person: { id: "P-0003" },
        assignment: { kind: "admin", assignedBy: "vice", status: "pending" },
        problem: "Changing this role needs people:write and admin:access.",
      },
    ])
    const [a] = assignmentsOf(h, "P-0003")
    expect(await h.service.adoptAssignments(demoted, { assignmentIds: [a.id], dryRun: false })).toMatchObject([
      { status: "skipped", message: "You assigned it already." },
    ])
    const reader = viewer("reader", ["admin:access", "people:read"])
    expect(await h.service.adoptAssignments(reader, { assignmentIds: [a.id], dryRun: false })).toMatchObject([
      { status: "failed", reason: "role_change_forbidden" },
    ])
    expect(await h.service.adoptAssignments(hr, { assignmentIds: [a.id], dryRun: true })).toMatchObject([
      { status: "done" },
    ])
    expect(assignmentsOf(h, "P-0003")[0].assignedBy).toBe("vice")
    expect(await h.service.adoptAssignments(hr, { assignmentIds: [a.id], dryRun: false })).toEqual([
      { index: 0, assignmentId: a.id, personId: "P-0003", status: "done", message: "It will be given acting as you." },
    ])
    expect(assignmentsOf(h, "P-0003")[0].assignedBy).toBe("president")
    expect(await h.service.checkPending(hr)).toEqual([])
    // Accepted now, it is given acting as whoever took it over.
    await h.service.acceptInvite({ ...viewer("member", []), access }, { token: tokenOf(h) })
    expect(h.auth.state.calls).toMatchObject([{ actor: "president", changes: [{ kind: "admin", active: true }] }])
    expect(assignmentsOf(h, "P-0003")[0].status).toBe("applied")
  })
  it("can't check pending roles without the access snapshot", async () => {
    const h = await invited()
    await expect(h.service.checkPending(master)).rejects.toMatchObject({ code: "PRECONDITION_FAILED" })
  })
})
