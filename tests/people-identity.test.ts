import { describe, expect, it, vi } from "vitest"
import { myAreaSchema, personDetailSchema } from "@/people/contract"
import { applyAccountMerge } from "@/people/merge"
import { harness, permissions, profile, viewer } from "./people-fixtures"
import { registerInput, harness as sociHarness } from "./soci-fixtures"

/** HR with every People permission, plus the Direttivo's `soci:read`. */
const withSoci = [...permissions, "soci:read"]

/**
 * P-0001 Mario (president), P-0002 Anna (vice), P-0003 Luca (member), all linked, and the Libro Soci with Alan
 * Turing's PoliNetwork APS account (`mock-member-alan`) registered as socio 1002. Luca's account has that PoliNetwork
 * APS account linked in Auth, so Luca is the socio; Anna signed in with Google only; Mario has another PoliNetwork APS
 * account, which isn't in the register.
 */
async function setup() {
  const soci = sociHarness()
  await soci.service.register("direttivo", registerInput("mock-member-alan"))
  const h = harness({ socios: (ids) => soci.service.byAccounts(ids) })
  await h.seed()
  const objectIds = { member: "mock-member-alan", president: "mock-member-ada" }
  const as = (sub: string, granted: string[], telegram: Record<string, string> = {}) =>
    viewer(sub, granted, [], telegram, objectIds)
  return { h, soci, as }
}

describe("People identity: the account linked to a record", () => {
  it("shows a socio linked through PoliNetwork APS, with their socio record", async () => {
    const { h, as } = await setup()
    const person = personDetailSchema.parse(
      await h.service.getPerson(as("president", withSoci, { member: "303" }), { id: "P-0003" })
    )
    expect(person.identity).toEqual({
      // Luca holds no bound role, so Auth's account search names him.
      name: "Luca Verdi",
      email: "luca@example.org",
      telegram: { id: "303", username: null },
      microsoft365Linked: true,
    })
    expect(person.socio).toEqual({
      number: 1002,
      status: "active",
      endReason: null,
      admittedOn: "2025-03-14",
      endedOn: null,
      currentFee: null,
    })
  })
  it("shows a Google-only account as not linked to PoliNetwork APS, and not a socio", async () => {
    const { h, as } = await setup()
    const person = await h.service.getPerson(as("president", withSoci), { id: "P-0002" })
    expect(person.identity).toMatchObject({ name: "Anna Bianchi", microsoft365Linked: false, telegram: null })
    expect(person.socio).toBeNull()
  })
  it("shows a PoliNetwork APS account without a register entry as not a socio", async () => {
    const { h, as } = await setup()
    const person = await h.service.getPerson(as("president", withSoci), { id: "P-0001" })
    expect(person.identity?.microsoft365Linked).toBe(true)
    expect(person.socio).toBeNull()
  })
  it("has no identity and no socio for a record not linked to an account", async () => {
    const { h, as } = await setup()
    const hr = as("president", withSoci)
    const { id } = await h.service.createPerson(hr, profile("Sara", "Neri"))
    const person = await h.service.getPerson(hr, { id })
    expect(person.identity).toBeNull()
    expect(person.socio).toBeNull()
  })
  it("leaves the socio out, not null, for a viewer without soci:read", async () => {
    const { h, as } = await setup()
    const person = await h.service.getPerson(as("president", permissions), { id: "P-0003" })
    expect(person.identity?.microsoft365Linked).toBe(true)
    expect(person).not.toHaveProperty("socio")
    const { id } = await h.service.createPerson(as("president", permissions), profile("Sara", "Neri"))
    const unlinked = await h.service.getPerson(as("president", permissions), { id })
    expect(unlinked.identity).toBeNull()
    expect(unlinked).not.toHaveProperty("socio")
  })
  it("refuses persons.get to a viewer with soci:read but not people:read", async () => {
    const { h, as } = await setup()
    await expect(
      h.service.getPerson(as("president", ["admin:access", "soci:read"]), { id: "P-0003" })
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
  })
  it("takes the name from the role directory first, and says whether Auth verified it", async () => {
    const { h, as } = await setup()
    h.auth.give("member", "admin", "Luca Verdi (Auth)")
    h.accounts[2] = { ...h.accounts[2], name: "Luca Search", nameVerified: false }
    const hr = as("president", withSoci)
    // The role directory lists Luca, without saying whether his name is verified.
    expect((await h.service.getPerson(hr, { id: "P-0003" })).identity).toMatchObject({ name: "Luca Verdi (Auth)" })
    expect((await h.service.getPerson(hr, { id: "P-0003" })).identity).not.toHaveProperty("nameVerified")
    // Anna holds no bound role: the account search names her, and says her name is self-declared.
    h.accounts[1] = { ...h.accounts[1], nameVerified: false }
    expect((await h.service.getPerson(hr, { id: "P-0002" })).identity).toMatchObject({
      name: "Anna Bianchi",
      nameVerified: false,
    })
  })
  it("still shows the record when Auth's account search can't be read", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    const soci = sociHarness()
    const h = harness({
      socios: (ids) => soci.service.byAccounts(ids),
      directory: async () => {
        throw new Error("Auth is down")
      },
    })
    await h.seed()
    const person = await h.service.getPerson(viewer("president", withSoci), { id: "P-0002" })
    expect(person.identity).toEqual({ name: null, email: null, telegram: null, microsoft365Linked: false })
    expect(error).toHaveBeenCalled()
    error.mockRestore()
  })
  it("shows an ended socio with their end reason", async () => {
    const { h, soci, as } = await setup()
    Object.assign(soci.rows[0], { endedOn: "2026-10-31", endReason: "resigned" })
    const person = await h.service.getPerson(as("president", withSoci), { id: "P-0003" })
    expect(person.socio).toMatchObject({ number: 1002, status: "ended", endReason: "resigned", endedOn: "2026-10-31" })
  })
  it("shows this fee year's fee", async () => {
    const soci = sociHarness()
    // Admitted in this fee year (2026/27), so its fee is recorded as paid at admission.
    await soci.service.register("direttivo", registerInput("mock-member-alan", { admittedOn: "2026-11-01" }))
    const h = harness({ socios: (ids) => soci.service.byAccounts(ids) })
    await h.seed()
    const hr = viewer("president", withSoci, [], {}, { member: "mock-member-alan" })
    const person = await h.service.getPerson(hr, { id: "P-0003" })
    expect(person.socio?.currentFee).toEqual({ year: 2026, label: "2026/27", status: "paid" })
  })
})

