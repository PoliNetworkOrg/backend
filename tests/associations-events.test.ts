import { randomUUID } from "node:crypto"
import { describe, expect, it } from "vitest"
import { eventContentSchema } from "@/associations/contract"
import {
  collaborator,
  content,
  eventHarness,
  owner,
  partner,
  profile,
  staff,
  stranger,
  uploadedUrl,
} from "./associations-fixture"

describe("Association calendar events", () => {
  it("lets a collaborator draft, a responsible submit, and only PoliNetwork approve", async () => {
    const t = eventHarness()
    const associationId = await t.association()
    const id = randomUUID()
    await t.events.create(collaborator, { id, associationId, content: content({ title: "" }) })
    expect((await t.events.get(collaborator, id)).canSubmit).toBe(false)
    await expect(t.command(collaborator, id, { action: "submit" })).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(t.command(owner, id, { action: "submit" })).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await t.command(collaborator, id, { action: "save", content: content() })
    await t.command(owner, id, { action: "submit" })
    await expect(t.command(owner, id, { action: "approve", note: "" })).rejects.toMatchObject({ code: "FORBIDDEN" })
    await t.command(staff, id, { action: "approve", note: "" })
    expect(t.rows.get(id)?.status).toBe("approved")
    expect((await t.events.upcoming()).map((e) => e.id)).toEqual([id])
  })

  it("lists an approved event even when its organizer has no public profile or is suspended", async () => {
    const t = eventHarness()
    const associationId = await t.h.registered()
    const association = t.h.rows.get(associationId)!
    const id = randomUUID()
    await t.events.create(owner, { id, associationId, content: content() })
    await t.command(owner, id, { action: "submit" })
    expect(await t.events.upcoming()).toEqual([])

    await t.command(staff, id, { action: "approve", note: "" })

    expect(await t.events.upcoming()).toMatchObject([
      { id, status: "approved", associationId: null, associationName: association.profile.name },
    ])
    expect(await t.h.store.published()).toEqual([])

    // A suspended association's own events stay listed too, until it is archived.
    await t.h.command(staff, associationId, { action: "status", status: "suspended", hide: true, reason: "Check" })
    expect((await t.events.upcoming()).map((e) => e.associationName)).toEqual([association.profile.name])
    await t.h.command(staff, associationId, { action: "status", status: "archived", hide: true, reason: "Closed" })
    expect(await t.events.upcoming()).toEqual([])
  })

  it("returns the existing event when a creation is retried with the same ID", async () => {
    const t = eventHarness()
    const associationId = await t.association()
    const input = { id: randomUUID(), associationId, content: content() }
    expect(await t.events.create(owner, input)).toEqual({ id: input.id, replayed: false })
    expect(await t.events.create(owner, input)).toEqual({ id: input.id, replayed: true })
    expect(t.rows.size).toBe(1)
  })

  it("emails PoliNetwork's decisions to the author and the submitter, never what representatives did themselves", async () => {
    const t = eventHarness()
    const associationId = await t.association()
    const id = await t.submitted(associationId)
    expect(t.mails).toEqual([])
    await t.command(staff, id, { action: "changes", note: "Manca l’orario di fine" })
    expect(t.mails.map((m) => [m.to, m.event?.outcome, m.event?.recipientName, m.event?.note])).toEqual([
      ["co@example.org", "changes", "Collaborator", "Manca l’orario di fine"],
      ["owner@example.org", "changes", "Owner", "Manca l’orario di fine"],
    ])
    t.mails.length = 0
    await t.command(staff, id, { action: "comment", note: "Solo per noi", internal: true })
    await t.command(owner, id, { action: "comment", note: "Fatto", internal: false })
    expect(t.mails).toEqual([])
    // A representative who left hears nothing more.
    t.h.rows.get(associationId)!.members.find((m) => m.sub === collaborator.sub)!.active = false
    await t.command(owner, id, { action: "submit" })
    await t.command(staff, id, { action: "approve", note: "" })
    expect(t.mails.map((m) => [m.to, m.event?.outcome, m.event?.url])).toEqual([
      ["owner@example.org", "approved", `https://admin.example.org/dashboard/associations/events/${id}`],
    ])
  })

  it("keeps the approved version on the website while a change goes back to PoliNetwork", async () => {
    const t = eventHarness()
    const associationId = await t.association()
    const id = await t.submitted(associationId)
    await t.command(staff, id, { action: "approve", note: "" })
    await expect(
      t.command(collaborator, id, { action: "save", content: content({ venue: "Aula Magna" }) })
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    await t.command(owner, id, { action: "save", content: content({ venue: "Aula Magna" }) })
    expect(t.rows.get(id)?.status).toBe("submitted")
    expect((await t.events.upcoming()).map((e) => [e.status, e.venue])).toEqual([["approved", "Aula B.2.1"]])
    expect((await t.events.get(owner, id)).published?.content.venue).toBe("Aula B.2.1")
    // Even a typo needs PoliNetwork's approval, and asking for changes leaves the approved version online.
    await t.command(staff, id, { action: "changes", note: "Indica l’edificio" })
    expect((await t.events.upcoming()).map((e) => e.venue)).toEqual(["Aula B.2.1"])
    await t.command(owner, id, { action: "save", content: content({ venue: "Aula Magna, edificio 1" }) })
    await t.command(owner, id, { action: "submit" })
    await t.command(staff, id, { action: "approve", note: "" })
    expect((await t.events.upcoming()).map((e) => e.venue)).toEqual(["Aula Magna, edificio 1"])
  })

  it("brings back the approved version when PoliNetwork refuses a change to a published event", async () => {
    const t = eventHarness()
    const associationId = await t.association()
    const id = await t.submitted(associationId)
    await t.command(staff, id, { action: "approve", note: "" })
    await t.command(owner, id, { action: "save", content: content({ title: "Serata giochi (spostata)" }) })
    t.mails.length = 0
    await t.command(staff, id, { action: "reject", note: "Il titolo non cambia" })
    const e = await t.events.get(owner, id)
    expect([e.status, e.content.title, e.transitions.at(-1)]).toMatchObject([
      "approved",
      "Serata giochi",
      { kind: "restored", from: "submitted", to: "approved", note: "Il titolo non cambia" },
    ])
    expect(new Set(t.mails.map((m) => m.event?.outcome))).toEqual(new Set(["update-rejected"]))
    expect((await t.events.upcoming()).map((e) => e.title)).toEqual(["Serata giochi"])
  })

  it("cancels the published version, dropping a change still under review", async () => {
    const t = eventHarness()
    const associationId = await t.association()
    const id = await t.submitted(associationId)
    await t.command(staff, id, { action: "approve", note: "" })
    await t.command(owner, id, { action: "save", content: content({ venue: "Aula Magna" }) })
    expect((await t.events.get(owner, id)).canCancel).toBe(true)
    await t.command(owner, id, { action: "cancel", note: "Aula non disponibile" })
    expect(t.rows.get(id)).toMatchObject({ status: "cancelled", content: { venue: "Aula B.2.1" } })
    expect((await t.events.upcoming()).map((e) => [e.status, e.venue])).toEqual([["cancelled", "Aula B.2.1"]])
  })

  it("lets a change to a running published event be sent again after it was withdrawn", async () => {
    const t = eventHarness()
    const associationId = await t.association()
    const id = await t.submitted(associationId)
    await t.command(staff, id, { action: "approve", note: "" })
    // It started an hour ago; it is not over.
    const running = content({
      startsAt: new Date(Date.now() - 3_600_000).toISOString(),
      endsAt: new Date(Date.now() + 3_600_000).toISOString(),
    })
    t.rows.get(id)!.content = running
    t.rows.get(id)!.published!.content = running
    await t.command(owner, id, { action: "save", content: { ...running, venue: "Aula Magna" } })
    await t.command(owner, id, { action: "withdraw" })
    await t.command(owner, id, { action: "submit" })
    expect(t.rows.get(id)?.status).toBe("submitted")
  })

  it("keeps a cancelled event on the website, marked as cancelled, and removes a deleted one everywhere", async () => {
    const t = eventHarness()
    const associationId = await t.association()
    const id = await t.submitted(associationId)
    await t.command(staff, id, { action: "approve", note: "" })
    await t.command(owner, id, { action: "cancel", note: "Aula non disponibile" })
    expect((await t.events.upcoming()).map((e) => [e.id, e.status])).toEqual([[id, "cancelled"]])
    expect(t.mails.filter((m) => m.event?.outcome === "cancelled")).toEqual([])
    // A responsible can delete any event, published ones included.
    await t.command(owner, id, { action: "delete", note: "" })
    expect(await t.events.upcoming()).toEqual([])
    expect(await t.events.list(owner, associationId)).toEqual([])
    await expect(t.events.get(owner, id)).rejects.toMatchObject({ code: "NOT_FOUND" })
  })

  it("tells the representatives when PoliNetwork deletes their event, without a link to it", async () => {
    const t = eventHarness()
    const associationId = await t.association()
    const id = await t.submitted(associationId)
    await t.command(staff, id, { action: "delete", note: "Duplicato" })
    expect(t.mails.map((m) => [m.event?.outcome, m.event?.url])).toEqual([
      ["deleted", null],
      ["deleted", null],
    ])
  })

  it("invites co-organizers on submission, lets only their active responsibles respond, and waits for every confirmation", async () => {
    const t = eventHarness()
    const associationId = await t.association()
    const partnerId = await t.association()
    const secondId = await t.association()
    const partnerRecord = t.h.rows.get(partnerId)!
    partnerRecord.profile = { ...profile, name: "Partner association" }
    partnerRecord.published = partnerRecord.profile
    partnerRecord.members = [
      { sub: partner.sub, name: partner.name, role: "responsible", active: true },
      { sub: collaborator.sub, name: collaborator.name, role: "collaborator", active: true },
    ]
    t.h.rows.get(secondId)!.members = [{ sub: stranger.sub, name: stranger.name, role: "responsible", active: true }]
    t.h.rows.get(secondId)!.published = null
    const id = randomUUID()
    await t.events.create(owner, { id, associationId, content: content({ coOrganizerIds: [partnerId, secondId] }) })
    await expect(t.events.get(partner, id)).rejects.toMatchObject({ code: "NOT_FOUND" })
    expect(t.mails).toEqual([])
    await t.command(owner, id, { action: "submit" })
    expect(t.mails.map((m) => [m.eventInvite?.recipientSub, m.event?.outcome, m.event?.coOrganizerName])).toEqual([
      [partner.sub, "collaboration-invite", "Partner association"],
      [stranger.sub, "collaboration-invite", "Association"],
    ])
    const invite = t.mails[0].eventInvite!
    expect(await t.events.resolveInvite(invite)).toBe(partner.email)
    const seen = await t.events.get(partner, id)
    expect(seen).toMatchObject({ coOrganizer: true, canEdit: false, canDelete: false, canComment: false })
    expect(seen.coOrganizers.map((co) => co.canRespond)).toEqual([true, false])
    expect((await t.events.list(partner, partnerId)).map((e) => e.id)).toEqual([id])
    await expect(t.command(partner, id, { action: "withdraw" })).rejects.toMatchObject({ code: "FORBIDDEN" })
    const response = (associationId: string, accept = true) => ({
      action: "respondCollaboration" as const,
      associationId,
      accept,
    })
    await expect(t.command(collaborator, id, response(partnerId))).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(t.command(staff, id, response(partnerId))).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(t.command(partner, id, response(secondId))).rejects.toMatchObject({ code: "FORBIDDEN" })
    const approve = () => t.command(staff, id, { action: "approve", note: "" })
    await expect(approve()).rejects.toMatchObject({ code: "CONFLICT" })
    await t.command(partner, id, response(partnerId))
    expect(await t.events.resolveInvite(invite)).toBeNull()
    expect(t.mails.at(-1)?.event?.outcome).toBe("collaboration-confirmed")
    await expect(t.command(partner, id, response(partnerId))).rejects.toMatchObject({ code: "CONFLICT" })
    await expect(approve()).rejects.toMatchObject({ code: "CONFLICT" })
    expect(await t.events.upcoming()).toEqual([])
    await t.command(stranger, id, response(secondId))
    expect(await t.events.upcoming()).toEqual([])
    await approve()
    expect((await t.events.upcoming())[0].coOrganizers).toEqual([
      { id: partnerRecord.legacyId, name: "Partner association" },
    ])
    partnerRecord.published = null
    expect((await t.events.upcoming())[0].coOrganizers).toEqual([])
  })

  it("blocks publication after a refusal and replaces confirmations when a new version is sent", async () => {
    const t = eventHarness()
    const associationId = await t.association()
    const partnerId = await t.association()
    t.h.rows.get(partnerId)!.members = [{ sub: partner.sub, name: partner.name, role: "responsible", active: true }]
    const id = await t.submitted(associationId, { coOrganizerIds: [partnerId] })
    const firstInvite = t.mails[0].eventInvite!
    const respond = (accept: boolean) =>
      t.command(partner, id, { action: "respondCollaboration", associationId: partnerId, accept })
    const approve = () => t.command(staff, id, { action: "approve", note: "" })
    await respond(false)
    expect(t.mails.at(-1)?.event?.outcome).toBe("collaboration-declined")
    expect((await t.events.get(owner, id)).coOrganizers[0].decision).toBe("declined")
    await expect(approve()).rejects.toMatchObject({ code: "CONFLICT" })
    await t.command(owner, id, { action: "withdraw" })
    // Once invited, the partner keeps reading it while the owner prepares it again, but cannot answer.
    expect((await t.events.get(partner, id)).coOrganizers[0]).toMatchObject({ decision: null, canRespond: false })
    await t.command(owner, id, { action: "submit" })
    expect(await t.events.resolveInvite(firstInvite)).toBeNull()
    expect(await t.events.resolveInvite(t.mails.at(-1)!.eventInvite!)).toBe(partner.email)
    await respond(true)
    await approve()
    await t.command(owner, id, {
      action: "save",
      content: content({ coOrganizerIds: [partnerId], venue: "Aula Magna" }),
    })
    // The approved version stays online, crediting the partner, while it confirms the new one.
    expect((await t.events.upcoming()).map((e) => [e.venue, e.coOrganizers.map((c) => c.name)])).toEqual([
      ["Aula B.2.1", [t.h.rows.get(partnerId)!.published!.name]],
    ])
    expect((await t.events.get(partner, id)).coOrganizers[0]).toMatchObject({ decision: null, canRespond: true })
    await expect(approve()).rejects.toMatchObject({ code: "CONFLICT" })
  })

  it("shows a first draft only to the owner, and the event to co-organizers from its first submission on", async () => {
    const t = eventHarness()
    const associationId = await t.association()
    const partnerId = await t.association()
    t.h.rows.get(partnerId)!.members = [{ sub: partner.sub, name: partner.name, role: "responsible", active: true }]
    const { id } = await t.events.create(owner, {
      id: randomUUID(),
      associationId,
      content: content({ coOrganizerIds: [partnerId] }),
    })
    await expect(t.events.get(partner, id)).rejects.toMatchObject({ code: "NOT_FOUND" })
    expect(await t.events.list(partner, partnerId)).toEqual([])
    await t.command(owner, id, { action: "submit" })
    await t.command(staff, id, { action: "changes", note: "Manca il link" })
    const shared = await t.events.get(partner, id)
    expect([shared.status, shared.coOrganizer, shared.canEdit, shared.coOrganizers[0].decision]).toEqual([
      "changes_requested",
      true,
      false,
      null,
    ])
    expect((await t.events.list(partner, partnerId)).map((e) => e.id)).toEqual([id])
  })

  it("lets PoliNetwork publish without every co-organizer's consent, explained, crediting only those who gave it", async () => {
    const t = eventHarness()
    const associationId = await t.association()
    const partnerId = await t.association()
    const silentId = await t.association()
    t.h.rows.get(partnerId)!.members = [{ sub: partner.sub, name: partner.name, role: "responsible", active: true }]
    const id = await t.submitted(associationId, { coOrganizerIds: [partnerId, silentId] })
    await t.command(partner, id, { action: "respondCollaboration", associationId: partnerId, accept: true })
    await expect(t.command(staff, id, { action: "approve", note: "" })).rejects.toMatchObject({ code: "CONFLICT" })
    await expect(t.command(staff, id, { action: "approve", note: "", overrideConsent: true })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    })
    const outcome = await t.command(staff, id, {
      action: "approve",
      note: "Beta non risponde, sentita per telefono",
      overrideConsent: true,
    })
    expect(outcome).toMatchObject({ from: "submitted", to: "approved", overrideConsent: true })
    const [online] = await t.events.upcoming()
    expect(online.coOrganizers.map((c) => c.name)).toEqual([t.h.rows.get(partnerId)!.published!.name])
    expect((await t.events.get(owner, id)).published?.coOrganizers.map((c) => c.id)).toEqual([partnerId])
  })

  it("lets two co-organizers answer the same submission at once, but not one that changed since", async () => {
    const t = eventHarness()
    const associationId = await t.association()
    const partnerId = await t.association()
    const otherId = await t.association()
    t.h.rows.get(partnerId)!.members = [{ sub: partner.sub, name: partner.name, role: "responsible", active: true }]
    t.h.rows.get(otherId)!.members = [{ sub: stranger.sub, name: stranger.name, role: "responsible", active: true }]
    const id = await t.submitted(associationId, { coOrganizerIds: [partnerId, otherId] })
    const seen = t.rows.get(id)!.revision
    const answer = (v: typeof partner, coOrganizer: string, revision = seen) =>
      t.events.command(v, { id, revision, action: "respondCollaboration", associationId: coOrganizer, accept: true })
    await answer(partner, partnerId)
    await answer(stranger, otherId)
    await t.command(staff, id, { action: "approve", note: "" })
    // The approval moved the event on: an answer from before it is refused.
    await t.command(owner, id, { action: "save", content: content({ coOrganizerIds: [partnerId, otherId] }) })
    const resubmitted = t.rows.get(id)!.revision
    await answer(partner, partnerId, resubmitted)
    await expect(answer(stranger, otherId, seen)).rejects.toMatchObject({ code: "CONFLICT" })
  })

  it("refuses an answer to an earlier submission, whatever order the clock gave the history", async () => {
    const t = eventHarness()
    const associationId = await t.association()
    const partnerId = await t.association()
    t.h.rows.get(partnerId)!.members = [{ sub: partner.sub, name: partner.name, role: "responsible", active: true }]
    const id = await t.submitted(associationId, { coOrganizerIds: [partnerId] })
    for (const note of ["Uno", "Due"]) await t.command(staff, id, { action: "comment", note, internal: false })
    const seen = t.rows.get(id)!.revision
    await t.command(owner, id, { action: "withdraw" })
    await t.command(owner, id, { action: "submit" })
    // As if the clock had gone back: the comments on the first submission now sort last.
    const e = t.rows.get(id)!
    e.transitions.sort((a, b) => Number(a.kind === "comment") - Number(b.kind === "comment"))
    await expect(
      t.events.command(partner, {
        id,
        revision: seen,
        action: "respondCollaboration",
        associationId: partnerId,
        accept: true,
      })
    ).rejects.toMatchObject({ code: "CONFLICT" })
    expect(t.rows.get(id)!.collaborationDecisions).toEqual({})
  })

  it("clears the answers when PoliNetwork asks for changes, and accepts co-organizers from before consent", async () => {
    const t = eventHarness()
    const associationId = await t.association()
    const partnerId = await t.association()
    t.h.rows.get(partnerId)!.members = [{ sub: partner.sub, name: partner.name, role: "responsible", active: true }]
    const id = await t.submitted(associationId, { coOrganizerIds: [partnerId] })
    await t.command(partner, id, { action: "respondCollaboration", associationId: partnerId, accept: true })
    await t.command(staff, id, { action: "changes", note: "Manca il link" })
    expect(t.rows.get(id)?.collaborationDecisions).toEqual({})
    // As migration 0064 leaves an event that was already waiting for PoliNetwork: no invitation was ever sent.
    await t.command(owner, id, { action: "submit" })
    t.rows.get(id)!.collaborationDecisions = { [partnerId]: "legacy" }
    expect((await t.events.get(partner, id)).coOrganizers[0]).toMatchObject({ decision: "legacy", canRespond: false })
    await t.command(staff, id, { action: "approve", note: "" })
    expect((await t.events.upcoming())[0].coOrganizers).toHaveLength(1)
  })

  it("does not invite whoever sends the event, when they also lead the co-organizer", async () => {
    const t = eventHarness()
    const associationId = await t.association()
    const partnerId = await t.association()
    t.h.rows.get(partnerId)!.members = [
      { sub: owner.sub, name: owner.name, role: "responsible", active: true },
      { sub: partner.sub, name: partner.name, role: "responsible", active: true },
    ]
    await t.submitted(associationId, { coOrganizerIds: [partnerId] })
    expect(t.mails.map((m) => m.eventInvite?.recipientSub)).toEqual([partner.sub])
  })

  it("accepts only other active associations as co-organizers", async () => {
    const t = eventHarness()
    const associationId = await t.association()
    const create = (coOrganizerIds: string[]) =>
      t.events.create(owner, { id: randomUUID(), associationId, content: content({ coOrganizerIds }) })
    await expect(create([associationId])).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await expect(create([randomUUID()])).rejects.toMatchObject({ code: "BAD_REQUEST" })
    const archived = await t.association()
    t.h.rows.get(archived)!.status = "archived"
    await expect(create([archived])).rejects.toMatchObject({ code: "BAD_REQUEST" })
  })

  it("hides events from outsiders and keeps the queue and internal notes to PoliNetwork", async () => {
    const t = eventHarness()
    const associationId = await t.association()
    const id = await t.submitted(associationId)
    await t.command(staff, id, { action: "comment", note: "Interno", internal: true })
    await expect(t.events.get(stranger, id)).rejects.toMatchObject({ code: "NOT_FOUND" })
    await expect(t.events.list(stranger, associationId)).rejects.toMatchObject({ code: "NOT_FOUND" })
    await expect(t.events.queue(owner)).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(
      t.events.create(stranger, { id: randomUUID(), associationId, content: content() })
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect((await t.events.queue(staff, "submitted")).map((e) => e.id)).toEqual([id])
    expect((await t.events.get(owner, id)).transitions.some((x) => x.internal)).toBe(false)
    expect((await t.events.get(staff, id)).transitions.some((x) => x.internal)).toBe(true)
  })

  it("rejects a stale revision instead of applying a command twice", async () => {
    const t = eventHarness()
    const associationId = await t.association()
    const id = await t.submitted(associationId)
    const revision = t.rows.get(id)!.revision
    const comment = { id, revision, action: "comment", note: "Visto", internal: true } as const
    await t.events.command(staff, comment)
    // Still valid in this status: only the revision tells that it was already applied.
    await expect(t.events.command(staff, comment)).rejects.toMatchObject({ code: "CONFLICT" })
    expect(t.rows.get(id)!.transitions.filter((x) => x.kind === "comment")).toHaveLength(1)
  })

  it("lets an operator who also represents a co-organizer act as PoliNetwork", async () => {
    const t = eventHarness()
    const associationId = await t.association()
    const partnerId = await t.association()
    t.h.rows.get(partnerId)!.members.push({ sub: staff.sub, name: staff.name, role: "responsible", active: true })
    const id = await t.submitted(associationId, { coOrganizerIds: [partnerId] })
    expect(await t.events.get(staff, id)).toMatchObject({ coOrganizer: false, operator: true, canComment: true })
    await t.command(staff, id, { action: "comment", note: "Visto", internal: false })
    // The partner's consent still comes from the partner, through another of its responsibles.
    const partnerResponsible = { sub: "partner-responsible", name: "Partner", operator: false }
    t.h.rows.get(partnerId)!.members.push({ ...partnerResponsible, role: "responsible", active: true })
    await t.command(partnerResponsible, id, { action: "respondCollaboration", associationId: partnerId, accept: true })
    await t.command(staff, id, { action: "approve", note: "" })
    expect(t.rows.get(id)?.status).toBe("approved")
  })

  it("keeps who deleted an event and why in its history", async () => {
    const t = eventHarness()
    const associationId = await t.association()
    const id = await t.submitted(associationId)
    await t.command(owner, id, { action: "delete", note: "Evento spostato" })
    expect(t.rows.get(id)?.transitions.at(-1)).toMatchObject({
      kind: "deleted",
      from: "submitted",
      to: null,
      actorName: owner.name,
      note: "Evento spostato",
    })
  })

  it("approves an event that waited past its start until it is over", async () => {
    const t = eventHarness()
    const associationId = await t.association()
    const started = await t.submitted(associationId)
    const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString()
    // Started an hour ago, ends in two: it can still go on the website.
    t.rows.get(started)!.content = content({ startsAt: ago(1), endsAt: ago(-2) })
    await t.command(staff, started, { action: "approve", note: "" })
    expect(t.rows.get(started)?.status).toBe("approved")
    const over = await t.submitted(associationId)
    t.rows.get(over)!.content = content({ startsAt: ago(30), endsAt: null })
    await expect(t.command(staff, over, { action: "approve", note: "" })).rejects.toMatchObject({
      code: "CONFLICT",
      message: "The event is already over",
    })
  })

  it("accepts only posters uploaded through the portal", async () => {
    const t = eventHarness()
    const associationId = await t.association()
    await expect(
      t.events.create(owner, {
        id: randomUUID(),
        associationId,
        content: content({ poster: "https://example.org/poster.png" }),
      })
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "Upload the poster through the portal" })
    const { id } = await t.events.create(owner, {
      id: randomUUID(),
      associationId,
      content: content({ poster: uploadedUrl("AbCdEfGhIjKlMnOpQrStU.jpg") }),
    })
    await expect(
      t.command(owner, id, { action: "save", content: content({ poster: "https://example.org/poster.png" }) })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
  })

  it("lets a responsible correct an approved event while it is running, not once it is over", async () => {
    const t = eventHarness()
    const associationId = await t.association()
    const id = await t.submitted(associationId)
    await t.command(staff, id, { action: "approve", note: "" })
    const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString()
    const running = { startsAt: ago(1), endsAt: ago(-2) }
    t.rows.get(id)!.content = content(running)
    await t.command(owner, id, { action: "save", content: content({ ...running, venue: "Aula Magna" }) })
    expect(t.rows.get(id)?.status).toBe("submitted")
    await t.command(staff, id, { action: "approve", note: "" })
    t.rows.get(id)!.content = content({ startsAt: ago(5), endsAt: ago(1) })
    await expect(
      t.command(owner, id, { action: "save", content: content({ startsAt: ago(5), endsAt: ago(1), venue: "Aula" }) })
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "The event is already over" })
    // A draft still has to be sent before it starts.
    const draft = (await t.events.create(owner, { id: randomUUID(), associationId, content: content() })).id
    t.rows.get(draft)!.content = content(running)
    await expect(t.command(owner, draft, { action: "submit" })).rejects.toMatchObject({
      message: "The event has already started",
    })
  })

  it("confirms a retried creation even if a co-organizer was suspended meanwhile", async () => {
    const t = eventHarness()
    const associationId = await t.association()
    const partnerId = await t.association()
    const input = { id: randomUUID(), associationId, content: content({ coOrganizerIds: [partnerId] }) }
    await t.events.create(owner, input)
    t.h.rows.get(partnerId)!.status = "suspended"
    expect(await t.events.create(owner, input)).toEqual({ id: input.id, replayed: true })
    await expect(t.events.create(owner, { ...input, id: randomUUID() })).rejects.toMatchObject({ code: "BAD_REQUEST" })
  })

  it("takes event times to the millisecond at most, as they are stored", () => {
    const valid = (startsAt: string | null, endsAt: string | null) =>
      eventContentSchema.safeParse(content({ startsAt, endsAt })).success
    expect(valid("2027-03-28T12:00:00.0009Z", "2027-03-28T12:00:00.0001Z")).toBe(false)
    expect(valid("2027-03-28T12:00:00.123+01:00", "2027-03-28T14:00:00Z")).toBe(true)
    expect(valid(null, null)).toBe(true)
  })

  it("names the association and the recipient on each notice, for the outbox to check again", async () => {
    const t = eventHarness()
    const associationId = await t.association()
    const id = await t.submitted(associationId)
    await t.command(staff, id, { action: "approve", note: "" })
    expect(t.mails.map((m) => m.recipient)).toEqual([
      { associationId, sub: collaborator.sub },
      { associationId, sub: owner.sub },
    ])
  })

  it("refuses a retried creation that carries other content, or after the event was deleted", async () => {
    const t = eventHarness()
    const associationId = await t.association()
    const input = { id: randomUUID(), associationId, content: content() }
    await t.events.create(owner, input)
    await expect(t.events.create(owner, { ...input, content: content({ title: "Altro" }) })).rejects.toThrow()
    await t.command(owner, input.id, { action: "delete", note: "" })
    await expect(t.events.create(owner, input)).rejects.toThrow()
  })
})

