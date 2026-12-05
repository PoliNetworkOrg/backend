import { describe, expect, it, vi } from "vitest"
import { createPersonInputSchema, myAreaSchema, personRowSchema, updatePersonInputSchema } from "@/people/contract"
import { DIRECTORY_TTL_MS } from "@/people/service"
import { harness, master, permissions, profile, viewer } from "./people-fixtures"

const since = "2026-10-01"

/**
 * P-0001 Mario (president), P-0002 Anna (vice), P-0003 Luca (member), all linked, and all admins so that the directory
 * lists them. Anna and Luca linked Telegram in Auth; the bot knows Anna under a newer username.
 */
async function linkedAdmins() {
  const h = harness()
  await h.seed()
  for (const sub of ["president", "vice", "member"]) h.auth.give(sub, "admin")
  h.auth.linkTelegram("vice", { id: "202", username: "anna_at_linking" })
  h.auth.linkTelegram("member", { id: "303", username: "luca_auth" })
  h.telegramUsers.set("202", "anna_now")
  return h
}

describe("People Telegram from the linked account", () => {
  it("takes the username from the bot's tg_users first, then from Auth", async () => {
    const h = await linkedAdmins()
    const people = await h.service.listPeople(master)
    expect(people.map((p) => [p.id, p.telegram])).toEqual([
      ["P-0001", null],
      ["P-0002", { id: "202", username: "anna_now" }],
      ["P-0003", { id: "303", username: "luca_auth" }],
    ])
    // One lookup for the accounts with Telegram linked.
    expect(h.telegramUsernames).toHaveBeenCalledWith(["202", "303"])
    expect(await h.service.getPerson(master, { id: "P-0002" })).toMatchObject({
      telegram: { id: "202", username: "anna_now" },
    })
  })
  it("has no username when the bot knows the user without one, whatever Auth saw at linking", async () => {
    const h = await linkedAdmins()
    h.telegramUsers.set("303", null)
    const record = await h.service.getPerson(master, { id: "P-0003" })
    expect(record.telegram).toEqual({ id: "303", username: null })
  })
  it("reads tg_users once People's transaction is over, for every read", async () => {
    const h = await linkedAdmins()
    await h.service.appointCapo(master, { personId: "P-0002", since, scope: "Ingegneria Informatica" })
    await h.service.setCapoOfReference(master, { personId: "P-0003", capoId: "P-0002" })
    await h.service.addTeamMember(master, { teamId: "it", personId: "P-0003", role: "member", since, fields: {} })
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    h.telegramUsernames.mockClear()
    await h.service.listPeople(master)
    await h.service.getPerson(master, { id: "P-0002" })
    await h.service.listAdmins(master)
    await h.service.listCapos(master)
    await h.service.listTeams(master)
    await h.service.getMyArea(viewer("member", ["people:self"]))
    await h.service.getCapoArea(viewer("vice", ["people:self"]))
    // The fixture fails a lookup made while the store's transaction runs, which the service would log.
    expect(error).not.toHaveBeenCalled()
    expect(h.telegramUsernames).toHaveBeenCalledTimes(7)
    error.mockRestore()
  })
  it("has no username when neither the bot nor Auth knows one", async () => {
    const h = await linkedAdmins()
    h.auth.linkTelegram("member", { id: "303", username: null })
    const record = await h.service.getPerson(master, { id: "P-0003" })
    expect(record.telegram).toEqual({ id: "303", username: null })
  })
  it("falls back to Auth's usernames when tg_users can't be read", async () => {
    const h = await linkedAdmins()
    // As drizzle fails a query: its message quotes the parameters, here People's Telegram IDs.
    const failure = new Error("Failed query: select … params: 202", { cause: new Error("connection refused") })
    h.telegramUsernames.mockRejectedValueOnce(failure)
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    const record = await h.service.getPerson(master, { id: "P-0002" })
    expect(record.telegram).toEqual({ id: "202", username: "anna_at_linking" })
    expect(error).toHaveBeenCalledWith(expect.stringContaining("tg_users"), "connection refused")
    expect(JSON.stringify(error.mock.calls)).not.toContain("202")
    error.mockRestore()
  })
  it("gives a record not linked to an account no Telegram, whatever was typed", async () => {
    const h = await linkedAdmins()
    const { id } = await h.service.createPerson(master, profile("Sara", "Neri"))
    const record = await h.service.getPerson(master, { id })
    expect(record).toMatchObject({ telegramUsername: "sara_test", telegram: null })
  })
  it("gives an account without Telegram linked none, and follows Auth when it is unlinked", async () => {
    const h = await linkedAdmins()
    expect((await h.service.getPerson(master, { id: "P-0001" })).telegram).toBeNull()
    h.auth.linkTelegram("member", null)
    h.advance(DIRECTORY_TTL_MS + 1)
    expect((await h.service.getPerson(master, { id: "P-0003" })).telegram).toBeNull()
  })
  it("reads the Telegram ID from the access snapshot for an account without a bound role", async () => {
    const h = harness()
    await h.seed()
    h.telegramUsers.set("101", "mario_now")
    // Nobody holds a bound role, so the directory lists nobody; the snapshot knows Mario's Telegram.
    const reader = viewer("president", permissions, [], { president: "101", member: "303" })
    const people = await h.service.listPeople(reader)
    expect(people.map((p) => p.telegram)).toEqual([
      { id: "101", username: "mario_now" },
      null,
      { id: "303", username: null },
    ])
  })
  it("counts an account neither Auth's directory nor the snapshot lists as not linked", async () => {
    const h = harness()
    await h.seed()
    // Luca linked Telegram in Auth, but holds no bound role yet and no permission, so neither source lists him.
    h.auth.linkTelegram("member", { id: "303", username: "luca_auth" })
    await h.service.assignAdmin(master, { personId: "P-0003", since, capoId: null })
    h.auth.take("member", "admin")
    h.advance(DIRECTORY_TTL_MS + 1)
    const people = await h.service.listPeople(master, { telegram: "not_linked" })
    expect(people.map((p) => p.id)).toEqual(["P-0001", "P-0002", "P-0003"])
  })
  it("shows a team's Lead the Telegram of its members, without people:read", async () => {
    const h = await linkedAdmins()
    h.auth.give("vice", "it-lead")
    h.auth.give("member", "it-member")
    const [team] = await h.service.listTeams(viewer("vice", ["people:self"]))
    expect(team.members.map((p) => [p.id, p.telegram])).toEqual([
      ["P-0002", { id: "202", username: "anna_now" }],
      ["P-0003", { id: "303", username: "luca_auth" }],
    ])
  })
  it("prefers the directory's answer to the snapshot's for an account it lists", async () => {
    const h = await linkedAdmins()
    h.auth.linkTelegram("member", null)
    const reader = viewer("president", permissions, [], { member: "999" })
    expect((await h.service.getPerson(reader, { id: "P-0003" })).telegram).toBeNull()
  })
  it("shows it in admins, Capo Admins, teams, the Capo area and My area", async () => {
    const h = await linkedAdmins()
    await h.service.appointCapo(master, { personId: "P-0002", since, scope: "Ingegneria Informatica" })
    await h.service.setCapoOfReference(master, { personId: "P-0003", capoId: "P-0002" })
    await h.service.addTeamMember(master, { teamId: "it", personId: "P-0002", role: "lead", since, fields: {} })
    await h.service.addTeamMember(master, { teamId: "it", personId: "P-0003", role: "member", since, fields: {} })
    // Nobody gives themselves a role: Mario joins HR in Auth.
    h.auth.give("president", "hr-member")
    h.advance(DIRECTORY_TTL_MS + 1)
    const anna = { id: "202", username: "anna_now" }
    const luca = { id: "303", username: "luca_auth" }

    const admins = await h.service.listAdmins(master)
    expect(admins.map((a) => [a.person.id, a.person.telegram])).toEqual([
      ["P-0001", null],
      ["P-0002", anna],
      ["P-0003", luca],
    ])
    expect((await h.service.listCapos(master)).map((c) => c.person.telegram)).toEqual([anna])
    const it = (await h.service.listTeams(master)).find((t) => t.id === "it")
    expect(it?.members.map((p) => [p.id, p.telegram])).toEqual([
      ["P-0002", anna],
      ["P-0003", luca],
    ])
    const area = await h.service.getCapoArea(viewer("vice", ["people:self"]))
    expect(area.admins).toMatchObject([{ id: "P-0003", telegram: luca, contactEmail: null }])

    const mine = myAreaSchema.parse(await h.service.getMyArea(viewer("member", ["people:self"])))
    if (mine.state !== "linked") throw new Error("expected a linked area")
    expect(mine.person.telegram).toEqual(luca)
    expect(mine.contacts).toEqual([
      { role: "capo", name: "Anna Bianchi", telegram: anna, team: null },
      { role: "hr", name: "Mario Rossi", telegram: null, team: "hr" },
      { role: "lead", name: "Anna Bianchi", telegram: anna, team: "it" },
    ])
    expect(mine.roster).toEqual({
      team: "it",
      members: [
        { id: "P-0002", name: "Anna Bianchi", role: "lead", telegram: anna },
        { id: "P-0003", name: "Luca Verdi", role: "member", telegram: luca },
      ],
    })
  })
  it("filters persons.list and admins.list by whether Telegram is linked", async () => {
    const h = await linkedAdmins()
    await h.service.createPerson(master, profile("Sara", "Neri"))
    const ids = (rows: { id: string }[]) => rows.map((p) => p.id)
    expect(ids(await h.service.listPeople(master, { telegram: "not_linked" }))).toEqual(["P-0001", "P-0004"])
    expect(ids(await h.service.listPeople(master, { telegram: "linked" }))).toEqual(["P-0002", "P-0003"])
    expect(ids(await h.service.listPeople(master, {}))).toHaveLength(4)
    expect(ids(await h.service.listPeople(master))).toHaveLength(4)
    const admins = await h.service.listAdmins(master, { telegram: "not_linked" })
    expect(admins.map((a) => a.person.id)).toEqual(["P-0001"])
  })
})

describe("People typed Telegram username, deprecated", () => {
  it("is optional in inputs: omitted, empty on a new record and unchanged on an update", async () => {
    const h = harness()
    const { telegramUsername: _, ...rest } = profile("Sara", "Neri")
    const { id } = await h.service.createPerson(master, createPersonInputSchema.parse(rest))
    expect(h.state().persons[id].telegramUsername).toBeNull()
    await h.service.updatePerson(master, updatePersonInputSchema.parse({ ...rest, id, telegramUsername: "@sara_n" }))
    expect(h.state().persons[id].telegramUsername).toBe("sara_n")
    await h.service.updatePerson(master, updatePersonInputSchema.parse({ ...rest, id, firstName: "Sarah" }))
    expect(h.state().persons[id]).toMatchObject({ firstName: "Sarah", telegramUsername: "sara_n" })
    await h.service.updatePerson(master, updatePersonInputSchema.parse({ ...rest, id, telegramUsername: "" }))
    expect(h.state().persons[id].telegramUsername).toBeNull()
  })
  it("is marked deprecated in the contract", () => {
    expect(personRowSchema.shape.telegramUsername.meta()).toMatchObject({ deprecated: true })
  })
})
