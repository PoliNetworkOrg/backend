import { randomUUID } from "node:crypto"
import type { Actor } from "@polinetwork/auth-kit"
import { beforeAll, describe, expect, it, vi } from "vitest"
import type { Contact, PublicContact } from "@/associations/contract"
import { mergeAccountInto } from "@/associations/merge"
import type { Viewer } from "@/associations/service"
import type { Context } from "@/trpc"
import { harness, outsider, owner, partner, profile, staff, stranger } from "./associations-fixture"

const audited: unknown[] = []
vi.mock("@/audit/store", () => ({ writeAuditEvent: async (event: unknown) => audited.push(event) }))

Object.assign(process.env, {
  NODE_ENV: "test",
  ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  DB_HOST: "localhost",
  DB_USER: "postgres",
  DB_PASS: "postgres",
  DB_NAME: "test",
})
let makeRouter: typeof import("@/associations/router").createAssociationRouter
beforeAll(async () => {
  ;({ createAssociationRouter: makeRouter } = await import("@/associations/router"))
})

type Harness = ReturnType<typeof harness>
/** Personal data that must never leave the record: see `secrets`. */
const contact = <V extends Contact["visibility"]>(visibility: V, patch: Partial<Contact> = {}) =>
  ({
    id: randomUUID(),
    function: "events",
    label: `Ufficio ${visibility}`,
    email: `${visibility}@private.example.org`,
    name: `Nome ${visibility}`,
    phone: "+39 333 0000000",
    linkedSub: null,
    ...patch,
    visibility,
  }) satisfies Contact as Contact & { visibility: V }
const secrets = ["private.example.org", "Nome ", "333 0000000"]
const save = (h: Harness, id: string, contacts: Contact[], v: Viewer = owner) =>
  h.command(v, id, { action: "contacts", contacts })
const openProposal = (h: Harness, id: string) => h.rows.get(id)!.requests.find((q) => q.kind === "content")!
async function approve(h: Harness, id: string, decision: "approve" | "reject" = "approve") {
  const requestId = h.rows
    .get(id)!
    .requests.findLast((q) => q.kind === "content" && ["draft", "changes"].includes(q.status))!.id
  await h.command(owner, id, { action: "submit", requestId })
  await h.command(staff, id, { action: "review", requestId, decision, reason: "Checked" })
}
const addPartner = (h: Harness, id: string, role: "responsible" | "collaborator" = "collaborator") =>
  h.command(staff, id, { action: "add", email: partner.email!, role, reason: "Known" })
const seen = async (h: Harness, v: Viewer, id: string) =>
  (await h.service.directory(v)).find((a) => a.id === id)!.contacts.map((c) => c.visibility)

