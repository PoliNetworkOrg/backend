import { describe, expect, it } from "vitest"
import { applyAccountMerge } from "@/people/merge"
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

  it("cancels changes still waiting to be sent for the account that no longer exists", async () => {
    const h = harness()
    await h.seed()
    await h.service.listPeople(master)
    h.auth.state.mode = "down"
    await h.service.assignAdmin(master, { personId: "P-0003", since, capoId: null })
    const [queued] = Object.values(h.state().commands)
    expect(queued).toMatchObject({ personId: "P-0003", status: "queued" })

    h.auth.state.mode = "up"
    await merge(h, "member", "vice")
    expect(h.state().commands[queued?.id as string]).toMatchObject({
      status: "refused",
      error: "Not sent: the account was merged into another in PoliNetwork Auth first",
    })
    expect(Object.values(h.state().assignments).find((a) => a.personId === "P-0003")).toMatchObject({
      status: "pending",
      commandId: null,
    })
    await h.service.createPerson(master, profile("Sara", "Neri"))
    expect(h.auth.state.calls.filter((c) => c.id === queued?.id)).toHaveLength(1)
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
