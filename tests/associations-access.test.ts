import { randomUUID } from "node:crypto"
import { describe, expect, it } from "vitest"
import type { Command } from "@/associations/contract"
import { mergeAccountInto } from "@/associations/merge"
import { MAX_REPRESENTATIVES } from "@/associations/service"
import { collaborator, harness, owner, partner, profile, staff, stranger } from "./associations-fixture"

const askResponsible = {
  action: "access",
  explanation: "I run the association's socials",
  verification: { method: "responsible" },
} as const
const tokenOf = (url: string) => url.match(/token=([\w-]+)/)![1]

describe("Access confirmed by a responsible", () => {
  it("asks every responsible, naming the association, and a confirmation gives access at once", async () => {
    const h = harness()
    const id = await h.registered()
    await h.command(stranger, id, askResponsible)
    const q = h.rows.get(id)!.requests.at(-1)!
    expect(h.mails.at(-1)).toMatchObject({
      to: owner.email,
      subject: `Conferma una richiesta per ${profile.name}`,
      accessConfirmation: { associationId: id, requestId: q.id, sub: owner.sub },
    })
    expect(h.mails.at(-1)!.text).toContain(profile.name)
    // The responsible reads who asks, never what they wrote to PoliNetwork.
    expect((await h.service.get(owner, id)).requests.find((r) => r.id === q.id)).toMatchObject({
      canConfirmAccess: true,
      explanation: "",
    })

    await h.command(owner, id, { action: "confirmAccess", requestId: q.id, decision: "confirm" })
    expect(h.rows.get(id)!.members).toContainEqual(expect.objectContaining({ sub: stranger.sub, active: true }))
    expect(h.rows.get(id)!.requests.at(-1)).toMatchObject({
      status: "approved",
      responsibleResponse: "confirmed",
      decidedBy: owner.name,
    })
    expect(h.mails.at(-1)).toMatchObject({
      to: stranger.email,
      subject: `Richiesta di accesso confermata — ${profile.name}`,
    })
    // Answered, the request stays in the responsible's list, without the confirmation.
    const seen = (await h.service.get(owner, id)).requests.find((r) => r.id === q.id)
    expect(seen).toMatchObject({ status: "approved", explanation: "" })
    expect(seen?.canConfirmAccess).toBeUndefined()
  })

  it("a refusal rejects the request, tells the applicant, and no other responsible can confirm it", async () => {
    const h = harness()
    const id = await h.registered()
    await h.command(staff, id, { action: "add", email: partner.email!, role: "responsible", reason: "Second" })
    await h.command(stranger, id, askResponsible)
    const q = h.rows.get(id)!.requests.at(-1)!
    expect(h.mails.slice(-2).map((m) => m.to)).toEqual([owner.email, partner.email])

    await h.command(owner, id, { action: "confirmAccess", requestId: q.id, decision: "decline" })
    expect(h.rows.get(id)!.requests.at(-1)).toMatchObject({
      status: "rejected",
      responsibleResponse: "declined",
      response: "Un responsabile dell’associazione non ha confermato il tuo ruolo.",
      decidedBy: owner.name,
    })
    expect(h.mails.at(-1)).toMatchObject({
      to: stranger.email,
      subject: `Richiesta di accesso non confermata — ${profile.name}`,
    })
    expect(h.rows.get(id)!.members.some((m) => m.sub === stranger.sub)).toBe(false)
    await expect(
      h.command(partner, id, { action: "confirmAccess", requestId: q.id, decision: "confirm" })
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    // Everyone involved sees how it ended.
    for (const viewer of [owner, partner, stranger])
      expect((await h.service.get(viewer, id)).requests.find((r) => r.id === q.id)?.status).toBe("rejected")
  })

  it("queues the responsibles' mail again for a request withdrawn and sent again: the outbox sends it once a day", async () => {
    const h = harness()
    const id = await h.registered()
    await h.command(stranger, id, askResponsible)
    const first = h.rows.get(id)!.requests.at(-1)!
    await h.command(stranger, id, { action: "withdraw", requestId: first.id })
    await h.command(stranger, id, askResponsible)
    const second = h.rows.get(id)!.requests.at(-1)!
    // The first request's mail may have been cancelled before it went out: the outbox decides (see the PostgreSQL suite).
    expect(h.mails.at(-1)?.accessConfirmation).toEqual({ associationId: id, requestId: second.id, sub: owner.sub })
    expect((await h.service.get(owner, id)).requests.at(-1)).toMatchObject({ canConfirmAccess: true })
  })

  it("never shows the responsible PoliNetwork's reasons, the history's details or another address", async () => {
    const h = harness()
    const id = await h.registered()
    await h.command(stranger, id, askResponsible)
    const q = h.rows.get(id)!.requests.at(-1)!
    h.rows.get(id)!.requests.at(-1)!.targetEmail = "other@example.org"
    const reason = "Your ISEE doc shows X; send the student ID"
    await h.command(staff, id, { action: "review", requestId: q.id, decision: "changes", reason })
    const seen = await h.service.get(owner, id)
    expect(seen.requests.find((r) => r.id === q.id)).toMatchObject({ response: "", targetEmail: "", explanation: "" })
    expect(seen.events.filter((e) => e.requestId === q.id).map((e) => e.detail)).toEqual(["", ""])
    expect(JSON.stringify(seen)).not.toContain("ISEE")
    // The applicant and PoliNetwork still read the reason.
    for (const viewer of [stranger, staff]) {
      const theirs = await h.service.get(viewer, id)
      expect(theirs.requests.find((r) => r.id === q.id)?.response).toBe(reason)
      expect(theirs.events.find((e) => e.requestId === q.id && e.action === "Request changes")?.detail).toBe(reason)
    }
    // A responsible's own decision is theirs to read.
    await h.command(stranger, id, { action: "submit", requestId: q.id })
    await h.command(owner, id, { action: "confirmAccess", requestId: q.id, decision: "decline" })
    expect((await h.service.get(owner, id)).requests.find((r) => r.id === q.id)?.response).toBe(
      "Un responsabile dell’associazione non ha confermato il tuo ruolo."
    )
  })
})

describe("The directory", () => {
  it("lists a registered association before its profile is published, under its registered name", async () => {
    const h = harness()
    const id = await h.registered()
    const name = h.rows.get(id)!.profile.name
    expect(await h.service.directory(owner)).toMatchObject([{ id, name, logo: null, canAskResponsible: true }])
    expect(await h.service.lookup(id)).toEqual({ id, name, revision: h.rows.get(id)!.revision })
    // A stranger finds it and asks to represent it.
    await h.command(stranger, id, { action: "access", explanation: "I am the new president" })
    expect((await h.service.list(stranger)).requests).toMatchObject([{ associationId: id, kind: "access" }])
  })
  it("leaves out an application not yet approved", async () => {
    const h = harness()
    await h.service.create(owner, { profile, explanation: "Mine", submit: true, commandId: randomUUID() })
    expect(await h.service.directory(owner)).toEqual([])
  })
  it("offers a responsible's confirmation, and leaves out a suspended association", async () => {
    const h = harness()
    const id = await h.registered()
    await h.command(staff, id, { action: "publish", profile, note: "" })
    expect(await h.service.directory(owner)).toMatchObject([{ id, canAskResponsible: true }])
    expect(await h.service.lookup(id)).toEqual({ id, name: profile.name, revision: h.rows.get(id)!.revision })
    await h.command(staff, id, { action: "status", status: "suspended", hide: false, reason: "Check" })
    // A suspended association leaves the directory, and the lookup with it.
    expect(await h.service.directory(owner)).toEqual([])
    expect(await h.service.lookup(id)).toBeNull()
  })
})

describe("A request no responsible can answer any more", () => {
  it("goes to PoliNetwork", async () => {
    const h = harness()
    const id = await h.registered()
    await h.command(stranger, id, askResponsible)
    const q = h.rows.get(id)!.requests.at(-1)!
    const seen = async () => (await h.service.get(staff, id)).requests.find((r) => r.id === q.id)
    expect((await seen())?.awaitingResponsible).toBe(true)
    await h.command(staff, id, { action: "status", status: "suspended", hide: false, reason: "Check" })
    expect((await seen())?.awaitingResponsible).toBeUndefined()
    await h.command(staff, id, { action: "status", status: "active", hide: false, reason: "Ok" })
    await h.command(staff, id, { action: "revoke", sub: owner.sub, reason: "Graduated" })
    expect((await seen())?.awaitingResponsible).toBeUndefined()
    // Nobody stored the flag: it is how the request reads now.
    expect(h.rows.get(id)!.requests.at(-1)).not.toHaveProperty("awaitingResponsible")
  })
})

describe("Invitations from a responsible", () => {
  it("give access at once, with the invited role, to the invited account", async () => {
    const h = harness()
    const id = await h.registered()
    await h.command(owner, id, { action: "invite", role: "responsible", email: partner.email!, explanation: "Co-lead" })
    const q = h.rows.get(id)!.requests.at(-1)!
    // Until someone accepts, the request names no one's identity: the inviter's would sit beside the invitee's address.
    expect(q.requesterIdentity).toBeUndefined()
    const identity = { givenName: "Pat", familyName: "Partner", nameVerified: true }
    const result = await h.service.accept({ ...partner, identity }, tokenOf(h.mails.at(-1)!.action!.url))
    expect(result.after).toMatchObject({ status: "approved", sub: partner.sub, role: "responsible" })
    expect(h.rows.get(id)!.members).toContainEqual(
      expect.objectContaining({ sub: partner.sub, role: "responsible", active: true })
    )
    expect(h.rows.get(id)!.requests.at(-1)).toMatchObject({
      status: "approved",
      requesterIdentity: identity,
      activatedByInvite: true,
    })
  })

  it("wait for PoliNetwork when accepted by another account, or when the association is full", async () => {
    const h = harness()
    const id = await h.registered()
    await h.command(owner, id, { action: "invite", role: "collaborator", email: partner.email!, explanation: "x" })
    await h.service.accept(collaborator, tokenOf(h.mails.at(-1)!.action!.url))
    expect(h.rows.get(id)!.requests.at(-1)!.status).toBe("submitted")

    const full = harness()
    const other = await full.registered()
    await full.command(owner, other, {
      action: "invite",
      role: "collaborator",
      email: partner.email!,
      explanation: "x",
    })
    const token = tokenOf(full.mails.at(-1)!.action!.url)
    // Places filled after the invitation was sent.
    const r = full.rows.get(other)!
    for (let n = r.members.length; n < MAX_REPRESENTATIVES; n++)
      r.members.push({ sub: `member-${n}`, name: `Member ${n}`, role: "collaborator", active: true })
    const result = await full.service.accept(partner, token)
    expect(result.after).toMatchObject({ status: "submitted", accepted: true })
    expect(full.rows.get(other)!.members.some((m) => m.sub === partner.sub)).toBe(false)
  })
})

describe("Access requests naming a PoliNetwork contact", () => {
  it("refuse an unlisted contact, but a retry of a saved request answers as the first call did", async () => {
    const h = harness()
    const id = await h.registered()
    const command = {
      action: "access",
      explanation: "Wrote to you",
      verification: { method: "message", channel: "email", to: "support@example.org" },
      id,
      revision: h.rows.get(id)!.revision,
      commandId: randomUUID(),
    } satisfies Command
    await expect(h.service.command(stranger, command, { unlistedContact: true })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    })
    const first = await h.service.command(stranger, command)
    // The contact was removed since: the retry still returns the saved request.
    expect(await h.service.command(stranger, command, { unlistedContact: true })).toEqual({
      id: first.id,
      replayed: true,
    })
  })
})