describe("People lists: the socio's member number", () => {
  it("adds socioNumber to persons.list and admins.list for a viewer with soci:read", async () => {
    const { h, as } = await setup()
    for (const sub of ["president", "vice", "member"]) h.auth.give(sub, "admin")
    const hr = as("president", withSoci)
    const people = await h.service.listPeople(hr)
    expect(people.map((p) => [p.id, p.socioNumber])).toEqual([
      ["P-0001", null],
      ["P-0002", null],
      ["P-0003", 1002],
    ])
    const admins = await h.service.listAdmins(hr)
    expect(admins.map((a) => [a.person.id, a.person.socioNumber])).toEqual([
      ["P-0001", null],
      ["P-0002", null],
      ["P-0003", 1002],
    ])
  })
  it("leaves socioNumber out for a viewer without soci:read", async () => {
    const { h, as } = await setup()
    h.auth.give("member", "admin")
    const hr = as("president", permissions)
    for (const p of await h.service.listPeople(hr)) expect(p).not.toHaveProperty("socioNumber")
    for (const a of await h.service.listAdmins(hr)) expect(a.person).not.toHaveProperty("socioNumber")
  })
  it("doesn't read the register when no listed account has PoliNetwork APS linked", async () => {
    const socios = vi.fn(async () => new Map())
    const h = harness({ socios })
    await h.seed()
    const people = await h.service.listPeople(viewer("president", withSoci))
    expect(people.map((p) => p.socioNumber)).toEqual([null, null, null])
    expect(socios).not.toHaveBeenCalled()
  })
})

describe("People when the Libro Soci can't be read", () => {
  it("leaves the socio out instead of saying the person isn't one, and still serves the rest", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    const h = harness({
      socios: async () => {
        throw new Error("soci_members is unreachable")
      },
    })
    await h.seed()
    const objectIds = { member: "mock-member-alan" }
    const hr = viewer("president", withSoci, [], {}, objectIds)
    const person = await h.service.getPerson(hr, { id: "P-0003" })
    expect(person.identity?.microsoft365Linked).toBe(true)
    expect(person).not.toHaveProperty("socio")
    for (const p of await h.service.listPeople(hr)) expect(p).not.toHaveProperty("socioNumber")
    const area = await h.service.getMyArea(viewer("member", ["people:self"], [], {}, objectIds))
    expect(area.identity).toEqual({ telegramLinked: false, microsoft365Linked: true, socio: null })
    expect(error).toHaveBeenCalledWith(expect.stringContaining("Libro Soci"), expect.any(Error))
    error.mockRestore()
  })
})

describe("People me.get: the signed-in account's identity", () => {
  it("says whether Telegram and PoliNetwork APS are linked, and whether the account is a socio", async () => {
    const { h, as } = await setup()
    const luca = myAreaSchema.parse(await h.service.getMyArea(as("member", ["people:self"], { member: "303" })))
    expect(luca.identity).toEqual({ telegramLinked: true, microsoft365Linked: true, socio: true })
    const anna = await h.service.getMyArea(as("vice", ["people:self"]))
    expect(anna.identity).toEqual({ telegramLinked: false, microsoft365Linked: false, socio: false })
    const mario = await h.service.getMyArea(as("president", ["people:self"]))
    expect(mario.identity).toEqual({ telegramLinked: false, microsoft365Linked: true, socio: false })
  })
  it("says so for a socio without a People record too", async () => {
    const soci = sociHarness()
    await soci.service.register("direttivo", registerInput("mock-member-alan"))
    const h = harness({ socios: (ids) => soci.service.byAccounts(ids) })
    const area = await h.service.getMyArea(viewer("alan", ["people:self"], [], {}, { alan: "mock-member-alan" }))
    expect(area).toEqual({
      state: "none",
      identity: { telegramLinked: false, microsoft365Linked: true, socio: true },
      checklist: { notSocio: false, passkeyDismissed: false, doneSince: null },
    })
  })
})