describe("The Direttivo's own events", () => {
  const director = { ...staff, sub: "director", name: "Director", email: "director@example.org" }
  // Only the Master Admin holds `associations:override`.
  const master = { ...staff, sub: "master", name: "Master Admin", email: "master@example.org", override: true }

  async function withPartner(t: ReturnType<typeof eventHarness>) {
    const partnerId = await t.association()
    const r = t.h.rows.get(partnerId)!
    r.profile = { ...profile, name: "Partner association" }
    r.published = r.profile
    r.members = [{ sub: partner.sub, name: partner.name, role: "responsible", active: true }]
    return partnerId
  }

  it("publishes PoliNetwork's own event as soon as the Direttivo sends it, when no association is asked", async () => {
    const t = eventHarness()
    const id = randomUUID()
    await expect(
      t.events.createAsPoliNetwork(owner, { id, associationId: null, content: content() })
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    await t.events.createAsPoliNetwork(director, { id, associationId: null, content: content() })
    const draft = await t.events.get(director, id)
    expect(draft).toMatchObject({
      associationId: null,
      associationName: "PoliNetwork",
      managedBy: "polinetwork",
      organizerConsent: null,
      canEdit: true,
      canSubmit: true,
    })
    await expect(t.events.get(owner, id)).rejects.toMatchObject({ code: "NOT_FOUND" })
    await t.command(director, id, { action: "submit" })
    expect(t.rows.get(id)?.status).toBe("approved")
    expect(t.mails).toEqual([])
    expect((await t.events.upcoming()).map((e) => [e.id, e.associationId, e.associationName])).toEqual([
      [id, null, "PoliNetwork"],
    ])
    // It is not reviewed: the Direttivo changes it, and the change is published at once.
    await t.command(director, id, { action: "save", content: content({ venue: "Aula Magna" }) })
    expect((await t.events.upcoming()).map((e) => e.venue)).toEqual(["Aula Magna"])
  })

  it("asks the organizing association and the co-organizers, and publishes on the last confirmation", async () => {
    const t = eventHarness()
    const associationId = await t.association()
    const partnerId = await withPartner(t)
    const id = randomUUID()
    await t.events.createAsPoliNetwork(director, {
      id,
      associationId,
      content: content({ coOrganizerIds: [partnerId] }),
    })
    // A draft stays the Direttivo's: the organizer sees it once it is sent.
    await expect(t.events.get(owner, id)).rejects.toMatchObject({ code: "NOT_FOUND" })
    expect(await t.events.list(owner, associationId)).toEqual([])
    await t.command(director, id, { action: "submit" })
    expect(
      t.mails.map((m) => [
        m.eventInvite?.recipientSub,
        m.event?.outcome,
        m.event?.coOrganizerName,
        m.event?.inviterName,
      ])
    ).toEqual([
      [owner.sub, "organizer-invite", "Association", "PoliNetwork"],
      [partner.sub, "collaboration-invite", "Partner association", "PoliNetwork"],
    ])
    const invite = t.mails[0].eventInvite!
    expect(await t.events.resolveInvite(invite)).toBe(owner.email)
    t.mails.length = 0

    const seen = await t.events.get(owner, id)
    expect(seen).toMatchObject({
      coOrganizer: true,
      canEdit: false,
      canSubmit: false,
      canWithdraw: false,
      organizerConsent: { decision: null, canRespond: true },
    })
    expect((await t.events.list(owner, associationId)).map((e) => e.id)).toEqual([id])
    // A collaborator of the organizer cannot answer for it, and the representatives cannot change the event.
    await expect(
      t.command(collaborator, id, { action: "respondCollaboration", associationId, accept: true })
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(t.command(owner, id, { action: "save", content: content() })).rejects.toMatchObject({
      code: "FORBIDDEN",
    })
    // It is not reviewed: the Direttivo publishes it directly, or waits for the answers.
    for (const command of [
      { action: "approve", note: "Urgente", overrideConsent: true },
      { action: "changes", note: "No" },
    ] as const)
      await expect(t.command(director, id, command)).rejects.toMatchObject({ code: "CONFLICT" })
    await expect(t.command(owner, id, { action: "publish" })).rejects.toMatchObject({ code: "FORBIDDEN" })

    await t.command(owner, id, { action: "respondCollaboration", associationId, accept: true })
    expect(t.rows.get(id)?.status).toBe("submitted")
    await t.command(partner, id, { action: "respondCollaboration", associationId: partnerId, accept: true })
    expect(t.rows.get(id)).toMatchObject({ status: "approved" })
    expect(t.rows.get(id)?.transitions.at(-1)).toMatchObject({ to: "approved", actorName: "PoliNetwork" })
    // The Direttivo member who sent it hears each answer.
    expect(t.mails.map((m) => [m.to, m.event?.outcome, m.event?.coOrganizerName])).toEqual([
      [director.email, "collaboration-confirmed", "Association"],
      [director.email, "collaboration-confirmed", "Partner association"],
    ])
    expect(t.mails.every((m) => !m.recipient)).toBe(true)
    const [online] = await t.events.upcoming()
    expect([online.associationId, online.associationName, online.coOrganizers.map((c) => c.name)]).toEqual([
      t.h.rows.get(associationId)!.legacyId,
      "Association",
      ["Partner association"],
    ])
  })

  it("publishes without the associations' answers only for the Master Admin, crediting them, emailing no one", async () => {
    const t = eventHarness()
    const associationId = await t.association()
    const partnerId = await withPartner(t)
    const id = randomUUID()
    await t.events.createAsPoliNetwork(director, {
      id,
      associationId,
      content: content({ coOrganizerIds: [partnerId] }),
    })
    // The Direttivo cannot name associations on the website without their answer.
    expect(await t.events.get(director, id)).toMatchObject({ canPublish: false })
    await expect(t.command(director, id, { action: "publish" })).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "Every association must answer before the event is published",
    })
    expect(await t.events.get(master, id)).toMatchObject({ canPublish: true })
    await t.command(master, id, { action: "publish" })
    expect(t.mails).toEqual([])
    const published = await t.events.get(director, id)
    expect(published).toMatchObject({
      status: "approved",
      canPublish: false,
      organizerConsent: { decision: "polinetwork", canRespond: false },
      coOrganizers: [{ id: partnerId, decision: "polinetwork", canRespond: false }],
    })
    expect(published.transitions.at(-1)).toMatchObject({
      to: "approved",
      note: "Pubblicato senza attendere la risposta di tutte le associazioni.",
    })
    const [online] = await t.events.upcoming()
    expect([online.associationName, online.coOrganizers.map((c) => c.name)]).toEqual([
      "Association",
      ["Partner association"],
    ])
    // The associations see it as theirs, read-only.
    expect(await t.events.get(owner, id)).toMatchObject({ coOrganizer: true, canEdit: false })
    // A change goes online at once, without asking again those that answered.
    await t.command(director, id, {
      action: "save",
      content: content({ coOrganizerIds: [partnerId], venue: "Aula A" }),
    })
    expect([t.rows.get(id)?.status, (await t.events.upcoming())[0].venue, t.mails]).toEqual(["approved", "Aula A", []])
  })

  it("lets the associations the Master Admin credited without an answer propose a change, and decline it later", async () => {
    const t = eventHarness()
    const associationId = await t.association()
    const partnerId = await withPartner(t)
    const id = randomUUID()
    await t.events.createAsPoliNetwork(director, {
      id,
      associationId,
      content: content({ coOrganizerIds: [partnerId] }),
    })
    await t.command(master, id, { action: "publish" })
    expect(await t.events.get(partner, id)).toMatchObject({
      canComment: true,
      canEdit: false,
      coOrganizers: [{ id: partnerId, decision: "polinetwork", canRespond: true }],
    })
    expect(await t.events.get(owner, id)).toMatchObject({
      organizerConsent: { decision: "polinetwork", canRespond: true },
    })
    await t.command(partner, id, { action: "comment", note: "Possiamo iniziare alle 19?", internal: false })
    expect(t.mails.map((m) => [m.to, m.event?.outcome, m.event?.coOrganizerName])).toEqual([
      [director.email, "change-proposal", "Partner association"],
      [master.email, "change-proposal", "Partner association"],
    ])
    await t.command(partner, id, { action: "respondCollaboration", associationId: partnerId, accept: false })
    expect(t.rows.get(id)?.status).toBe("approved")
    expect((await t.events.upcoming())[0].coOrganizers).toEqual([])
    // An organizer that declines is no longer named: the event stays online as PoliNetwork's.
    await t.command(owner, id, { action: "respondCollaboration", associationId, accept: false })
    expect((await t.events.upcoming())[0]).toMatchObject({ associationId: null, associationName: "PoliNetwork" })
    await expect(
      t.command(owner, id, { action: "respondCollaboration", associationId, accept: true })
    ).rejects.toMatchObject({ code: "CONFLICT" })
  })

  it("lets an association credited without an answer decline the version online after a change drops it or is withdrawn", async () => {
    const t = eventHarness()
    const partnerId = await withPartner(t)
    const third = await t.association()
    const id = randomUUID()
    await t.events.createAsPoliNetwork(director, {
      id,
      associationId: null,
      content: content({ coOrganizerIds: [partnerId] }),
    })
    await t.command(master, id, { action: "publish" })
    // The Direttivo replaces the partner with another association: the website still credits the partner meanwhile.
    await t.command(director, id, { action: "save", content: content({ coOrganizerIds: [third] }) })
    expect(t.rows.get(id)?.status).toBe("submitted")
    expect((await t.events.get(partner, id)).coOrganizers).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: partnerId, decision: "polinetwork", canRespond: true })])
    )
    await t.command(partner, id, { action: "respondCollaboration", associationId: partnerId, accept: false })
    expect((await t.events.upcoming())[0].coOrganizers).toEqual([])
    // The version being prepared does not name it again.
    expect(t.rows.get(id)?.collaborationDecisions).not.toHaveProperty(partnerId)

    // Withdrawn, the change keeps the website's version, and its credit can still be answered.
    const second = randomUUID()
    await t.events.createAsPoliNetwork(director, {
      id: second,
      associationId: null,
      content: content({ coOrganizerIds: [partnerId] }),
    })
    await t.command(master, second, { action: "publish" })
    await t.command(director, second, { action: "save", content: content({ coOrganizerIds: [partnerId, third] }) })
    await t.command(director, second, { action: "withdraw" })
    expect(t.rows.get(second)?.status).toBe("draft")
    expect(await t.events.get(partner, second)).toMatchObject({
      coOrganizers: expect.arrayContaining([
        expect.objectContaining({ id: partnerId, decision: "polinetwork", canRespond: true }),
      ]),
    })
    await t.command(partner, second, { action: "respondCollaboration", associationId: partnerId, accept: true })
    expect(t.rows.get(second)?.published?.collaborationDecisions[partnerId]).toBe("confirmed")
  })

  it("takes a Direttivo's event off the website when the organizer that declined it is archived", async () => {
    const t = eventHarness()
    const associationId = await t.association()
    const id = randomUUID()
    await t.events.createAsPoliNetwork(director, { id, associationId, content: content() })
    await t.command(master, id, { action: "publish" })
    await t.command(owner, id, { action: "respondCollaboration", associationId, accept: false })
    expect((await t.events.upcoming())[0]).toMatchObject({ associationName: "PoliNetwork" })
    t.h.rows.get(associationId)!.status = "archived"
    expect(await t.events.upcoming()).toEqual([])
  })

  it("asks an association a change of a published Direttivo's event newly names, keeping the version online", async () => {
    const t = eventHarness()
    const partnerId = await withPartner(t)
    const id = randomUUID()
    await t.events.createAsPoliNetwork(director, {
      id,
      associationId: null,
      content: content({ coOrganizerIds: [partnerId] }),
    })
    await t.command(director, id, { action: "submit" })
    await t.command(partner, id, { action: "respondCollaboration", associationId: partnerId, accept: true })
    expect(t.rows.get(id)?.status).toBe("approved")
    t.mails.length = 0

    const third = await t.association()
    await t.command(director, id, {
      action: "save",
      content: content({ coOrganizerIds: [partnerId, third], venue: "Aula Magna" }),
    })
    // Only the new association is asked; the partner's confirmation stands, and the website keeps the version it had.
    expect(t.rows.get(id)).toMatchObject({ status: "submitted", collaborationDecisions: { [partnerId]: "confirmed" } })
    expect(t.mails.map((m) => [m.eventInvite?.associationId, m.event?.outcome])).toEqual([
      [third, "collaboration-invite"],
    ])
    expect((await t.events.upcoming()).map((e) => [e.venue, e.coOrganizers.length])).toEqual([["Aula B.2.1", 1]])
    expect(await t.events.get(director, id)).toMatchObject({ canPublish: false })
    await t.command(owner, id, { action: "respondCollaboration", associationId: third, accept: true })
    expect((await t.events.upcoming()).map((e) => [e.venue, e.coOrganizers.length])).toEqual([["Aula Magna", 2]])
  })

  it("publishes a sent event once every association answered, without a co-organizer that declined, never with an organizer that declined", async () => {
    const t = eventHarness()
    const associationId = await t.association()
    const partnerId = await withPartner(t)
    const id = randomUUID()
    await t.events.createAsPoliNetwork(director, {
      id,
      associationId,
      content: content({ coOrganizerIds: [partnerId] }),
    })
    await t.command(director, id, { action: "submit" })
    await t.command(partner, id, { action: "respondCollaboration", associationId: partnerId, accept: false })
    await t.command(owner, id, { action: "respondCollaboration", associationId, accept: true })
    // A refusal stops the automatic publication; the Direttivo publishes without that association.
    expect(t.rows.get(id)?.status).toBe("submitted")
    t.mails.length = 0
    await t.command(director, id, { action: "publish" })
    expect(t.mails).toEqual([])
    expect(t.rows.get(id)?.collaborationDecisions).toEqual({ [associationId]: "confirmed", [partnerId]: "declined" })
    expect((await t.events.upcoming())[0].coOrganizers).toEqual([])
    // Invitations no longer open once it is published.
    await expect(
      t.command(partner, id, { action: "respondCollaboration", associationId: partnerId, accept: true })
    ).rejects.toMatchObject({ code: "CONFLICT" })

    const declined = randomUUID()
    await t.events.createAsPoliNetwork(director, { id: declined, associationId, content: content() })
    await t.command(director, declined, { action: "submit" })
    await t.command(owner, declined, { action: "respondCollaboration", associationId, accept: false })
    expect(await t.events.get(master, declined)).toMatchObject({ canPublish: false })
    await expect(t.command(master, declined, { action: "publish" })).rejects.toMatchObject({ code: "CONFLICT" })
    // Withdrawing keeps the refusal: not even the Master Admin publishes over it, until it is sent again.
    await t.command(director, declined, { action: "withdraw" })
    expect(t.rows.get(declined)).toMatchObject({
      status: "draft",
      collaborationDecisions: { [associationId]: "declined" },
    })
    await expect(t.command(master, declined, { action: "publish" })).rejects.toMatchObject({ code: "CONFLICT" })
    await t.command(director, declined, { action: "submit" })
    expect(t.rows.get(declined)?.collaborationDecisions).toEqual({})
  })

  it("no longer waits for a deleted co-organizer, nor brings it back with the published version", async () => {
    const t = eventHarness()
    const partnerId = await withPartner(t)
    const gone = await t.association()
    const id = randomUUID()
    await t.events.createAsPoliNetwork(director, {
      id,
      associationId: null,
      content: content({ coOrganizerIds: [partnerId, gone] }),
    })
    await t.command(director, id, { action: "submit" })
    await t.command(partner, id, { action: "respondCollaboration", associationId: partnerId, accept: true })
    await t.command(owner, id, { action: "respondCollaboration", associationId: gone, accept: true })
    expect(t.rows.get(id)?.published?.content.coOrganizerIds).toEqual([partnerId, gone])

    // A change waits for a newly named association; the deleted one is not asked and blocks nothing.
    const third = await t.association()
    t.h.rows.get(third)!.members = [{ sub: stranger.sub, name: stranger.name, role: "responsible", active: true }]
    await t.command(director, id, { action: "save", content: content({ coOrganizerIds: [partnerId, gone, third] }) })
    await t.h.command(staff, gone, { action: "delete", reason: "Chiusa" })
    await t.h.command(staff, third, { action: "delete", reason: "Chiusa" })
    expect(await t.events.get(director, id)).toMatchObject({ canPublish: true })
    // Cancelling brings back the published version, without the deleted association, even once it is restored.
    await t.command(director, id, { action: "cancel", note: "Rinviato" })
    await t.h.command(staff, gone, { action: "restore", reason: "Errore" })
    expect(t.rows.get(id)?.published).toMatchObject({
      content: { coOrganizerIds: [partnerId] },
      collaborationDecisions: { [partnerId]: "confirmed" },
    })
    expect(t.rows.get(id)?.content.coOrganizerIds).toEqual([partnerId])
  })

  it("publishes a Direttivo's event a merge leaves with every answer a confirmation, and skips a deleted one", async () => {
    const t = eventHarness()
    const partnerId = await withPartner(t)
    const source = await t.association()
    t.h.rows.get(source)!.members = [{ sub: stranger.sub, name: stranger.name, role: "responsible", active: true }]
    const deleted = randomUUID()
    const id = randomUUID()
    for (const event of [deleted, id]) {
      await t.events.createAsPoliNetwork(director, {
        id: event,
        associationId: null,
        content: content({ coOrganizerIds: [partnerId, source] }),
      })
      await t.command(director, event, { action: "submit" })
      await t.command(partner, event, { action: "respondCollaboration", associationId: partnerId, accept: true })
    }
    await t.command(director, deleted, { action: "delete", note: "Doppione" })
    // The source has not answered, the destination has: the merge leaves nothing to wait for.
    const merged = await t.h.service.command(staff, {
      action: "merge",
      destinationId: partnerId,
      reason: "Doppione",
      id: source,
      revision: t.h.rows.get(source)!.revision,
      commandId: randomUUID(),
    })
    expect(merged.movedEvents?.map((e) => e.id)).toContain(id)
    expect(t.rows.get(id)).toMatchObject({ status: "approved", content: { coOrganizerIds: [partnerId] } })
    expect(t.rows.get(id)?.transitions.at(-1)).toMatchObject({ to: "approved", actorName: "PoliNetwork" })
    expect((await t.events.upcoming()).map((e) => e.id)).toEqual([id])
  })

  it("publishes a sent event that has started, until it is over", async () => {
    const t = eventHarness()
    const partnerId = await withPartner(t)
    const id = randomUUID()
    await t.events.createAsPoliNetwork(director, {
      id,
      associationId: null,
      content: content({ coOrganizerIds: [partnerId] }),
    })
    await t.command(director, id, { action: "submit" })
    await t.command(partner, id, { action: "respondCollaboration", associationId: partnerId, accept: false })
    const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString()
    t.rows.get(id)!.content = content({ coOrganizerIds: [partnerId], startsAt: ago(1), endsAt: ago(-2) })
    await t.command(director, id, { action: "publish" })
    expect(t.rows.get(id)?.status).toBe("approved")
  })

  it("asks again an association a published Direttivo's event names again after dropping it", async () => {
    const t = eventHarness()
    const partnerId = await withPartner(t)
    const id = randomUUID()
    await t.events.createAsPoliNetwork(director, {
      id,
      associationId: null,
      content: content({ coOrganizerIds: [partnerId] }),
    })
    await t.command(director, id, { action: "submit" })
    await t.command(partner, id, { action: "respondCollaboration", associationId: partnerId, accept: true })
    await t.command(director, id, { action: "save", content: content() })
    expect(t.rows.get(id)).toMatchObject({ status: "approved", collaborationDecisions: {} })
    t.mails.length = 0
    await t.command(director, id, { action: "save", content: content({ coOrganizerIds: [partnerId] }) })
    expect(t.rows.get(id)?.status).toBe("submitted")
    expect(t.mails.map((m) => [m.eventInvite?.associationId, m.event?.outcome])).toEqual([
      [partnerId, "collaboration-invite"],
    ])
  })

  it("publishes after a merge an event that waited only for an association deleted since", async () => {
    const t = eventHarness()
    const partnerId = await withPartner(t)
    const source = await t.association()
    const gone = await t.association()
    const id = randomUUID()
    await t.events.createAsPoliNetwork(director, {
      id,
      associationId: null,
      content: content({ coOrganizerIds: [partnerId, source, gone] }),
    })
    await t.command(director, id, { action: "submit" })
    await t.command(partner, id, { action: "respondCollaboration", associationId: partnerId, accept: true })
    await t.h.command(staff, gone, { action: "delete", reason: "Chiusa" })
    await t.h.command(staff, source, { action: "merge", destinationId: partnerId, reason: "Doppione" })
    expect(t.rows.get(id)).toMatchObject({ status: "approved", content: { coOrganizerIds: [partnerId] } })
  })

  it("refuses an answer from a page opened before a merge changed the event", async () => {
    const t = eventHarness()
    const associationId = await t.association()
    const partnerId = await withPartner(t)
    const source = await t.association()
    t.h.rows.get(source)!.members = [{ sub: stranger.sub, name: stranger.name, role: "responsible", active: true }]
    const id = await t.submitted(associationId, { coOrganizerIds: [partnerId, source] })
    const seen = t.rows.get(id)!.revision
    await t.h.command(staff, source, { action: "merge", destinationId: partnerId, reason: "Doppione" })
    await expect(
      t.events.command(partner, {
        id,
        revision: seen,
        action: "respondCollaboration",
        associationId: partnerId,
        accept: true,
      })
    ).rejects.toMatchObject({ code: "CONFLICT" })
    await t.command(partner, id, { action: "respondCollaboration", associationId: partnerId, accept: true })
    expect(t.rows.get(id)?.collaborationDecisions).toEqual({ [partnerId]: "confirmed" })
  })

  it("finds the event a retried creation made, even if its organizer was suspended since", async () => {
    const t = eventHarness()
    const associationId = await t.association()
    const id = randomUUID()
    const input = { id, associationId, content: content() }
    await t.events.createAsPoliNetwork(director, input)
    t.h.rows.get(associationId)!.status = "suspended"
    expect(await t.events.createAsPoliNetwork(director, input)).toEqual({
      id,
      replayed: true,
    })
  })

  it("refuses an inactive association as the organizer", async () => {
    const t = eventHarness()
    const associationId = await t.association()
    t.h.rows.get(associationId)!.status = "suspended"
    await expect(
      t.events.createAsPoliNetwork(director, { id: randomUUID(), associationId, content: content() })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
  })
})