describe("A public profile sent with a registration", () => {
  it("goes to PoliNetwork only with or after its registration, and closes with it in the history", async () => {
    const h = harness()
    const { id } = await h.service.create(owner, {
      profile,
      explanation: "Draft",
      submit: false,
      commandId: randomUUID(),
    })
    const registration = h.rows.get(id)!.requests[0]
    await h.command(owner, id, { action: "save", requestId: null, profile, explanation: "Our profile" })
    const content = h.rows.get(id)!.requests.find((q) => q.kind === "content")!
    await expect(h.command(owner, id, { action: "submit", requestId: content.id })).rejects.toMatchObject({
      code: "CONFLICT",
    })
    await h.command(owner, id, { action: "submit", requestId: registration.id })
    await h.command(owner, id, { action: "submit", requestId: content.id })
    await h.command(staff, id, { action: "review", requestId: registration.id, decision: "reject", reason: "No" })
    expect(h.rows.get(id)!.events).toContainEqual(
      expect.objectContaining({ action: "Public profile closed with the registration", requestId: content.id })
    )
  })
})

describe("Asking a responsible", () => {
  it("is offered while the association has an active responsible", async () => {
    const h = harness()
    const id = await h.registered()
    const r = h.rows.get(id)!
    r.published = r.profile
    expect(await h.service.directory(owner)).toMatchObject([{ id, canAskResponsible: true }])
    await h.command(staff, id, { action: "revoke", sub: owner.sub, reason: "Removed" })
    expect((await h.service.directory(owner))[0]).not.toHaveProperty("canAskResponsible")
  })
})

