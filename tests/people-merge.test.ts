import { describe, expect, it } from "vitest"
import { applyAccountMerge } from "@/people/merge"
import { RoleChangeError } from "@/people/roles"
import { DIRECTORY_TTL_MS } from "@/people/service"
import { harness, master, permissions, profile, viewer } from "./people-fixtures"

const since = "2026-10-01"
const at = { date: "2026-10-18", now: new Date("2026-10-18T10:00:00Z") }
const current = (h: ReturnType<typeof harness>, personId: string) =>
  Object.values(h.state().assignments)
    .filter((a) => a.personId === personId && !a.endedOn)
    .map((a) => [a.kind, a.status, a.assignedBy])

/** Merges `from` into `into` in the fake Auth, then tells People, as the account-merged event does. */
async function merge(h: ReturnType<typeof harness>, from: string, into: string) {
  h.auth.merge(from, into)
  return h.store.transaction(async (u) => applyAccountMerge(u, { from, into }, at))
}

describe("An account merge in PoliNetwork Auth", () => {
  it("moves the only linked record to the account it was merged into, and keeps its roles", async () => {
    const h = harness()
    await h.seed()
    await h.service.assignAdmin(master, { personId: "P-0003", since, capoId: null })
    // Read before the merge, and still cached afterwards: it lists `member` with the admin role.
    await h.service.listPeople(master)
    expect(await merge(h, "member", "luca-google")).toEqual(["P-0003"])

    await h.service.listPeople(master)
    expect(h.state().persons["P-0003"]?.accountSub).toBe("luca-google")
    expect(Object.keys(h.state().persons)).toEqual(["P-0001", "P-0002", "P-0003"])
    expect(current(h, "P-0003")).toEqual([["admin", "applied", "president"]])

    h.advance(DIRECTORY_TTL_MS + 1)
    const rows = await h.service.listPeople(master)
    expect(rows.find((p) => p.id === "P-0003")?.account).toMatchObject({ status: "linked", sub: "luca-google" })
    expect(current(h, "P-0003")).toEqual([["admin", "applied", "president"]])
    const record = await h.service.getPerson(master, { id: "P-0003" })
    expect(record.activity[0]).toMatchObject({
      actor: "system",
      text: "Account merged in PoliNetwork Auth: member became part of luca-google",
    })
    expect(record.needsAttention).toBeNull()
  })

  it("keeps the record of the account merged into, and flags the other for HR without telling Auth", async () => {
    const h = harness()
    await h.seed()
    await h.service.assignAdmin(master, { personId: "P-0003", since, capoId: null })
    await h.service.addTeamMember(master, { teamId: "it", personId: "P-0002", role: "member", since, fields: {} })
    const calls = h.auth.state.calls.length
    expect(await merge(h, "member", "vice")).toEqual(["P-0002", "P-0003"])

    const flagged = h.state().persons["P-0003"]
    expect(flagged).toMatchObject({ accountSub: null, linkedAt: null, linkMethod: null })
    expect(flagged?.needsAttention).toContain("P-0002 (Anna Bianchi)")
    expect(current(h, "P-0003")).toEqual([["admin", "pending", "president"]])
    expect(await h.service.listAttention(master)).toEqual([
      { person: { id: "P-0003", name: "Luca Verdi" }, reason: flagged?.needsAttention },
    ])

    h.advance(DIRECTORY_TTL_MS + 1)
    const rows = await h.service.listPeople(master)
    expect(rows.map((p) => p.id)).toEqual(["P-0001", "P-0002", "P-0003"])
    expect(rows.find((p) => p.id === "P-0003")?.account).toEqual({ status: "none" })
    // Auth moved the admin role to `vice`: its record shows it from the next read.
    expect(current(h, "P-0002")).toEqual([
      ["team", "applied", "president"],
      ["admin", "applied", "auth"],
    ])
    expect(h.auth.state.calls).toHaveLength(calls)
    expect(h.auth.held("vice")).toEqual(["admin", "it-member"])
    expect((await h.service.getPerson(master, { id: "P-0002" })).activity.map((a) => a.text)).toContain(
      "Account merged in PoliNetwork Auth: member became part of vice, which was linked to P-0003: merge that record into this one"
    )
  })

  it("lets HR dismiss the flag, and clears it when the record is linked again", async () => {
    const h = harness()
    await h.seed()
    await merge(h, "member", "vice")
    await expect(
      h.service.dismissAttention(viewer("reader", ["admin:access", "people:read"]), {
        personId: "P-0003",
        reason: "Checked",
      })
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    await h.service.dismissAttention(master, { personId: "P-0003", reason: "Duplicate, kept for now" })
    expect(await h.service.listAttention(master)).toEqual([])
    expect((await h.service.getPerson(master, { id: "P-0003" })).activity[0]?.text).toBe(
      "Dismissed the attention flag: Duplicate, kept for now"
    )
    await expect(h.service.dismissAttention(master, { personId: "P-0003", reason: "Again" })).rejects.toMatchObject({
      code: "CONFLICT",
      cause: { reason: "record_not_flagged" },
    })

    await merge(h, "president", "vice")
    expect(h.state().persons["P-0001"]?.needsAttention).not.toBeNull()
    h.accounts.push({ sub: "mario-new", name: "Mario Rossi", email: null })
    await h.service.linkAccount(viewer("vice", permissions), {
      personId: "P-0001",
      accountId: "mario-new",
      reason: "Their new account",
    })
    expect(h.state().persons["P-0001"]).toMatchObject({ accountSub: "mario-new", needsAttention: null })
  })

  it("folds an automatic record into the other record of the same person, whichever was merged", async () => {
    const h = harness()
    await h.seed()
    h.auth.give("luca-google", "it-member", "Luca Verdi", "2026-09-01")
    await h.service.listPeople(master)
    expect(h.state().persons["P-0004"]).toMatchObject({ accountSub: "luca-google", createdBy: "auth" })

    expect(await merge(h, "luca-google", "member")).toEqual(["P-0003", "P-0004"])
    expect(Object.keys(h.state().persons)).toEqual(["P-0001", "P-0002", "P-0003"])
    expect(h.state().persons["P-0003"]).toMatchObject({ accountSub: "member", needsAttention: null })
    expect(current(h, "P-0003")).toEqual([["team", "applied", "auth"]])
    expect(h.history().map((a) => a.text)).toContain(
      "Absorbed P-0004, created for the account's roles in PoliNetwork Auth"
    )

    // The other way round: the person's record follows them to the account with the automatic record.
    h.auth.give("anna-aps", "admin", "Anna Bianchi")
    h.advance(DIRECTORY_TTL_MS + 1)
    await h.service.listPeople(master)
    expect(h.state().persons["P-0005"]).toMatchObject({ accountSub: "anna-aps", createdBy: "auth" })
    expect(await merge(h, "vice", "anna-aps")).toEqual(["P-0002", "P-0005"])
    expect(h.state().persons["P-0002"]).toMatchObject({ accountSub: "anna-aps", needsAttention: null })
    expect(h.state().persons["P-0005"]).toBeUndefined()
    expect(current(h, "P-0002")).toEqual([["admin", "applied", "auth"]])
  })

  it("drops a change still on its way for a role the folded automatic record held, even when Auth refuses it", async () => {
    const h = harness()
    await h.seed()
    h.auth.state.before = () => {
      throw new RoleChangeError(503, "PoliNetwork Auth could not be reached")
    }
    await h.service.addTeamMember(master, { teamId: "it", personId: "P-0003", role: "member", since, fields: {} })
    h.auth.state.before = null
    h.auth.give("luca-google", "it-member", "Luca Verdi", "2026-09-01")
    h.advance(DIRECTORY_TTL_MS + 1)
    await h.service.listPeople(master)
    expect(h.state().persons["P-0004"]).toMatchObject({ accountSub: "luca-google", createdBy: "auth" })

    expect(await merge(h, "luca-google", "member")).toEqual(["P-0003", "P-0004"])
    expect(current(h, "P-0003")).toEqual([["team", "applied", "auth"]])
    h.auth.state.before = () => {
      throw new RoleChangeError(403, "Not allowed")
    }
    await h.service.deliverPending()
    // The refusal doesn't bring back the assignment the fold ended: the record holds the role once.
    expect(current(h, "P-0003")).toEqual([["team", "applied", "auth"]])
  })

  it("still sends HR's changes queued for the merged account, which Auth applies to the account it became", async () => {
    // Auth answers directory reads but not role changes, so changes stay queued.
    const unanswered = (h: ReturnType<typeof harness>) => {
      h.auth.state.before = () => {
        throw new RoleChangeError(503, "PoliNetwork Auth could not be reached")
      }
    }
    const ended = harness()
    await ended.seed()
    await ended.service.assignAdmin(master, { personId: "P-0003", since, capoId: null })
    unanswered(ended)
    await ended.service.endAdmin(master, { personId: "P-0003", reason: "Left" })
    ended.auth.state.before = null
    await merge(ended, "member", "vice")
    await ended.service.deliverPending()
    // Auth resolves the old subject: the role is taken back from `vice`.
    expect(ended.auth.held("vice")).toEqual([])
    expect(Object.values(ended.state().assignments).map((a) => [a.endedOn, a.status, a.commandId])).toEqual([
      ["2026-10-18", "applied", null],
    ])

    const started = harness()
    await started.seed()
    unanswered(started)
    await started.service.addTeamMember(master, { teamId: "it", personId: "P-0003", role: "member", since, fields: {} })
    started.auth.state.before = null
    await merge(started, "member", "vice")
    expect(current(started, "P-0003")).toEqual([["team", "sent", "president"]])
    // Auth's answer is for the account the record had: linking another before it arrives would confirm it there.
    started.accounts.push({ sub: "luca-new", name: "Luca Verdi", email: null })
    await expect(
      started.service.linkAccount(master, { personId: "P-0003", accountId: "luca-new", reason: "Their new account" })
    ).rejects.toMatchObject({ code: "CONFLICT", cause: { reason: "auth_pending" } })
    await started.service.deliverPending()
    expect(started.auth.held("vice")).toEqual(["it-member"])
    // The record is unlinked: its role waits for the next link, while the record of `vice` shows it from Auth.
    expect(current(started, "P-0003")).toEqual([["team", "pending", "president"]])
  })

  it("keeps a role whose end Auth refused after the merge unlinked the record pending for the next link", async () => {
    const h = harness()
    await h.seed()
    await h.service.assignAdmin(master, { personId: "P-0003", since, capoId: null })
    h.auth.state.before = () => {
      throw new RoleChangeError(503, "PoliNetwork Auth could not be reached")
    }
    await h.service.endAdmin(master, { personId: "P-0003", reason: "Left" })
    h.auth.state.before = null
    await merge(h, "member", "vice")
    // While the end waits, the record takes no new admin role: a refusal would leave it holding two.
    await expect(h.service.assignAdmin(master, { personId: "P-0003", since, capoId: null })).rejects.toMatchObject({
      code: "CONFLICT",
      cause: { reason: "auth_pending" },
    })
    h.auth.state.before = () => {
      throw new RoleChangeError(403, "Not allowed")
    }
    await h.service.deliverPending()
    expect(current(h, "P-0003")).toEqual([["admin", "pending", "president"]])
  })

  it("records an unlink the merge cancelled while it was on its way, which Auth applied anyway", async () => {
    const h = harness()
    await h.seed()
    await h.service.assignAdmin(master, { personId: "P-0003", since, capoId: null })
    let merged: Promise<unknown> = Promise.resolve()
    // The merge happens in Auth, and reaches People, while Auth is still applying the unlink.
    h.auth.state.before = (command) => {
      h.auth.state.before = null
      h.auth.merge("member", "vice")
      merged = h.store.transaction(async (u) => applyAccountMerge(u, { from: "member", into: "vice" }, at))
      expect(command.sub).toBe("member")
    }
    await h.service.unlinkAccount(master, { personId: "P-0003", reason: "Wrong person" })
    await merged
    const [unlink] = Object.values(h.state().commands).filter((c) => c.purpose === "unlink")
    expect(unlink).toMatchObject({ status: "applied", error: null })
    // Auth took the role back from `vice`; the record keeps it pending for its next link, as after any unlink.
    expect(h.auth.held("vice")).toEqual([])
    expect(current(h, "P-0003")).toEqual([["admin", "pending", "president"]])
    expect(h.state().persons["P-0003"]?.accountSub).toBeNull()
    expect((await h.service.getPerson(master, { id: "P-0003" })).activity[0]?.text).toContain(
      "PoliNetwork Auth applied the unlink before the merge could cancel it"
    )
  })

  it("cancels an unlink still waiting to be sent, since the merge unlinked the record", async () => {
    const h = harness()
    await h.seed()
    await h.service.assignAdmin(master, { personId: "P-0003", since, capoId: null })
    h.auth.state.before = () => {
      throw new RoleChangeError(503, "PoliNetwork Auth could not be reached")
    }
    await h.service.unlinkAccount(master, { personId: "P-0003", reason: "Wrong person" })
    h.auth.state.before = null
    const [queued] = Object.values(h.state().commands).filter((c) => c.status === "queued")
    expect(queued).toMatchObject({ purpose: "unlink" })

    await merge(h, "member", "vice")
    expect(h.state().commands[queued?.id as string]).toMatchObject({
      status: "refused",
      error: "Not sent: the merge in PoliNetwork Auth already unlinked the record",
    })
    expect(current(h, "P-0003")).toEqual([["admin", "pending", "president"]])
    await h.service.deliverPending()
    expect(h.auth.state.calls.filter((c) => c.id === queued?.id)).toHaveLength(1)
    expect(h.auth.held("vice")).toEqual(["admin"])
  })

  it("applies a merge the directory lists before the event arrives, keeping the record's roles and data", async () => {
    const h = harness()
    h.auth.state.listMerges = true
    await h.seed()
    await h.service.assignAdmin(master, { personId: "P-0003", since, capoId: null })
    await h.service.addTeamMember(master, {
      teamId: "it",
      personId: "P-0003",
      role: "member",
      since,
      fields: { github: "luca" },
    })
    h.auth.merge("member", "luca-google")
    h.advance(DIRECTORY_TTL_MS + 1)
    await h.service.listPeople(master)

    expect(Object.keys(h.state().persons)).toEqual(["P-0001", "P-0002", "P-0003"])
    expect(h.state().persons["P-0003"]?.accountSub).toBe("luca-google")
    expect(
      Object.values(h.state().assignments).map((a) => [a.kind, a.endedOn, a.status, a.assignedBy, a.fields])
    ).toEqual([
      ["admin", null, "applied", "president", {}],
      ["team", null, "applied", "president", { github: "luca" }],
    ])
    // The event, arriving afterwards, finds nothing left to do; later reads change nothing either.
    expect(
      await h.store.transaction(async (u) => applyAccountMerge(u, { from: "member", into: "luca-google" }, at))
    ).toEqual([])
    h.advance(DIRECTORY_TTL_MS + 1)
    await h.service.listPeople(master)
    expect(h.history().filter((a) => a.text.startsWith("Account merged"))).toHaveLength(1)
  })

  it("has whoever sends the invite act for roles given in Auth to a record a merge unlinked", async () => {
    const h = harness()
    await h.seed()
    h.auth.give("member", "it-member", "Luca Verdi")
    h.advance(DIRECTORY_TTL_MS + 1)
    await h.service.listPeople(master)
    await merge(h, "member", "vice")
    expect(current(h, "P-0003")).toEqual([["team", "pending", "auth"]])

    await h.service.updatePerson(master, { id: "P-0003", ...profile("Luca", "Verdi") })
    await h.service.sendInvite(viewer("vice", permissions), { personId: "P-0003" })
    const token =
      Object.values(h.state().mail)
        .at(-1)
        ?.text.match(/invite\?token=([A-Za-z0-9_-]{43})/)?.[1] ?? ""
    await h.service.acceptInvite(viewer("luca-new", ["people:self"]), { token })
    expect(h.auth.state.calls.at(-1)).toMatchObject({ actor: "vice", sub: "luca-new" })
    expect(h.state().persons["P-0003"]).toMatchObject({ accountSub: "luca-new", needsAttention: null })
  })

  it("changes nothing when the same merge is applied again, or when neither account is linked", async () => {
    const h = harness()
    await h.seed()
    await h.service.assignAdmin(master, { personId: "P-0003", since, capoId: null })
    await merge(h, "member", "vice")
    const { counters: _, ...before } = h.state()
    expect(await merge(h, "member", "vice")).toEqual([])
    const { counters: __, ...after } = h.state()
    expect(after).toEqual(before)
    expect(await merge(h, "stranger", "president")).toEqual([])
  })
})
