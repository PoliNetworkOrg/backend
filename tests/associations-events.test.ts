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

  it("shows the event to co-organizers read-only and lists only published co-organizers on the website", async () => {
    const t = eventHarness()
    const associationId = await t.association()
    const partnerId = await t.association()
    const partnerRecord = t.h.rows.get(partnerId)!
    partnerRecord.profile = { ...profile, name: "Partner association" }
    partnerRecord.published = partnerRecord.profile
    partnerRecord.members.push({ sub: partner.sub, name: partner.name, role: "responsible", active: true })
    const id = await t.submitted(associationId, { coOrganizerIds: [partnerId] })
    const seen = await t.events.get(partner, id)
    expect(seen).toMatchObject({ coOrganizer: true, canEdit: false, canDelete: false, canComment: false })
    expect((await t.events.list(partner, partnerId)).map((e) => e.id)).toEqual([id])
    await expect(t.command(partner, id, { action: "withdraw" })).rejects.toMatchObject({ code: "FORBIDDEN" })
    await t.command(staff, id, { action: "approve", note: "" })
    expect((await t.events.upcoming())[0].coOrganizers).toEqual([
      { id: partnerRecord.legacyId, name: "Partner association" },
    ])
    partnerRecord.published = null
    expect((await t.events.upcoming())[0].coOrganizers).toEqual([])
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