describe("Names", () => {
  it("are read as the account has them now, keeping the stored one", async () => {
    const names = new Map<string, string>()
    const h = harness({ names })
    const id = await h.registered()
    await h.command(stranger, id, { action: "access", explanation: "I run the socials" })
    names.set(stranger.sub, "Stella Stranger")
    const q = (await h.service.get(staff, id)).requests.at(-1)!
    expect([q.byName, q.targetName]).toEqual(["Stella Stranger", "Stella Stranger"])
    expect(h.rows.get(id)!.requests.at(-1)!.byName).toBe(stranger.name)
  })
})

describe("The last responsible", () => {
  it("names another before leaving", async () => {
    const h = harness()
    const id = await h.registered()
    await expect(h.command(owner, id, { action: "leave", reason: "Graduated" })).rejects.toMatchObject({
      code: "CONFLICT",
      message: "Name another responsible before leaving",
    })
    await h.command(staff, id, { action: "add", email: partner.email!, role: "responsible", reason: "Co-lead" })
    await h.command(owner, id, { action: "leave", reason: "Graduated" })
    expect(h.rows.get(id)!.members.find((m) => m.sub === owner.sub)).toMatchObject({
      active: false,
      endedAt: expect.any(String),
    })
  })
})

describe("Accepting an invitation again", () => {
  it("answers the same to the account that accepted it, and to no one else", async () => {
    const h = harness()
    const id = await h.registered()
    await h.command(owner, id, { action: "invite", role: "collaborator", email: partner.email!, explanation: "x" })
    const token = tokenOf(h.mails.at(-1)!.action!.url)
    expect(await h.service.accept(partner, token)).toMatchObject({ id, replayed: false })
    const revision = h.rows.get(id)!.revision
    expect(await h.service.accept(partner, token)).toEqual({ id, replayed: true })
    expect(h.rows.get(id)!.revision).toBe(revision)
    await expect(h.service.accept(stranger, token)).rejects.toMatchObject({ code: "NOT_FOUND" })
    await expect(h.service.invitation(token)).rejects.toMatchObject({ code: "NOT_FOUND" })
  })
})