describe("Contacts by visibility", () => {
  it("shows each viewer of the directory exactly the contacts they may see", async () => {
    const h = harness()
    const id = await h.registered()
    const other = await h.registered()
    // `partner` represents another active association, `stranger` a suspended one; `outsider` represents nothing.
    await addPartner(h, other)
    const suspended = await h.registered()
    await h.command(staff, suspended, { action: "add", email: stranger.email!, role: "responsible", reason: "Known" })
    await h.command(staff, suspended, { action: "status", status: "suspended", hide: false, reason: "Check" })
    const contacts = [contact("public"), contact("associations"), contact("polinetwork")]
    await save(h, id, contacts)
    // Not published yet: nobody finds the public one in the directory, not even its own representatives.
    expect(await seen(h, outsider, id)).toEqual([])
    expect(await seen(h, owner, id)).toEqual(["associations", "polinetwork"])
    await approve(h, id)
    expect(await seen(h, outsider, id)).toEqual(["public"])
    expect(await seen(h, stranger, id)).toEqual(["public"])
    expect(await seen(h, partner, id)).toEqual(["public", "associations"])
    expect(await seen(h, owner, id)).toEqual(["public", "associations", "polinetwork"])
    expect(await seen(h, staff, id)).toEqual(["public", "associations", "polinetwork"])
    // Revoked, a representative of another association goes back to the public ones.
    await h.command(staff, other, { action: "revoke", sub: partner.sub, reason: "Removed" })
    expect(await seen(h, partner, id)).toEqual(["public"])
  })

  it("keeps the published contacts until the proposal is approved, and leaves them when it is rejected", async () => {
    const h = harness()
    const id = await h.registered()
    const first = contact("public", { label: "Presidenza" })
    await save(h, id, [first])
    expect(h.rows.get(id)!.published?.contacts ?? []).toEqual([])
    await approve(h, id)
    expect(h.rows.get(id)!.published?.contacts).toEqual([first])
    const changed = { ...first, email: "nuova@private.example.org" }
    await save(h, id, [changed])
    expect((await h.service.get(owner, id)).contacts).toEqual([{ ...changed, stale: false }])
    expect(h.rows.get(id)!.published?.contacts).toEqual([first])
    await approve(h, id, "reject")
    expect(h.rows.get(id)!.published?.contacts).toEqual([first])
    expect((await h.service.get(owner, id)).contacts).toEqual([{ ...first, stale: false }])
  })

  it("keeps a contact made public as it was until the proposal is approved", async () => {
    const h = harness()
    const id = await h.registered()
    const other = await h.registered()
    await addPartner(h, other)
    const before = contact("associations")
    const after = { ...before, visibility: "public" as const, email: "nuova@private.example.org" }
    await save(h, id, [before])
    await h.command(owner, id, { action: "collaboration", open: true, contactId: before.id })
    for (const decision of ["reject", "approve"] as const) {
      await save(h, id, [after])
      // Its representatives work on the public copy; other associations still see the one saved before.
      expect((await h.service.get(owner, id)).contacts).toEqual([{ ...after, stale: false }])
      expect(await seen(h, partner, id)).toEqual(["associations"])
      await approve(h, id, decision)
      const now = decision === "approve" ? after : before
      expect((await h.service.get(owner, id)).contacts).toEqual([{ ...now, stale: false }])
      expect(await seen(h, partner, id)).toEqual([now.visibility])
      expect((await h.service.get(owner, id)).collaboration.contactId).toBe(before.id)
    }
    expect(h.rows.get(id)!.contacts).toEqual([])
  })

  it("keeps a contact non-public when the proposal removing it from the profile is withdrawn or rejected", async () => {
    const h = harness()
    const id = await h.registered()
    const shown = contact("public")
    const other = contact("public", { label: "Altro" })
    const hidden = { ...shown, visibility: "polinetwork" as const }
    await save(h, id, [shown, other])
    await approve(h, id)
    const working = async () => (await h.service.get(owner, id)).contacts.map(({ stale: _, ...c }) => c)
    const publicIds = (contacts?: Contact[]) => contacts?.map((c) => c.id)
    await save(h, id, [hidden, other])
    await h.command(owner, id, { action: "withdraw", requestId: h.rows.get(id)!.requests.at(-1)!.id })
    expect(await working()).toEqual([other, hidden])
    // Any later save of the contacts proposes the removal again.
    await save(h, id, [other, hidden])
    expect(publicIds(h.rows.get(id)!.requests.at(-1)!.profile?.contacts)).toEqual([other.id])
    await approve(h, id, "reject")
    expect(await working()).toEqual([other, hidden])
    // The website keeps it until then, and the next proposal leaves it out, even if its client sends the old profile.
    const { contacts, ...rest } = h.rows.get(id)!.published!
    expect(publicIds(contacts)).toEqual([shown.id, other.id])
    for (const next of [rest, { ...rest, contacts }]) {
      await h.command(owner, id, { action: "save", requestId: null, profile: next, explanation: "Testi" })
      const { id: requestId, profile } = h.rows.get(id)!.requests.at(-1)!
      expect(publicIds(profile?.contacts)).toEqual([other.id])
      await h.command(owner, id, { action: "withdraw", requestId })
    }
    // So does the Direttivo's own publication, which takes it off the website.
    await h.command(staff, id, { action: "publish", profile: { ...rest, contacts }, note: "" })
    expect(publicIds(h.rows.get(id)!.published!.contacts)).toEqual([other.id])
    expect(await working()).toEqual([other, hidden])
  })

  it("brings back a contact made non-public with no profile a client sends, only with the contacts", async () => {
    const h = harness()
    const id = await h.registered()
    const shown = contact("public")
    const other = contact("public", { label: "Altro" })
    const hidden = { ...shown, visibility: "polinetwork" as const }
    await save(h, id, [shown, other])
    await approve(h, id)
    const old = h.rows.get(id)!.published!
    const last = () => h.rows.get(id)!.requests.at(-1)!
    const edit = (requestId: string | null) =>
      h.command(owner, id, { action: "save", requestId, profile: old, explanation: "Testi" })
    // Editing the proposal that removes it, with the profile as it was before.
    await save(h, id, [hidden, other])
    await edit(last().id)
    expect(last().profile?.contacts).toEqual([other])
    // Once it is off the website too.
    await approve(h, id)
    await edit(null)
    expect(last().profile?.contacts).toEqual([other])
    await h.command(staff, id, { action: "publish", profile: old, note: "" })
    expect(h.rows.get(id)!.published?.contacts).toEqual([other])
    expect(h.rows.get(id)!.contacts).toEqual([hidden])
    // Made public by the contacts, it stays in the proposal its client edits.
    await save(h, id, [other, shown])
    await edit(last().id)
    expect(last().profile?.contacts).toEqual([shown, other])
  })

  it("keeps a non-public contact as it was when its new public version is rejected", async () => {
    const h = harness()
    const id = await h.registered()
    const shown = contact("public")
    const hidden = { ...shown, visibility: "polinetwork" as const, email: "nuova@private.example.org" }
    await save(h, id, [shown])
    await approve(h, id)
    // Off the list, but still on the website with the old address.
    await save(h, id, [hidden])
    await approve(h, id, "reject")
    await save(h, id, [{ ...hidden, visibility: "public" }])
    await approve(h, id, "reject")
    expect((await h.service.get(owner, id)).contacts).toEqual([{ ...hidden, stale: false }])
    await save(h, id, [{ ...hidden, visibility: "public" }])
    await approve(h, id)
    expect(h.rows.get(id)!.published?.contacts).toEqual([{ ...hidden, visibility: "public" }])
    expect(h.rows.get(id)!.contacts).toEqual([])
  })

  it("keeps it too when the Direttivo publishes something else before the decision", async () => {
    const h = harness()
    const id = await h.registered()
    const shown = contact("public")
    const hidden = { ...shown, visibility: "polinetwork" as const, email: "nuova@private.example.org" }
    await save(h, id, [shown])
    await approve(h, id)
    await save(h, id, [hidden])
    await approve(h, id, "reject")
    await save(h, id, [{ ...hidden, visibility: "public" }])
    const published = { ...h.rows.get(id)!.published!, acronym: "NEW" }
    await h.command(staff, id, { action: "publish", profile: published, note: "" })
    expect(h.rows.get(id)!.published).toMatchObject({ acronym: "NEW", contacts: [shown] })
    await approve(h, id, "reject")
    expect((await h.service.get(owner, id)).contacts).toEqual([{ ...hidden, stale: false }])
  })

  it("makes a contact kept non-public public again only when its representatives ask", async () => {
    const h = harness()
    const id = await h.registered()
    const shown = contact("public")
    const other = contact("public", { label: "Altro" })
    const working = async () => (await h.service.get(owner, id)).contacts.map(({ stale: _, ...c }) => c)
    await save(h, id, [shown, other])
    await approve(h, id)
    const hidden = { ...shown, visibility: "associations" as const }
    await save(h, id, [hidden, other])
    await h.command(owner, id, { action: "withdraw", requestId: h.rows.get(id)!.requests.at(-1)!.id })
    expect(await working()).toEqual([other, hidden])
    const proposals = h.rows.get(id)!.requests.length
    // As it is on the website already, though read after the other one: nothing to approve.
    await save(h, id, [other, shown])
    expect(h.rows.get(id)!.requests).toHaveLength(proposals)
    expect(h.rows.get(id)!.contacts).toEqual([])
    expect(await working()).toEqual([shown, other])
    // With a new one, only that one is proposed, after them.
    const added = contact("public", { label: "Nuovo" })
    await save(h, id, [added, other, shown])
    expect(h.rows.get(id)!.requests.at(-1)!.profile?.contacts).toEqual([shown, other, added])
  })

  it("saves the other contacts at once, opening a proposal only when the public ones change", async () => {
    const h = harness()
    const id = await h.registered()
    const shown = contact("public")
    const hidden = contact("polinetwork")
    await save(h, id, [hidden])
    expect(openProposal(h, id)).toBeUndefined()
    expect(h.rows.get(id)!.contacts).toEqual([hidden])
    await save(h, id, [shown, hidden])
    const proposal = openProposal(h, id)
    expect(proposal).toMatchObject({ status: "draft", profile: { contacts: [shown] } })
    // While it is under review the public ones are locked; the others are not.
    await h.command(owner, id, { action: "submit", requestId: proposal.id })
    await save(h, id, [shown, contact("associations")])
    await expect(save(h, id, [])).rejects.toMatchObject({
      code: "CONFLICT",
      message: "Withdraw the submitted request before editing",
    })
    expect(h.rows.get(id)!.requests.filter((q) => q.kind === "content")).toHaveLength(1)
  })

  it("keeps the contacts of a profile saved by a client that does not know them", async () => {
    const h = harness()
    const id = await h.registered()
    const shown = contact("public")
    await save(h, id, [shown])
    const { contacts: _, ...known } = profile
    await h.command(owner, id, {
      action: "save",
      requestId: openProposal(h, id).id,
      profile: { ...known, acronym: "B" },
      explanation: "New acronym",
    })
    expect(openProposal(h, id).profile).toMatchObject({ acronym: "B", contacts: [shown] })
  })

  it("refuses duplicates, too many contacts, and associations that are not active", async () => {
    const h = harness()
    const id = await h.registered()
    const one = contact("associations")
    await expect(save(h, id, [one, one])).rejects.toMatchObject({ message: "List each contact once" })
    await expect(
      save(
        h,
        id,
        Array.from({ length: 11 }, () => contact("public"))
      )
    ).rejects.toMatchObject({ message: "An association can have at most 10 public contacts" })
    await expect(
      save(
        h,
        id,
        Array.from({ length: 21 }, () => contact("polinetwork"))
      )
    ).rejects.toMatchObject({ message: "An association can have at most 20 non-public contacts" })
    // A contact proposed as public still holds its place among the others, which it takes back if withdrawn.
    const others = Array.from({ length: 20 }, () => contact("polinetwork"))
    await save(h, id, others)
    const [first, ...rest] = others as [Contact, ...Contact[]]
    const proposed = [{ ...first, visibility: "public" as const }, ...rest]
    await save(h, id, proposed)
    await expect(save(h, id, [...proposed, contact("polinetwork")])).rejects.toMatchObject({
      message: "An association can have at most 20 non-public contacts",
    })
    await expect(save(h, id, [one], outsider)).rejects.toMatchObject({ code: "NOT_FOUND" })
    await h.command(staff, id, { action: "status", status: "suspended", hide: false, reason: "Check" })
    for (const v of [owner, staff])
      await expect(save(h, id, [one], v)).rejects.toMatchObject({
        code: "FORBIDDEN",
        message: "You cannot edit this association",
      })
  })

  it("never shows an outsider the contacts of an association, nor whom a published one is linked to", async () => {
    const h = harness()
    const id = await h.registered()
    const linked = contact("public", { linkedSub: owner.sub })
    await save(h, id, [linked, contact("associations")])
    await approve(h, id)
    // An applicant opens the association's page, with its published profile only.
    await h.command(outsider, id, { action: "access", explanation: "I represent it too" })
    const detail = await h.service.get(outsider, id)
    expect(detail.contacts).toEqual([])
    expect(detail.publishedProfile?.contacts).toEqual([{ ...linked, linkedSub: null }])
    expect(detail.profile.contacts).toEqual([{ ...linked, linkedSub: null }])
    expect(JSON.stringify(await h.service.directory(outsider))).not.toContain("linkedSub")
  })
})

