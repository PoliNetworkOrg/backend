import { randomUUID } from "node:crypto"
import { describe, expect, it } from "vitest"
import { MAX_REPRESENTATIVES } from "@/associations/service"
import {
  collaborator,
  content,
  eventHarness,
  harness,
  outsider,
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
    expect((await h.service.directory(owner)).map((a) => a.name)).toEqual(["Nuovo nome"])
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

  it("answers a retried add without the directory, keeps the address out of the history and names the change", async () => {
    let lookups = 0
    const h = harness({
      findAccount: async (email) => {
        lookups++
        if (lookups > 1) throw new Error("directory down")
        return email === partner.email ? { sub: partner.sub, name: partner.name, email: partner.email } : null
      },
    })
    const id = await h.registered()
    const add = {
      action: "add",
      email: partner.email!,
      role: "collaborator",
      reason: "Nuovo",
      id,
      revision: h.rows.get(id)!.revision,
      commandId: randomUUID(),
    } as const
    expect(await h.service.command(staff, add)).toMatchObject({
      replayed: false,
      before: { sub: partner.sub, role: null },
      after: { sub: partner.sub, role: "collaborator" },
    })
    expect(await h.service.command(staff, add)).toEqual({ id, replayed: true })
    expect(lookups).toBe(1)
    const history = h.rows.get(id)!.events.at(-1)!
    expect(history).toMatchObject({ action: "Representative added by PoliNetwork" })
    expect(history.detail).not.toContain(partner.email!)
  })

  it("counts the request of the account it adds as the place it takes", async () => {
    const h = harness()
    const id = await h.registered()
    const r = h.rows.get(id)!
    for (let i = r.members.length; i < MAX_REPRESENTATIVES - 1; i++)
      r.members.push({ sub: `member-${i}`, name: `Member ${i}`, role: "collaborator", active: true })
    await h.command(partner, id, { action: "access", explanation: "Faccio parte del direttivo" })
    await h.command(staff, id, { action: "add", email: partner.email!, role: "collaborator", reason: "Verificato" })
    expect(h.rows.get(id)!.members.filter((m) => m.active)).toHaveLength(MAX_REPRESENTATIVES)
    expect(h.rows.get(id)!.requests.at(-1)).toMatchObject({ kind: "access", status: "withdrawn" })
  })

  it("closes an invitation not yet accepted by the address it adds, freeing its place", async () => {
    const h = harness()
    const id = await h.registered()
    const r = h.rows.get(id)!
    for (let i = r.members.length; i < MAX_REPRESENTATIVES - 1; i++)
      r.members.push({ sub: `member-${i}`, name: `Member ${i}`, role: "collaborator", active: true })
    await h.command(owner, id, {
      action: "invite",
      email: "Partner@Example.org",
      role: "collaborator",
      explanation: "Nuovo collaboratore",
    })
    await h.command(staff, id, { action: "add", email: partner.email!, role: "collaborator", reason: "Verificato" })
    expect(h.rows.get(id)!.members.filter((m) => m.active)).toHaveLength(MAX_REPRESENTATIVES)
    expect(h.rows.get(id)!.requests.at(-1)).toMatchObject({ membershipSource: "invite", status: "withdrawn" })
  })

  it("names the role it changes, and publishes no profile of a suspended association", async () => {
    const h = harness()
    const id = await h.registered()
    h.rows.get(id)!.members.push({ sub: collaborator.sub, name: collaborator.name, role: "collaborator", active: true })
    expect(
      await h.service.command(staff, {
        action: "role",
        sub: collaborator.sub,
        role: "responsible",
        reason: "Passaggio",
        id,
        revision: h.rows.get(id)!.revision,
        commandId: randomUUID(),
      })
    ).toMatchObject({ before: { sub: collaborator.sub, role: "collaborator" }, after: { role: "responsible" } })
    h.rows.get(id)!.status = "suspended"
    await expect(h.command(staff, id, { action: "publish", profile, note: "" })).rejects.toMatchObject({
      code: "CONFLICT",
      message: "Reactivate the association before approving changes",
    })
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
    expect(await h.service.directory(owner)).toEqual([])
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
    // Nothing tells anyone but the approvers that it was deleted.
    await expect(h.command(outsider, id, { action: "access", explanation: "Vorrei entrare" })).rejects.toMatchObject({
      code: "NOT_FOUND",
    })
    // Not even with a revision from before the deletion.
    await expect(
      h.service.command(outsider, {
        action: "access",
        explanation: "Vorrei entrare",
        id,
        revision: h.rows.get(id)!.revision - 1,
        commandId: randomUUID(),
      })
    ).rejects.toMatchObject({ code: "NOT_FOUND" })

    // Restored by mistake or not, the application comes back waiting for review, as it was.
    await h.command(staff, id, { action: "restore", reason: "Non era spam" })
    expect(h.rows.get(id)).toMatchObject({ status: "pending", requests: [{ status: "submitted", response: "" }] })
    expect(h.rows.get(id)!.deletionClosed).toBeUndefined()
    expect((await h.service.list(staff)).requests.map((q) => q.status)).toEqual(["submitted"])
    await h.command(staff, id, {
      action: "review",
      requestId: h.rows.get(id)!.requests[0].id,
      decision: "approve",
      reason: "Verificata",
    })
    expect(h.rows.get(id)).toMatchObject({ registered: true, status: "active" })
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

  it("asks the destination in place of the source, counts pending representatives, and names the moved events", async () => {
    const t = eventHarness()
    const source = await t.association()
    const destination = await t.association()
    const owning = await t.association()
    t.h.rows.get(destination)!.members = [{ sub: partner.sub, name: partner.name, role: "responsible", active: true }]
    t.h.rows.get(owning)!.members = [{ sub: stranger.sub, name: stranger.name, role: "responsible", active: true }]
    const waiting = randomUUID()
    await t.events.create(stranger, {
      id: waiting,
      associationId: owning,
      content: content({ coOrganizerIds: [source] }),
    })
    await t.command(stranger, waiting, { action: "submit" })
    t.mails.length = 0

    // Destination full once those awaiting approval count: the merge is refused.
    const d = t.h.rows.get(destination)!
    for (let i = 0; i < MAX_REPRESENTATIVES - 3; i++)
      d.members.push({ sub: `member-${i}`, name: `Member ${i}`, role: "collaborator", active: true })
    await t.h.command(outsider, destination, { action: "access", explanation: "Ci sono anch'io" })
    await expect(
      t.h.command(staff, source, { action: "merge", destinationId: destination, reason: "Doppione" })
    ).rejects.toMatchObject({ code: "CONFLICT" })
    // A change replaces the stored record: free a place in the current one.
    t.h.rows.get(destination)!.members.splice(-1)

    const merged = await t.h.service.command(staff, {
      action: "merge",
      destinationId: destination,
      reason: "Doppione",
      id: source,
      revision: t.h.rows.get(source)!.revision,
      commandId: randomUUID(),
    })
    expect(merged).toMatchObject({
      id: destination,
      after: { deleted: true, mergedInto: destination },
      movedEvents: [{ id: waiting, invite: true, waiting: true }],
    })
    // The destination's responsibles are asked: the source's invitation went to an association that no longer exists.
    expect(t.rows.get(waiting)?.content.coOrganizerIds).toEqual([destination])
    expect(t.mails.map((m) => [m.eventInvite?.associationId, m.eventInvite?.recipientSub]).sort()).toEqual([
      [destination, owner.sub],
      [destination, partner.sub],
    ])
    expect(await t.events.resolveInvite(t.mails[0].eventInvite!)).toBeTruthy()
  })

  it("drops a deleted co-organizer from an event when it next changes, so that it blocks nothing", async () => {
    const t = eventHarness()
    const id = await t.association()
    const gone = await t.association()
    const event = randomUUID()
    await t.events.create(owner, { id: event, associationId: id, content: content({ coOrganizerIds: [gone] }) })
    await t.h.command(staff, gone, { action: "delete", reason: "Chiusa" })
    const seen = await t.events.get(owner, event)
    expect([seen.content.coOrganizerIds, seen.coOrganizers]).toEqual([[], []])
    // An older page still naming it saves; sending needs nothing from it.
    await t.command(owner, event, { action: "save", content: content({ coOrganizerIds: [gone], venue: "Aula C" }) })
    await t.command(owner, event, { action: "submit" })
    expect(t.rows.get(event)).toMatchObject({ status: "submitted", content: { coOrganizerIds: [], venue: "Aula C" } })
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