describe("People me.updateChecklist: My area's setup checklist, per account", () => {
  it("keeps each choice for the account, with or without a record, and the first time it was all done", async () => {
    const h = harness()
    await h.seed()
    const luca = viewer("member", ["people:self"])
    const alan = viewer("alan", ["people:self"])
    expect((await h.service.getMyArea(luca)).checklist).toEqual({
      notSocio: false,
      passkeyDismissed: false,
      doneSince: null,
    })
    await h.service.updateMyChecklist(luca, { notSocio: true })
    await h.service.updateMyChecklist(luca, { passkeyDismissed: true, done: true })
    h.advance(2 * 24 * 3600_000)
    expect(await h.service.updateMyChecklist(luca, { done: true })).toMatchObject({
      checklist: { notSocio: true, passkeyDismissed: true, doneSince: "2026-10-18T10:00:00.000Z" },
      changed: false,
    })
    expect(myAreaSchema.parse(await h.service.getMyArea(luca))).toMatchObject({
      state: "linked",
      checklist: { notSocio: true, passkeyDismissed: true, doneSince: "2026-10-18T10:00:00.000Z" },
    })
    await h.service.updateMyChecklist(luca, { notSocio: false, done: false })
    expect((await h.service.getMyArea(luca)).checklist).toEqual({
      notSocio: false,
      passkeyDismissed: true,
      doneSince: null,
    })
    // Without a record: kept all the same, and nobody else's.
    await h.service.updateMyChecklist(alan, { passkeyDismissed: true })
    expect(await h.service.getMyArea(alan)).toMatchObject({ state: "none", checklist: { passkeyDismissed: true } })
    expect((await h.service.getMyArea(viewer("vice", ["people:self"]))).checklist.passkeyDismissed).toBe(false)
  })
  it("needs people:self", async () => {
    const h = harness()
    await expect(h.service.updateMyChecklist(viewer("member", []), { notSocio: true })).rejects.toMatchObject({
      code: "FORBIDDEN",
    })
  })
  it("follows an account merge, keeping what either account dismissed", async () => {
    const h = harness()
    await h.seed()
    await h.service.updateMyChecklist(viewer("member", ["people:self"]), { notSocio: true, done: true })
    await h.service.updateMyChecklist(viewer("vice", ["people:self"]), { passkeyDismissed: true })
    await h.store.transaction(async (u) =>
      applyAccountMerge(
        u,
        { from: "member", into: "vice" },
        { date: "2026-12-02", now: new Date("2026-12-02T10:00:00Z") }
      )
    )
    expect(h.state().checklists).toEqual({
      vice: {
        id: "vice",
        notSocio: true,
        passkeyDismissed: true,
        doneSince: null,
        updatedAt: "2026-12-02T10:00:00.000Z",
      },
    })
  })
  it("saves a choice made by an account merged meanwhile on the account it became", async () => {
    const h = harness()
    await h.seed()
    // The merge committed while the choice waited for People's lock.
    h.mergedSubjects.set("member", "vice")
    await h.service.updateMyChecklist(viewer("member", ["people:self"]), { notSocio: true })
    expect(Object.keys(h.state().checklists)).toEqual(["vice"])
    expect(h.state().checklists.vice).toMatchObject({ notSocio: true, passkeyDismissed: false })
  })
})

describe("People volunteerOf: the record of a socio, for Soci", () => {
  it("finds the record linked to the account with that PoliNetwork APS account, with its current roles", async () => {
    const { h, as } = await setup()
    const hr = as("president", withSoci)
    await h.service.assignAdmin(hr, { personId: "P-0003", since: "2026-10-01", capoId: null })
    await h.service.addTeamMember(hr, {
      teamId: "it",
      personId: "P-0003",
      role: "member",
      since: "2026-10-01",
      fields: {},
    })
    const objectIds: Record<string, string> = { member: "mock-member-alan" }
    expect(await h.service.volunteerOf("mock-member-alan", (sub) => objectIds[sub] ?? null)).toEqual({
      id: "P-0003",
      name: "Luca Verdi",
      roles: [
        { kind: "admin", team: null, teamRole: null, capoScope: null },
        { kind: "team", team: "it", teamRole: "member", capoScope: null },
      ],
    })
    await h.service.endAdmin(hr, { personId: "P-0003", reason: "Stepped down" })
    expect((await h.service.volunteerOf("mock-member-alan", (sub) => objectIds[sub] ?? null))?.roles).toEqual([
      { kind: "team", team: "it", teamRole: "member", capoScope: null },
    ])
    expect(await h.service.volunteerOf("mock-member-grace", (sub) => objectIds[sub] ?? null)).toBeNull()
  })
})