describe("Contacts linked to a representative", () => {
  const refused = { message: "Contact linked to someone who doesn't represent the association" }
  it("links only an active representative", async () => {
    const h = harness()
    const id = await h.registered()
    await expect(save(h, id, [contact("associations", { linkedSub: partner.sub })])).rejects.toMatchObject(refused)
    await expect(save(h, id, [contact("public", { linkedSub: partner.sub })])).rejects.toMatchObject(refused)
    await expect(
      h.service.create(owner, {
        profile: { ...profile, contacts: [contact("public", { linkedSub: owner.sub }) as PublicContact] },
        explanation: "I represent this association",
        submit: false,
        commandId: randomUUID(),
      })
    ).rejects.toMatchObject(refused)
    await addPartner(h, id)
    await save(h, id, [contact("associations", { linkedSub: partner.sub })])
  })

  it.each([
    "leave",
    "revoke",
  ] as const)("goes stale when the representative goes (%s), until linked again", async (how) => {
    const h = harness()
    const id = await h.registered()
    await addPartner(h, id)
    const shown = contact("public", { linkedSub: partner.sub })
    const hidden = contact("polinetwork", { linkedSub: partner.sub })
    const mine = contact("associations", { linkedSub: owner.sub })
    await save(h, id, [shown, hidden, mine])
    const stale = async () => (await h.service.get(owner, id)).contacts.map((c) => c.stale)
    // Published too, so that the website's copy keeps the old link while the new one is reviewed.
    await approve(h, id)
    expect(await stale()).toEqual([false, false, false])
    if (how === "leave") await h.command(partner, id, { action: "leave", reason: "Graduated" })
    else await h.command(staff, id, { action: "revoke", sub: partner.sub, reason: "Removed" })
    expect(await stale()).toEqual([true, true, false])
    // Left as it is, a stale link does not stop other edits, and stays marked.
    await save(h, id, [shown, { ...hidden, label: "Segreteria" }, mine])
    expect(await stale()).toEqual([true, true, false])
    await save(h, id, [{ ...shown, linkedSub: owner.sub }, { ...hidden, linkedSub: null }, mine])
    expect(await stale()).toEqual([false, false, false])
  })

  it("follows an account merge", async () => {
    const h = harness()
    const id = await h.registered()
    const contacts = [
      contact("public", { linkedSub: owner.sub }),
      contact("associations", { linkedSub: owner.sub }),
      contact("polinetwork"),
    ]
    await save(h, id, contacts)
    await approve(h, id)
    await save(h, id, [{ ...contacts[0], label: "Presidenza" }, contacts[1], contacts[2]])
    const record = structuredClone(h.rows.get(id)!)
    expect(mergeAccountInto(record, { from: owner.sub, into: "owner-google" })).toBe(true)
    expect(JSON.stringify([record.profile, record.published, record.contacts])).not.toContain(`"${owner.sub}"`)
    expect(record.published?.contacts[0]?.linkedSub).toBe("owner-google")
    expect(record.requests.at(-1)?.profile?.contacts[0]?.linkedSub).toBe("owner-google")
    expect(record.contacts.map((c) => c.linkedSub)).toEqual(["owner-google", null])

    // The surviving account had been revoked here, and stays so: the contacts it takes over go stale.
    const revoked = structuredClone(h.rows.get(id)!)
    revoked.members.push({ sub: "owner-google", name: "Owner", role: "collaborator", active: false })
    mergeAccountInto(revoked, { from: owner.sub, into: "owner-google" })
    expect(revoked.members.some((m) => m.active)).toBe(false)
    h.rows.set(id, revoked)
    expect((await h.service.get(staff, id)).contacts.map((c) => c.stale)).toEqual([true, true, false])
  })
})