describe("Merging associations", () => {
  it("leaves out someone the destination revoked: they can ask again", async () => {
    const h = harness()
    const source = await h.registered()
    const destination = await h.registered()
    await h.command(staff, source, { action: "add", email: partner.email!, role: "collaborator", reason: "Known" })
    await h.command(staff, destination, { action: "add", email: partner.email!, role: "collaborator", reason: "Known" })
    await h.command(staff, destination, { action: "revoke", sub: partner.sub, reason: "Removed" })
    const result = await h.command(staff, source, { action: "merge", destinationId: destination, reason: "Doppione" })
    expect(h.rows.get(destination)!.members.find((m) => m.sub === partner.sub)?.active).toBe(false)
    expect(result.after).toMatchObject({ excludedRepresentatives: 1 })
  })
})

describe("Merging accounts", () => {
  it("keeps a request sent after the representation ended", async () => {
    const h = harness()
    const id = await h.registered()
    await h.command(staff, id, { action: "add", email: partner.email!, role: "collaborator", reason: "Known" })
    await h.command(partner, id, { action: "leave", reason: "Pause" })
    await h.command(partner, id, { action: "access", explanation: "Back again" })
    const merge = { from: partner.sub, into: "partner-other" }
    const record = structuredClone(h.rows.get(id)!)
    const request = record.requests.at(-1)!
    record.members.find((m) => m.sub === partner.sub)!.endedAt = new Date(
      Date.parse(request.createdAt) - 1000
    ).toISOString()
    mergeAccountInto(record, merge)
    expect(record.requests.at(-1)!.status).toBe("submitted")
    // One that ended before its end was recorded closes them, as before.
    const legacy = structuredClone(h.rows.get(id)!)
    delete legacy.members.find((m) => m.sub === partner.sub)!.endedAt
    mergeAccountInto(legacy, merge)
    expect(legacy.requests.at(-1)!.status).toBe("withdrawn")
  })

  it("closes a proposal the merged account sponsored after the representation ended", async () => {
    const h = harness()
    const id = await h.registered()
    await h.command(owner, id, { action: "invite", role: "collaborator", email: partner.email!, explanation: "x" })
    const record = structuredClone(h.rows.get(id)!)
    const invite = record.requests.at(-1)!
    record.members.push({
      sub: "owner-other",
      name: owner.name,
      role: "responsible",
      active: false,
      endedAt: new Date(Date.parse(invite.createdAt) - 1000).toISOString(),
    })
    mergeAccountInto(record, { from: owner.sub, into: "owner-other" })
    expect(record.requests.at(-1)!.status).toBe("withdrawn")
  })

  it("keeps the later end when both accounts' representations had ended", async () => {
    const h = harness()
    const id = await h.registered()
    await h.command(staff, id, { action: "add", email: partner.email!, role: "collaborator", reason: "Known" })
    await h.command(partner, id, { action: "leave", reason: "Pause" })
    const record = structuredClone(h.rows.get(id)!)
    const later = record.members.find((m) => m.sub === partner.sub)!.endedAt!
    const earlier = new Date(Date.parse(later) - 60_000).toISOString()
    record.members.push({
      sub: "partner-other",
      name: partner.name,
      role: "collaborator",
      active: false,
      endedAt: earlier,
    })
    mergeAccountInto(record, { from: partner.sub, into: "partner-other" })
    expect(record.members.filter((m) => m.sub === "partner-other")).toEqual([
      expect.objectContaining({ active: false, endedAt: later }),
    ])
  })
})
