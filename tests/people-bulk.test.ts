import { describe, expect, it, vi } from "vitest"
import { addTeamMembersInputSchema, BULK_MAX, createPeopleInputSchema, personIdsInputSchema } from "@/people/contract"
import { DIRECTORY_TTL_MS } from "@/people/service"
import { harness, master, profile, viewer } from "./people-fixtures"

const since = "2026-10-01"
/** Three records that aren't linked: P-0001 Mario, P-0002 Anna, P-0003 Luca. */
async function unlinked() {
  const h = harness()
  await h.seed(false)
  return h
}
/** `n` new records, P-0004 onwards when seeded, with distinct names and emails. */
const newPeople = (n: number) =>
  Array.from({ length: n }, (_, i) => profile(`Nome${String.fromCharCode(97 + (i % 26))}${i}`, `Cognome${i}`))
const assignmentsOf = (h: ReturnType<typeof harness>, personId: string) =>
  Object.values(h.state().assignments).filter((a) => a.personId === personId)
/** Everything People saves, to compare before and after a dry run. */
const saved = (h: ReturnType<typeof harness>) => ({ state: h.state(), history: h.history() })

describe("People bulk calls", () => {
  it("invites each record on its own: one without a contact email doesn't stop the others", async () => {
    const h = await unlinked()
    await h.store.transaction(async (u) => {
      u.state.persons["P-0002"].contactEmail = null
    })
    h.accounts.push({ sub: "newcomer", name: "Newcomer", email: null })
    await h.service.linkAccount(master, { personId: "P-0003", accountId: "newcomer", reason: "Checked" })
    const result = await h.service.sendInvites(master, {
      personIds: ["P-0001", "P-0002", "P-0003", "P-0099"],
      dryRun: false,
    })
    expect(result.rows).toEqual([
      { index: 0, personId: "P-0001", status: "done", message: "Invite queued." },
      {
        index: 1,
        personId: "P-0002",
        status: "failed",
        reason: "no_contact_email",
        message: "Anna Bianchi has no contact email: add one to send an invite.",
      },
      {
        index: 2,
        personId: "P-0003",
        status: "skipped",
        reason: "record_linked",
        message: "Luca Verdi is already linked to an account.",
      },
      {
        index: 3,
        personId: "P-0099",
        status: "failed",
        reason: "person_not_found",
        message: expect.any(String),
      },
    ])
    expect(Object.values(h.state().mail).map((m) => [m.personId, m.to, m.status])).toEqual([
      ["P-0001", "mario@example.org", "pending"],
    ])
    expect((await h.service.getPerson(master, { id: "P-0001" })).activity[0].text).toBe("Queued an account invite")
    expect(result).toMatchObject({ queuedEmails: 1, estimatedSeconds: 60 })
  })
  it("skips a record whose invite still works, and replaces an expired one", async () => {
    const h = await unlinked()
    await h.service.sendInvite(master, { personId: "P-0001" })
    await h.service.sendInvite(master, { personId: "P-0002" })
    h.advance(14 * 86_400_000)
    await h.service.sendInvite(master, { personId: "P-0001" })
    const { rows } = await h.service.sendInvites(master, { personIds: ["P-0001", "P-0002"], dryRun: false })
    expect(rows).toEqual([
      {
        index: 0,
        personId: "P-0001",
        status: "skipped",
        reason: "invite_open",
        message:
          "Mario Rossi already has an invite, sent on 1 November 2026: send it again from their record to replace it.",
      },
      { index: 1, personId: "P-0002", status: "done", message: "Invite queued." },
    ])
    expect(
      Object.values(h.state().invites)
        .filter((i) => i.personId === "P-0002")
        .map((i) => i.revokeReason)
    ).toEqual(["replaced", null])
  })
  it("says how long the outbox will take to send the invites, at the configured pace", async () => {
    const h = harness({ mailPerMinute: 2 })
    const created = await h.service.createPeople(master, { people: newPeople(5), allowDuplicates: [], dryRun: false })
    h.advance(45_000)
    const personIds = created.map((row) => row.personId as string)
    const preview = await h.service.sendInvites(master, { personIds, dryRun: true })
    expect(preview).toMatchObject({ queuedEmails: 5, estimatedSeconds: 15 + 2 * 60 })
    expect(preview.rows.map((row) => row.message)).toEqual(Array(5).fill("Will be invited."))
    await h.service.sendInvites(master, { personIds, dryRun: false })
    await h.service.deliverPending()
    expect(h.sendMail).toHaveBeenCalledTimes(2)
    expect(Object.values(h.state().mail).filter((m) => m.status === "pending")).toHaveLength(3)
  })
  it("doesn't send the email of an invite withdrawn or replaced before the outbox sent it", async () => {
    const h = await unlinked()
    await h.service.sendInvites(master, { personIds: ["P-0001", "P-0002", "P-0003"], dryRun: false })
    await h.service.revokeInvites(master, { personIds: ["P-0001", "P-0002"], dryRun: false })
    await h.service.sendInvite(master, { personId: "P-0003" })
    await h.service.deliverPending()
    expect(h.sendMail).toHaveBeenCalledOnce()
    const mail = Object.values(h.state().mail)
    expect(mail.map((m) => [m.personId, m.status])).toEqual([
      ["P-0001", "cancelled"],
      ["P-0002", "cancelled"],
      ["P-0003", "cancelled"],
      ["P-0003", "sent"],
    ])
    expect(h.sendMail.mock.calls[0][0].id).toBe(mail[3].id)
  })
  it("checks that an invite is still open as it claims each email, not once for the minute's batch", async () => {
    const h = await unlinked()
    await h.service.sendInvites(master, { personIds: ["P-0001", "P-0002"], dryRun: false })
    // HR withdraws the second invite while the first email is going out.
    h.sendMail.mockImplementationOnce(async () => {
      await h.service.revokeInvite(master, { personId: "P-0002" })
    })
    await h.service.deliverPending()
    expect(h.sendMail).toHaveBeenCalledOnce()
    expect(Object.values(h.state().mail).map((m) => [m.personId, m.status])).toEqual([
      ["P-0001", "sent"],
      ["P-0002", "cancelled"],
    ])
  })
  it("answers a Lead alike for a record that doesn't exist and one they may not invite to", async () => {
    const h = await unlinked()
    const lead = viewer("member", ["people:self"])
    const refused = {
      status: "failed",
      reason: "missing_permission",
      message: "Inviting needs the people:write and admin:access permissions, or leading one of the person's teams.",
    }
    const sent = await h.service.sendInvites(lead, { personIds: ["P-0099", "P-0001"], dryRun: false })
    expect(sent).toEqual({
      rows: [
        { index: 0, personId: "P-0099", ...refused },
        { index: 1, personId: "P-0001", ...refused },
      ],
      queuedEmails: 0,
      estimatedSeconds: 0,
    })
    expect(await h.service.revokeInvites(lead, { personIds: ["P-0099", "P-0001"], dryRun: false })).toEqual([
      { index: 0, personId: "P-0099", ...refused },
      { index: 1, personId: "P-0001", ...refused },
    ])
    // HR can read the register, so it is told which record doesn't exist.
    expect((await h.service.sendInvites(master, { personIds: ["P-0099"], dryRun: true })).rows[0].reason).toBe(
      "person_not_found"
    )
  })
  it("withdraws each open invite on its own, skipping records without one", async () => {
    const h = await unlinked()
    await h.service.sendInvite(master, { personId: "P-0001" })
    const lead = viewer("member", ["people:self"])
    h.auth.give("member", "it-lead")
    h.advance(DIRECTORY_TTL_MS + 1)
    await h.service.sendInvite(master, { personId: "P-0002" })
    expect(
      await h.service.revokeInvites(lead, { personIds: ["P-0002"], dryRun: false }).then((rows) => rows[0])
    ).toMatchObject({ status: "failed", reason: "missing_permission" })
    expect(await h.service.revokeInvites(master, { personIds: ["P-0001", "P-0002", "P-0003"], dryRun: false })).toEqual(
      [
        { index: 0, personId: "P-0001", status: "done", message: "Invite withdrawn." },
        { index: 1, personId: "P-0002", status: "done", message: "Invite withdrawn." },
        {
          index: 2,
          personId: "P-0003",
          status: "skipped",
          reason: "invite_not_open",
          message: "Luca Verdi has no invite to withdraw.",
        },
      ]
    )
    expect(Object.values(h.state().invites).map((i) => i.revokeReason)).toEqual(["revoked", "revoked"])
  })

  it("creates each record on its own, flagging likely duplicates of the register and of earlier rows", async () => {
    const h = await unlinked()
    const rows = await h.service.createPeople(master, {
      people: [
        profile("Sara", "Neri"),
        // The same email as Mario (P-0001), in another case.
        { ...profile("Marco", "Bruni"), contactEmail: "MARIO@example.org" },
        // Anna Bianchi, spelt otherwise.
        { ...profile("Anna", "Bianchi"), firstName: " Ànna ", contactEmail: "" },
        // Sara again, two rows on.
        { ...profile("SARA", "neri"), contactEmail: "sara.neri@example.org" },
        // Allowed: someone else with Luca's name.
        { ...profile("Luca", "Verdi"), contactEmail: "luca.verdi@example.org" },
        // A retired course: refused, without using up an ID.
        { ...profile("Paolo", "Gialli"), courseCode: 358 },
        profile("Elena", "Blu"),
      ],
      allowDuplicates: [4],
      dryRun: false,
    })
    expect(rows).toEqual([
      { index: 0, personId: "P-0004", status: "done", message: "Created as P-0004." },
      {
        index: 1,
        personId: "P-0001",
        status: "skipped",
        reason: "possible_duplicate",
        message:
          "Possibly already in People as P-0001, with the same contact email. If it's someone else, create it anyway.",
      },
      {
        index: 2,
        personId: "P-0002",
        status: "skipped",
        reason: "possible_duplicate",
        message: "Possibly already in People as P-0002, with the same name. If it's someone else, create it anyway.",
      },
      {
        index: 3,
        personId: null,
        status: "skipped",
        reason: "possible_duplicate",
        message: "Possibly the same person as row 1, with the same name. If it's someone else, create it anyway.",
      },
      { index: 4, personId: "P-0005", status: "done", message: "Created as P-0005." },
      {
        index: 5,
        personId: null,
        status: "failed",
        reason: "course_retired",
        message: "That course is no longer offered: choose a current one from the list.",
      },
      { index: 6, personId: "P-0006", status: "done", message: "Created as P-0006." },
    ])
    expect(Object.keys(h.state().persons)).toEqual(["P-0001", "P-0002", "P-0003", "P-0004", "P-0005", "P-0006"])
    expect(h.state().counters.person).toBe(6)
    expect((await h.service.getPerson(master, { id: "P-0006" })).activity.map((a) => a.text)).toEqual([
      "Created the record",
    ])
  })
  it("checks a row before flagging it as a duplicate, and names the record only to People readers", async () => {
    const h = await unlinked()
    const mario = profile()
    expect(
      await h.service.createPeople(master, {
        people: [{ ...mario, courseCode: 358 }, mario],
        allowDuplicates: [],
        dryRun: true,
      })
    ).toMatchObject([
      { status: "failed", reason: "course_retired" },
      { status: "skipped", reason: "possible_duplicate", personId: "P-0001" },
    ])
    const writer = viewer("writer", ["admin:access", "people:write"])
    expect(await h.service.createPeople(writer, { people: [mario], allowDuplicates: [], dryRun: true })).toEqual([
      {
        index: 0,
        personId: null,
        status: "skipped",
        reason: "possible_duplicate",
        message: "Possibly already in People, with the same contact email. If it's someone else, create it anyway.",
      },
    ])
  })
  it("refuses the whole call without people:write", async () => {
    const h = harness()
    await expect(
      h.service.createPeople(viewer("reader", ["admin:access", "people:read"]), {
        people: newPeople(1),
        allowDuplicates: [],
        dryRun: false,
      })
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
  })

  it("makes each person an admin on their own, skipping current admins", async () => {
    const h = await unlinked()
    await h.service.assignAdmin(master, { personId: "P-0002", since, capoId: null })
    const rows = await h.service
      .assignAdmins(master, {
        personIds: ["P-0099", "P-0002", "P-0003"],
        since,
        capoId: null,
        dryRun: false,
      })
      .then((r) => r.rows)
    expect(rows).toEqual([
      {
        index: 0,
        personId: "P-0099",
        status: "failed",
        reason: "person_not_found",
        message: "This person is no longer in People: reload the list.",
      },
      {
        index: 1,
        personId: "P-0002",
        status: "skipped",
        reason: "already_admin",
        message: "Anna Bianchi is already an admin.",
      },
      {
        index: 2,
        personId: "P-0003",
        status: "done",
        message: "Made admin: given in PoliNetwork Auth once the record is linked.",
      },
    ])
    expect(h.auth.state.calls).toEqual([])
    expect(assignmentsOf(h, "P-0003")).toMatchObject([{ kind: "admin", status: "pending", since }])
    // A caller without the permission can't learn who is an admin: the check comes first, as for one record.
    expect(
      await h.service
        .assignAdmins(viewer("reader", ["admin:access"]), {
          personIds: ["P-0002"],
          since,
          capoId: null,
          dryRun: false,
        })
        .then((r) => r.rows)
    ).toMatchObject([{ status: "failed", reason: "role_change_forbidden" }])
  })
  it("reports Auth's answer for each linked record, without failing the others", async () => {
    const h = harness()
    await h.seed()
    const { id } = await h.service.createPerson(master, profile("Sara", "Neri"))
    h.accounts.push({ sub: "sara", name: "Sara Neri", email: null })
    await h.service.linkAccount(master, { personId: id, accountId: "sara", reason: "Checked" })
    h.auth.state.refuse = (command) => (command.sub === "member" ? { status: 409, message: "Refused for Luca." } : null)
    const rows = await h.service
      .assignAdmins(master, {
        personIds: ["P-0003", id, "P-0002"],
        since,
        capoId: null,
        dryRun: false,
      })
      .then((r) => r.rows)
    expect(rows).toEqual([
      {
        index: 0,
        personId: "P-0003",
        status: "failed",
        reason: "auth_refused",
        message: "PoliNetwork Auth refused the change: Refused for Luca.",
      },
      { index: 1, personId: id, status: "done", message: "Made admin in PoliNetwork Auth." },
      { index: 2, personId: "P-0002", status: "done", message: "Made admin in PoliNetwork Auth." },
    ])
    expect([h.auth.held("member"), h.auth.held("sara"), h.auth.held("vice")]).toEqual([[], ["admin"], ["admin"]])
    // As for one record: the refused start never took effect.
    expect(assignmentsOf(h, "P-0003")).toMatchObject([{ status: "refused", endedOn: "2026-10-18" }])
  })
  it("adds each person to a team on its own, by the team's Lead or HR", async () => {
    const h = await unlinked()
    const { id } = await h.service.createPerson(master, profile("Sara", "Neri"))
    const lead = viewer("member", ["people:self"])
    h.auth.give("member", "it-lead")
    h.advance(DIRECTORY_TTL_MS + 1)
    const rows = await h.service
      .addTeamMembers(lead, {
        teamId: "it",
        since,
        members: [
          { personId: "P-0001", role: "member", fields: { github: "mario" } },
          { personId: "P-0002", role: "lead", fields: {} },
          { personId: id, role: "member", fields: { nope: "x" } },
        ],
        dryRun: false,
      })
      .then((r) => r.rows)
    expect(rows).toMatchObject([
      { personId: "P-0001", status: "done" },
      { personId: "P-0002", status: "failed", reason: "role_change_forbidden" },
      { personId: id, status: "failed", reason: "team_field_invalid" },
    ])
    // The Lead steps down in Auth, leaving IT without one.
    h.auth.take("member", "it-lead")
    h.advance(DIRECTORY_TTL_MS + 1)
    expect(
      await h.service
        .addTeamMembers(master, {
          teamId: "it",
          since,
          members: [
            { personId: "P-0001", role: "member", fields: {} },
            { personId: "P-0002", role: "lead", fields: {} },
            { personId: id, role: "lead", fields: {} },
          ],
          dryRun: false,
        })
        .then((r) => r.rows)
    ).toEqual([
      {
        index: 0,
        personId: "P-0001",
        status: "skipped",
        reason: "already_in_team",
        message: "Mario Rossi is already in IT.",
      },
      {
        index: 1,
        personId: "P-0002",
        status: "done",
        message: "Joined IT as lead: given in PoliNetwork Auth once the record is linked.",
      },
      {
        index: 2,
        personId: id,
        status: "failed",
        reason: "lead_taken",
        message: "IT already has a Lead: end that appointment first.",
      },
    ])
    expect(assignmentsOf(h, "P-0001")).toMatchObject([
      { team: "it", fields: { github: "mario" }, assignedBy: "member" },
    ])
  })

  it("writes nothing on a dry run, and returns the same rows", async () => {
    const h = harness()
    await h.seed()
    await h.store.transaction(async (u) => {
      u.state.persons["P-0003"].accountSub = null
    })
    await h.service.sendInvite(master, { personId: "P-0003" })
    const before = saved(h)
    const calls = [
      () => h.service.createPeople(master, { people: newPeople(2), allowDuplicates: [], dryRun: true }),
      () =>
        h.service
          .assignAdmins(master, { personIds: ["P-0002", "P-0003"], since, capoId: null, dryRun: true })
          .then((r) => r.rows),
      () =>
        h.service
          .addTeamMembers(master, {
            teamId: "hr",
            since,
            members: [{ personId: "P-0002", role: "member", fields: {} }],
            dryRun: true,
          })
          .then((r) => r.rows),
      () => h.service.sendInvites(master, { personIds: ["P-0002", "P-0003"], dryRun: true }),
      () => h.service.revokeInvites(master, { personIds: ["P-0003"], dryRun: true }),
    ]
    const previews = []
    for (const call of calls) previews.push(await call())
    expect(saved(h)).toEqual(before)
    expect(h.auth.state.calls).toEqual([])
    expect(previews).toMatchObject([
      [
        { personId: null, status: "done", message: "Will be created." },
        { personId: null, status: "done" },
      ],
      [
        { personId: "P-0002", status: "done", message: "Will be made admin." },
        { personId: "P-0003", status: "done" },
      ],
      [{ personId: "P-0002", status: "done", message: "Will join HR as member." }],
      {
        rows: [
          { personId: "P-0002", status: "skipped", reason: "record_linked" },
          { personId: "P-0003", status: "skipped", reason: "invite_open" },
        ],
        queuedEmails: 0,
        estimatedSeconds: 0,
      },
      [{ personId: "P-0003", status: "done", message: "Will be withdrawn." }],
    ])
    // And the real calls agree with the previews.
    const real = await h.service
      .assignAdmins(master, {
        personIds: ["P-0002", "P-0003"],
        since,
        capoId: null,
        dryRun: false,
      })
      .then((r) => r.rows)
    expect(real.map((row) => row.status)).toEqual(["done", "done"])
    expect(h.auth.held("vice")).toEqual(["admin"])
  })

  it("checks and writes a whole batch in one transaction, whatever its size", async () => {
    const h = await unlinked()
    // Auth's answer is cached afterwards, as within 15 s of any call.
    await h.service.listPeople(master)
    const transaction = vi.spyOn(h.store, "transaction")
    const counts: number[] = []
    for (const n of [1, 60]) {
      transaction.mockClear()
      const people = newPeople(n).map((p, i) => ({
        ...p,
        lastName: `${p.lastName}-${n}`,
        contactEmail: `${n}-${i}@example.org`,
      }))
      const rows = await h.service.createPeople(master, { people, allowDuplicates: [], dryRun: false })
      const personIds = rows.map((row) => row.personId as string)
      await h.service.assignAdmins(master, { personIds, since, capoId: null, dryRun: false }).then((r) => r.rows)
      await h.service.sendInvites(master, { personIds, dryRun: false })
      await h.service.revokeInvites(master, { personIds, dryRun: true })
      counts.push(transaction.mock.calls.length)
    }
    expect(counts).toEqual([4, 4])
  })
  it("reads the register once and saves Auth's answers 25 at a time, for any number of linked records", async () => {
    const h = harness()
    const transaction = vi.spyOn(h.store, "transaction")
    const counts: number[] = []
    for (const n of [1, 25, 40]) {
      const people = newPeople(n).map((p, i) => ({
        ...p,
        lastName: `${p.lastName}-${n}`,
        contactEmail: `${n}-${i}@x.org`,
      }))
      const rows = await h.service.createPeople(master, { people, allowDuplicates: [], dryRun: false })
      const personIds = rows.map((row) => row.personId as string)
      await h.store.transaction(async (u) => {
        for (const id of personIds) u.state.persons[id].accountSub = `account-${id}`
      })
      h.advance(DIRECTORY_TTL_MS + 1)
      await h.service.listPeople(master)
      // One to check and save, one to read the commands, one per 25 of Auth's answers.
      transaction.mockClear()
      const result = await h.service
        .assignAdmins(master, { personIds, since, capoId: null, dryRun: false })
        .then((r) => r.rows)
      counts.push(transaction.mock.calls.length)
      expect(result.every((row) => row.status === "done" && row.message === "Made admin in PoliNetwork Auth.")).toBe(
        true
      )
      expect(h.auth.state.calls.slice(-n).map((c) => c.sub)).toEqual(personIds.map((id) => `account-${id}`))
    }
    expect(counts).toEqual([3, 3, 4])
    expect(Object.values(h.state().assignments).every((a) => a.status === "applied")).toBe(true)
  })
  it("answers within its delivery budget, and shows the rest of the batch as the outbox delivers it", async () => {
    const h = harness({ deliveryBudgetMs: 500 })
    await h.seed()
    const change = h.auth.auth.change
    // Auth takes 600 ms a command: past the budget after the first, the second is left to the outbox.
    vi.spyOn(h.auth.auth, "change").mockImplementation(async (command) => {
      h.advance(600)
      return change(command)
    })
    const unlinkedBatch = await h.service.createPerson(master, profile("Sara", "Neri"))
    const result = await h.service.assignAdmins(master, {
      personIds: ["P-0002", "P-0003", unlinkedBatch.id],
      since,
      capoId: null,
      dryRun: false,
    })
    expect(result.rows.map((row) => row.message)).toEqual([
      "Made admin in PoliNetwork Auth.",
      "Sent to PoliNetwork Auth, which hasn't answered yet: the batch shows when it does.",
      "Made admin: given in PoliNetwork Auth once the record is linked.",
    ])
    expect(h.auth.held("vice")).toEqual(["admin"])
    expect(h.auth.held("member")).toEqual([])
    const batchId = result.batchId as string
    expect(await h.service.getBatch(master, { batchId })).toEqual({
      batchId,
      rows: [
        { personId: "P-0002", status: "done", message: "Given in PoliNetwork Auth." },
        { personId: "P-0003", status: "waiting", message: "Waiting to be sent to PoliNetwork Auth." },
      ],
    })
    await h.service.deliverPending()
    expect(h.auth.held("member")).toEqual(["admin"])
    expect((await h.service.getBatch(master, { batchId })).rows.map((row) => row.status)).toEqual(["done", "done"])
    // Only to whoever made the call, or People readers.
    for (const other of [viewer("vice", ["admin:access", "people:write"]), master])
      await expect(
        h.service.getBatch(other, { batchId: other === master ? crypto.randomUUID() : batchId })
      ).rejects.toMatchObject({ code: "NOT_FOUND", cause: { reason: "batch_not_found" } })
    // A call that sent nothing to Auth has no batch.
    const none = await h.service.assignAdmins(master, {
      personIds: [unlinkedBatch.id],
      since,
      capoId: null,
      dryRun: false,
    })
    expect(none.batchId).toBeNull()
  })
  it("takes at most 500 rows, each person once", () => {
    const ids = (n: number) => Array.from({ length: n }, (_, i) => `P-${String(i + 1).padStart(4, "0")}`)
    expect(personIdsInputSchema.safeParse({ personIds: ids(BULK_MAX) }).success).toBe(true)
    expect(personIdsInputSchema.safeParse({ personIds: ids(BULK_MAX + 1) }).success).toBe(false)
    expect(personIdsInputSchema.safeParse({ personIds: ["P-0001", "P-0001"] }).success).toBe(false)
    expect(personIdsInputSchema.safeParse({ personIds: [] }).success).toBe(false)
    expect(createPeopleInputSchema.safeParse({ people: newPeople(BULK_MAX + 1) }).success).toBe(false)
    const members = (n: number) => ids(n).map((personId) => ({ personId, role: "member" }))
    const team = { teamId: "it", since }
    expect(addTeamMembersInputSchema.safeParse({ ...team, members: members(BULK_MAX) }).success).toBe(true)
    expect(addTeamMembersInputSchema.safeParse({ ...team, members: members(BULK_MAX + 1) }).success).toBe(false)
    expect(createPeopleInputSchema.parse({ people: newPeople(1) })).toMatchObject({
      allowDuplicates: [],
      dryRun: false,
    })
  })
})