describe("Merging associations with contacts", () => {
  it("keeps the destination's and erases the source's, saying before and after how many", async () => {
    const h = harness()
    const source = await h.registered()
    const destination = await h.registered()
    // One published, then removed: a closed proposal keeps it. The open one adds another.
    await save(h, source, [contact("public")])
    await approve(h, source)
    await save(h, source, [])
    await approve(h, source)
    const reserved = contact("associations")
    await save(h, source, [contact("public"), reserved])
    await h.command(owner, source, { action: "collaboration", open: true, contactId: reserved.id })
    expect(h.rows.get(source)!.requests.filter((q) => q.profile?.contacts.length)).toHaveLength(2)
    const kept = contact("polinetwork")
    await save(h, destination, [kept])
    const input = { id: source, destinationId: destination }
    await expect(h.service.mergePreview(owner, input)).rejects.toMatchObject({ code: "FORBIDDEN" })
    const before = structuredClone([...h.rows.values()])
    expect(await h.service.mergePreview(staff, input)).toEqual({
      representatives: 1,
      excludedRepresentatives: 0,
      droppedContacts: 3,
    })
    expect([...h.rows.values()]).toEqual(before)
    const result = await h.command(staff, source, { action: "merge", destinationId: destination, reason: "Doppione" })
    expect(result).toMatchObject({ after: { droppedContacts: 3 } })
    expect(h.rows.get(destination)!.contacts).toEqual([kept])
    expect(h.rows.get(destination)!.events.at(-1)?.detail).toContain("contatti eliminati: 3")
    const erased = JSON.stringify(h.rows.get(source))
    for (const secret of secrets) expect(erased).not.toContain(secret)
    expect(h.rows.get(source)!.collaboration).toMatchObject({ open: false, contactId: null })
    await expect(h.service.mergePreview(staff, input)).rejects.toMatchObject({
      message: "Only a registered association can be merged",
    })
    // Refused as the merge would be: `kept` with its representative and ten more, one too many.
    const crowded = await h.registered()
    for (let i = 0; i < 9; i++)
      h.rows.get(crowded)!.members.push({ sub: `rep-${i}`, name: `Rep ${i}`, role: "collaborator", active: true })
    h.rows.get(destination)!.members.push({ sub: "one-more", name: "One more", role: "collaborator", active: true })
    await expect(h.service.mergePreview(staff, { id: crowded, destinationId: destination })).rejects.toMatchObject({
      message: "An association can have at most 10 representatives. Remove some first.",
    })
  })

  it("counts the contacts left only in closed proposals, each once", async () => {
    const h = harness()
    const source = await h.registered()
    const destination = await h.registered()
    // The same contact is in a rejected proposal and in a withdrawn one, and nowhere else.
    const proposed = contact("public")
    await save(h, source, [proposed])
    await approve(h, source, "reject")
    await save(h, source, [proposed])
    await h.command(owner, source, { action: "withdraw", requestId: h.rows.get(source)!.requests.at(-1)!.id })
    expect((await h.service.get(owner, source)).contacts).toEqual([])
    expect(h.rows.get(source)!.requests.filter((q) => q.profile?.contacts.length)).toHaveLength(2)
    expect(await h.service.mergePreview(staff, { id: source, destinationId: destination })).toMatchObject({
      droppedContacts: 1,
    })
    const result = await h.command(staff, source, { action: "merge", destinationId: destination, reason: "Doppione" })
    expect(result).toMatchObject({ after: { droppedContacts: 1 } })
    expect(h.rows.get(destination)!.events.at(-1)?.detail).toContain("contatti eliminati: 1")
    const erased = JSON.stringify(h.rows.get(source))
    for (const secret of secrets) expect(erased).not.toContain(secret)
  })
})