describe("A published event", () => {
  it("is deleted only by a responsible, even once a withdrawn change makes it a draft", async () => {
    const t = eventHarness()
    const associationId = await t.association()
    const id = randomUUID()
    await t.events.create(collaborator, { id, associationId, content: content() })
    await t.command(owner, id, { action: "submit" })
    await t.command(staff, id, { action: "approve", note: "" })
    await t.command(owner, id, { action: "save", content: content({ venue: "Aula A" }) })
    await t.command(owner, id, { action: "withdraw" })
    expect(t.rows.get(id)?.status).toBe("draft")
    expect(await t.events.get(collaborator, id)).toMatchObject({ canDelete: false })
    await expect(t.command(collaborator, id, { action: "delete", note: "" })).rejects.toMatchObject({
      code: "FORBIDDEN",
    })
  })
})

describe("An invitation to a suspended co-organizer", () => {
  it("waits until the association is reactivated", async () => {
    const t = eventHarness()
    const associationId = await t.association()
    const partnerId = await t.association()
    t.h.rows.get(partnerId)!.members = [{ sub: partner.sub, name: partner.name, role: "responsible", active: true }]
    const id = randomUUID()
    await t.events.create(owner, { id, associationId, content: content({ coOrganizerIds: [partnerId] }) })
    await t.command(owner, id, { action: "submit" })
    const invite = t.mails.find((m) => m.eventInvite)!.eventInvite!
    t.h.rows.get(partnerId)!.status = "suspended"
    expect(await t.events.resolveInvite(invite)).toEqual({ paused: true })
    t.h.rows.get(partnerId)!.status = "active"
    expect(await t.events.resolveInvite(invite)).toBe(partner.email)
  })
})
