import { randomUUID } from "node:crypto"
import { describe, expect, it } from "vitest"
import { MAX_REPRESENTATIVES } from "@/associations/service"
import {
  collaborator,
  content,
  eventHarness,
  harness,
  owner,
  partner,
  profile,
  staff,
  stranger,
} from "./associations-fixture"

describe("The Direttivo's direct changes to an association", () => {
  it("publishes a profile in one step, never for a representative", async () => {
    const h = harness()
    const id = await h.registered()
    const next = { ...profile, name: "Nuovo nome" }
    await expect(h.command(owner, id, { action: "publish", profile: next, note: "" })).rejects.toMatchObject({
      code: "FORBIDDEN",
    })
    await expect(
      h.command(staff, id, { action: "publish", profile: { ...next, descriptionEn: "" }, note: "" })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await h.command(staff, id, { action: "publish", profile: next, note: "Nome aggiornato" })
    const r = await h.service.get(staff, id)
    expect([r.profile.name, r.publishedProfile?.name]).toEqual(["Nuovo nome", "Nuovo nome"])
    expect((await h.service.directory()).map((a) => a.name)).toEqual(["Nuovo nome"])
    expect(r.events.at(-1)).toMatchObject({ action: "Profile published by PoliNetwork", detail: "Nome aggiornato" })
  })

  it("changes a role directly, keeping a responsible", async () => {
    const h = harness()
    const id = await h.registered()
    h.rows.get(id)!.members.push({ sub: collaborator.sub, name: collaborator.name, role: "collaborator", active: true })
    // The last responsible cannot step down before another is named.
    await expect(
      h.command(staff, id, { action: "role", sub: owner.sub, role: "collaborator", reason: "Passaggio" })
    ).rejects.toMatchObject({ code: "CONFLICT", message: "Name another responsible first" })
    await expect(
      h.command(owner, id, { action: "role", sub: collaborator.sub, role: "responsible", reason: "Io" })
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    // A pending proposal for the same change is settled by it.
    await h.command(owner, id, {
      action: "membership",
      sub: collaborator.sub,
      role: "responsible",
      remove: false,
      explanation: "Promozione",
    })
    await h.command(staff, id, { action: "role", sub: collaborator.sub, role: "responsible", reason: "Passaggio" })
    await h.command(staff, id, { action: "role", sub: owner.sub, role: "collaborator", reason: "Passaggio" })
    const r = h.rows.get(id)!
    expect(r.members.map((m) => [m.sub, m.role])).toEqual([
      [owner.sub, "collaborator"],
      [collaborator.sub, "responsible"],
    ])
    expect(r.requests.at(-1)).toMatchObject({ kind: "membership", status: "withdrawn" })
  })

  it("adds an existing account as a representative at once, and emails it", async () => {
    const h = harness()
    const id = await h.registered()
    h.mails.length = 0
    await expect(
      h.command(staff, id, { action: "add", email: "nobody@example.org", role: "collaborator", reason: "Nuovo" })
    ).rejects.toMatchObject({ code: "NOT_FOUND" })
    await expect(
      h.command(owner, id, { action: "add", email: partner.email!, role: "collaborator", reason: "Nuovo" })
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    await h.command(staff, id, { action: "add", email: "Partner@Example.org", role: "responsible", reason: "Nuovo" })
    expect(h.rows.get(id)!.members.at(-1)).toEqual({
      sub: partner.sub,
      name: partner.name,
      role: "responsible",
      active: true,
    })
    expect(h.mails.map((m) => [m.to, m.recipient?.sub])).toEqual([[partner.email, partner.sub]])
    await expect(
      h.command(staff, id, { action: "add", email: partner.email!, role: "collaborator", reason: "Di nuovo" })
    ).rejects.toMatchObject({ code: "CONFLICT" })
    // The representative can act straight away.
    await h.command(partner, id, { action: "save", requestId: null, profile, explanation: "Bozza" })
  })

  it("adds no one past the representative cap", async () => {
    const h = harness()
    const id = await h.registered()
    const r = h.rows.get(id)!
    for (let i = r.members.length; i < MAX_REPRESENTATIVES; i++)
      r.members.push({ sub: `member-${i}`, name: `Member ${i}`, role: "collaborator", active: true })
    await expect(
      h.command(staff, id, { action: "add", email: stranger.email!, role: "collaborator", reason: "Nuovo" })
    ).rejects.toMatchObject({ code: "CONFLICT" })
  })

  it("deletes an association without erasing it, and restores it archived", async () => {
    const h = harness()
    const id = await h.registered()
    await h.command(staff, id, { action: "publish", profile, note: "" })
    await h.command(owner, id, { action: "save", requestId: null, profile, explanation: "Bozza" })
    await expect(h.command(owner, id, { action: "delete", reason: "No" })).rejects.toMatchObject({
      code: "FORBIDDEN",
    })
    await h.command(staff, id, { action: "delete", reason: "Doppione" })
    const r = h.rows.get(id)!
    expect([r.status, r.published, r.members.some((m) => m.active)]).toEqual(["archived", null, false])
    expect(r.requests.every((q) => !["draft", "submitted", "changes"].includes(q.status))).toBe(true)
    expect(await h.service.directory()).toEqual([])
    // Gone for everyone but the approvers, who see it as deleted and can change nothing but the note.
    await expect(h.service.get(owner, id)).rejects.toMatchObject({ code: "NOT_FOUND" })
    expect((await h.service.list(owner)).associations).toEqual([])
    expect((await h.service.get(staff, id)).deletedAt).not.toBeNull()
    await expect(
      h.command(staff, id, { action: "status", status: "active", hide: false, reason: "Riattiva" })
    ).rejects.toMatchObject({ code: "CONFLICT", message: "Restore the association first" })
    await h.command(staff, id, { action: "note", note: "Era un doppione di Beta" })

    await h.command(staff, id, { action: "restore", reason: "Errore" })
    const restored = await h.service.get(staff, id)
    expect([restored.deletedAt, restored.status, restored.members.some((m) => m.active)]).toEqual([
      null,
      "archived",
      false,
    ])
    await expect(h.command(staff, id, { action: "restore", reason: "Ancora" })).rejects.toMatchObject({
      code: "CONFLICT",
    })
  })

  it("deletes an unapproved registration, such as spam", async () => {
    const h = harness()
    const { id } = await h.service.create(stranger, {
      profile,
      explanation: "Spam",
      submit: true,
      commandId: randomUUID(),
    })
    await h.command(staff, id, { action: "delete", reason: "Spam" })
    expect(h.rows.get(id)).toMatchObject({ status: "pending", requests: [{ status: "withdrawn" }] })
    expect((await h.service.list(staff)).requests.filter((q) => q.status === "submitted")).toEqual([])
    await expect(h.service.get(stranger, id)).rejects.toMatchObject({ code: "NOT_FOUND" })
  })
})

describe("Merging and deleting associations with calendar events", () => {
  it("merges an association into another: representatives and events move, the source is deleted", async () => {
    const t = eventHarness()
    const source = await t.association()
    const destination = await t.association()
    const third = await t.association()
    const d = t.h.rows.get(destination)!
    d.members = [{ sub: partner.sub, name: partner.name, role: "responsible", active: true }]
    const own = randomUUID()
    await t.events.create(owner, { id: own, associationId: source, content: content({ coOrganizerIds: [third] }) })
    const shared = randomUUID()
    await t.events.create(owner, {
      id: shared,
      associationId: third,
      content: content({ coOrganizerIds: [source, destination] }),
    })

    await expect(
      t.h.command(staff, source, { action: "merge", destinationId: source, reason: "Doppione" })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await expect(
      t.h.command(owner, source, { action: "merge", destinationId: destination, reason: "Doppione" })
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    await t.h.command(staff, source, { action: "merge", destinationId: destination, reason: "Doppione" })

    expect(t.h.rows.get(source)).toMatchObject({ mergedInto: destination, status: "archived", published: null })
    expect(t.h.rows.get(destination)!.members.map((m) => [m.sub, m.role, m.active])).toEqual([
      [partner.sub, "responsible", true],
      [owner.sub, "responsible", true],
      [collaborator.sub, "collaborator", true],
    ])
    expect(t.rows.get(own)?.associationId).toBe(destination)
    // Named once, as co-organizer.
    expect(t.rows.get(shared)?.content.coOrganizerIds).toEqual([destination])
    // Its own events are listed there; one it co-organizes, once sent.
    expect((await t.events.list(staff, destination)).map((e) => e.id)).toEqual([own])
    // A merged association stays merged.
    await expect(t.h.command(staff, source, { action: "restore", reason: "No" })).rejects.toMatchObject({
      code: "CONFLICT",
    })
  })

  it("hides a deleted association's events, and brings them back with it", async () => {
    const t = eventHarness()
    const id = await t.association()
    const partnerId = await t.association()
    const own = randomUUID()
    await t.events.create(owner, { id: own, associationId: id, content: content() })
    const other = randomUUID()
    await t.events.create(owner, { id: other, associationId: partnerId, content: content({ coOrganizerIds: [id] }) })

    await t.h.command(staff, id, { action: "delete", reason: "Chiusa" })
    expect((await t.events.queue(staff)).map((e) => e.id)).toEqual([other])
    await expect(t.events.get(staff, own)).rejects.toMatchObject({ code: "NOT_FOUND" })
    expect((await t.events.get(staff, other)).coOrganizers).toEqual([])

    await t.h.command(staff, id, { action: "restore", reason: "Errore" })
    expect((await t.events.get(staff, own)).id).toBe(own)
  })
})