describe("Open to collaborations", () => {
  it("is its representatives' choice, with one of its contacts, shown to whoever may see that contact", async () => {
    const h = harness()
    const id = await h.registered()
    const other = await h.registered()
    await addPartner(h, other)
    const reserved = contact("associations")
    await save(h, id, [reserved])
    const set = (v: Viewer, contactId: string | null, open = true) =>
      h.command(v, id, { action: "collaboration", open, contactId })
    await expect(set(owner, randomUUID())).rejects.toMatchObject({
      message: "Choose one of the association's contacts",
    })
    await expect(set(staff, null)).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(set(partner, null)).rejects.toMatchObject({ code: "NOT_FOUND" })
    await set(owner, reserved.id)
    const flag = async (v: Viewer) => (await h.service.directory(v)).find((a) => a.id === id)!.collaboration
    expect(await flag(partner)).toEqual({ open: true, contactId: reserved.id })
    expect(await flag(outsider)).toEqual({ open: true, contactId: null })
    // Closed, the association keeps its choice and the directory names no one.
    await set(owner, reserved.id, false)
    expect(await flag(partner)).toEqual({ open: false, contactId: null })
    expect((await h.service.get(owner, id)).collaboration).toMatchObject({ open: false, contactId: reserved.id })
    // Its contact removed, it stays open without one.
    await set(owner, reserved.id)
    await save(h, id, [])
    expect((await h.service.get(owner, id)).collaboration).toMatchObject({ open: true, contactId: null })
  })

  it("keeps a contact of an unpublished profile until the proposal removing it is approved", async () => {
    const h = harness()
    const id = await h.registered()
    const listed = contact("public")
    await save(h, id, [listed])
    await approve(h, id)
    await h.command(staff, id, { action: "unpublish", reason: "Check" })
    await h.command(owner, id, { action: "collaboration", open: true, contactId: listed.id })
    for (const decision of ["reject", "approve"] as const) {
      await save(h, id, [])
      expect((await h.service.get(owner, id)).collaboration.contactId).toBe(listed.id)
      await approve(h, id, decision)
      expect((await h.service.get(owner, id)).collaboration.contactId).toBe(decision === "reject" ? listed.id : null)
    }
  })
})

