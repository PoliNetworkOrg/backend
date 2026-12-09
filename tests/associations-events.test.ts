import { randomUUID } from "node:crypto"
import { describe, expect, it } from "vitest"
import { collaborator, content, eventHarness, owner, partner, profile, staff, stranger } from "./associations-fixture"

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

  it("sends a changed approved event back to PoliNetwork and off the website until approved again", async () => {
    const t = eventHarness()
    const associationId = await t.association()
    const id = await t.submitted(associationId)
    await t.command(staff, id, { action: "approve", note: "" })
    await expect(
      t.command(collaborator, id, { action: "save", content: content({ venue: "Aula Magna" }) })
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    await t.command(owner, id, { action: "save", content: content({ venue: "Aula Magna" }) })
    expect(t.rows.get(id)?.status).toBe("submitted")
    expect(await t.events.upcoming()).toEqual([])
    await t.command(staff, id, { action: "approve", note: "" })
    expect((await t.events.upcoming())[0].venue).toBe("Aula Magna")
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
    await expect(t.events.get(partner, id)).rejects.toMatchObject({ code: "NOT_FOUND" })
    await t.command(owner, id, { action: "submit" })
    expect(await t.events.resolveInvite(firstInvite)).toBeNull()
    expect(await t.events.resolveInvite(t.mails.at(-1)!.eventInvite!)).toBe(partner.email)
    await respond(true)
    await approve()
    await t.command(owner, id, {
      action: "save",
      content: content({ coOrganizerIds: [partnerId], venue: "Aula Magna" }),
    })
    expect(await t.events.upcoming()).toEqual([])
    expect((await t.events.get(partner, id)).coOrganizers[0]).toMatchObject({ decision: null, canRespond: true })
    await expect(approve()).rejects.toMatchObject({ code: "CONFLICT" })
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
    await t.events.command(staff, { id, revision, action: "approve", note: "" })
    await expect(t.events.command(staff, { id, revision, action: "approve", note: "" })).rejects.toMatchObject({
      code: "CONFLICT",
    })
  })
})