describe("Contacts in the history and the audit log", () => {
  const as = (sub: string, permissions: string[] = []): Context => ({
    auth: {
      kind: "token",
      actor: { kind: "user", sub, client: "admin", telegramId: null } satisfies Actor,
      scopes: new Set(["backend:admin"]),
    },
    access: {
      has: (_, permission) => permissions.includes(permission),
      current: () => null,
      subjectBySub: () => undefined,
      subjectByTelegramId: () => undefined,
      status: () => ({ fresh: true, generation: 1, subjects: 1, lastSyncAt: 1 }),
    },
  })
  it("name labels, visibility and counts, never a name, a phone or an address", async () => {
    const h = harness()
    const id = await h.registered()
    const router = makeRouter(h.service)
    const send = (action: object) =>
      router
        .createCaller(as(owner.sub))
        .command({ ...action, id, revision: h.rows.get(id)!.revision, commandId: randomUUID() } as never)
    audited.length = 0
    const shown = contact("public")
    const hidden = contact("polinetwork")
    const reserved = contact("associations")
    await send({ action: "contacts", contacts: [shown, hidden] })
    await send({ action: "contacts", contacts: [{ ...shown, phone: "02 333 0000000" }, reserved] })
    await send({ action: "collaboration", open: true, contactId: reserved.id })
    await send({ action: "collaboration", open: true, contactId: null })
    await vi.waitFor(() => expect(audited).toHaveLength(4))
    expect(audited).toMatchObject([
      { targetId: id, after: { contacts: { public: 1, associations: 0, polinetwork: 1 } } },
      {
        before: { contacts: { public: 1, associations: 0, polinetwork: 1 } },
        after: { contacts: { public: 1, associations: 1, polinetwork: 0 } },
      },
      { before: { open: false, contactId: null }, after: { open: true, contactId: reserved.id } },
      { before: { open: true, contactId: reserved.id }, after: { open: true, contactId: null } },
    ])
    expect(h.rows.get(id)!.events.slice(-2)).toMatchObject([
      { action: "Open to collaborations" },
      { action: "Collaboration contact changed" },
    ])
    const events = h.rows.get(id)!.events
    const [first, second] = events.filter((e) => e.action === "contacts.saved")
    expect(JSON.parse(first!.detail!)).toEqual({
      added: [
        { label: "Ufficio public", visibility: "public" },
        { label: "Ufficio polinetwork", visibility: "polinetwork" },
      ],
      removed: [],
      changed: [],
    })
    expect(JSON.parse(second!.detail!)).toEqual({
      added: [{ label: "Ufficio associations", visibility: "associations" }],
      removed: [{ label: "Ufficio polinetwork", visibility: "polinetwork" }],
      changed: [{ label: "Ufficio public", visibility: "public" }],
    })
    for (const secret of secrets) {
      expect(JSON.stringify(events)).not.toContain(secret)
      expect(JSON.stringify(audited)).not.toContain(secret)
      expect(JSON.stringify(h.mails)).not.toContain(secret)
    }
  })

  it("record nothing when a command saves what was already there", async () => {
    const h = harness()
    const id = await h.registered()
    const router = makeRouter(h.service)
    const send = (action: object) =>
      router
        .createCaller(as(owner.sub))
        .command({ ...action, id, revision: h.rows.get(id)!.revision, commandId: randomUUID() } as never)
    const contacts = [contact("public"), contact("polinetwork")]
    const collaboration = { action: "collaboration", open: true, contactId: contacts[1]!.id }
    audited.length = 0
    await send({ action: "contacts", contacts })
    await send(collaboration)
    await vi.waitFor(() => expect(audited).toHaveLength(2))
    const { revision, events } = structuredClone(h.rows.get(id)!)
    await send({ action: "contacts", contacts })
    await send(collaboration)
    // Recorded after them: whatever they wrote would be there before it.
    await send({ ...collaboration, open: false })
    await vi.waitFor(() => expect(audited.length).toBeGreaterThan(2))
    expect(audited).toHaveLength(3)
    expect(h.rows.get(id)!.revision).toBe(revision + 1)
    expect(h.rows.get(id)!.events).toHaveLength(events.length + 1)
  })
})
