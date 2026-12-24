import { randomUUID } from "node:crypto"
import type { Actor } from "@polinetwork/auth-kit"
import { beforeAll, describe, expect, it, vi } from "vitest"
import {
  type Contact,
  commandSchema,
  MAX_OTHER_CONTACTS,
  MAX_PUBLIC_CONTACTS,
  type Profile,
} from "@/associations/contract"
import { ownUpcoming } from "@/associations/events"
import { handoverChecklist, type OpenWork } from "@/associations/handover"
import { mergeAccountInto } from "@/associations/merge"
import type { Viewer } from "@/associations/service"
import type { Context } from "@/trpc"
import { collaborator, eventHarness, harness, outsider, owner, partner, profile, staff } from "./associations-fixture"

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
const contact = (patch: Partial<Contact> = {}): Contact => ({
  id: randomUUID(),
  function: "events",
  label: "Ufficio eventi",
  email: "eventi@private.example.org",
  name: "",
  phone: "",
  visibility: "polinetwork",
  linkedSub: null,
  ...patch,
})
const add = (h: Harness, id: string, v: Viewer, role: "responsible" | "collaborator") =>
  h.command(staff, id, { action: "add", email: v.email!, role, reason: "Known" })
const start = (h: Harness, id: string, v = owner) => h.command(v, id, { action: "handoverStart" })
const confirm = (h: Harness, id: string, step: "contacts" | "openItems", contactIds: string[] = [], v = owner) =>
  h.command(v, id, { action: "handoverConfirm", step, contactIds })
const complete = (h: Harness, id: string, leave: boolean, v = owner) =>
  h.command(v, id, { action: "handoverComplete", leave })
const cancel = (h: Harness, id: string, v: Viewer, reason = "") =>
  h.command(v, id, { action: "handoverCancel", reason })
const history = (h: Harness, id: string) =>
  h.rows
    .get(id)!
    .events.filter((e) => e.action.startsWith("handover."))
    .map((e) => [e.action, e.detail && JSON.parse(e.detail)])
/** An association with the owner's handover started, and the partner responsible too. */
async function started() {
  const h = harness()
  const id = await h.registered()
  await add(h, id, partner, "responsible")
  await start(h, id)
  return { h, id }
}

describe("Starting a handover", () => {
  it("takes an active responsible of an active association, once", async () => {
    const h = harness()
    const id = await h.registered()
    await add(h, id, collaborator, "collaborator")
    for (const v of [collaborator, staff])
      await expect(start(h, id, v)).rejects.toMatchObject({
        code: "FORBIDDEN",
        message: "Only an active responsible can start a handover",
      })
    await expect(start(h, id, outsider)).rejects.toMatchObject({ code: "NOT_FOUND" })
    await h.command(staff, id, { action: "status", status: "suspended", hide: false, reason: "Paused" })
    await expect(start(h, id)).rejects.toMatchObject({
      code: "CONFLICT",
      message: "Reactivate the association before starting a handover",
    })
    await h.command(staff, id, { action: "status", status: "active", hide: false, reason: "Back" })
    await start(h, id)
    await expect(start(h, id)).rejects.toMatchObject({
      code: "CONFLICT",
      message: "A handover is already in progress",
    })
    expect(h.rows.get(id)!.handover).toMatchObject({
      outgoingSub: owner.sub,
      contactsConfirmedAt: null,
      openItemsReviewedAt: null,
    })
    // No representation changed.
    expect(h.rows.get(id)!.members.map((m) => [m.sub, m.role, m.active])).toEqual([
      [owner.sub, "responsible", true],
      [collaborator.sub, "collaborator", true],
    ])
    expect(history(h, id)).toEqual([["handover.started", ""]])
  })

  it("is refused to everyone else at every later step", async () => {
    const { h, id } = await started()
    await add(h, id, collaborator, "collaborator")
    for (const v of [collaborator, partner])
      for (const act of [
        () => confirm(h, id, "openItems", [], v),
        () => complete(h, id, false, v),
        () => cancel(h, id, v, "Not mine"),
      ])
        await expect(act()).rejects.toMatchObject({
          code: "FORBIDDEN",
          message: "Only the outgoing responsible can continue the handover",
        })
    // An approver only closes it.
    await expect(confirm(h, id, "openItems", [], staff)).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(complete(h, id, false, staff)).rejects.toMatchObject({ code: "FORBIDDEN" })
    await cancel(h, id, owner)
    for (const act of [
      () => confirm(h, id, "openItems"),
      () => complete(h, id, false),
      () => cancel(h, id, staff, "x"),
    ])
      await expect(act()).rejects.toMatchObject({ code: "CONFLICT", message: "No handover is in progress" })
  })
})

describe("What a handover shows", () => {
  it("the handover to the insiders, the checklist to who started it, the badge to approvers", async () => {
    const { h, id } = await started()
    await add(h, id, collaborator, "collaborator")
    const handover = h.rows.get(id)!.handover
    const read = async (v: Viewer) => {
      const d = await h.service.get(v, id)
      return [d.handover, !!d.handoverChecklist, d.handoverOngoing]
    }
    expect(await read(owner)).toEqual([handover, true, false])
    expect(await read(partner)).toEqual([handover, false, false])
    expect(await read(collaborator)).toEqual([handover, false, false])
    expect(await read(staff)).toEqual([handover, false, true])
    expect((await h.service.list(staff)).associations.map((a) => a.handoverOngoing)).toEqual([true])
    // An applicant reads the association without it.
    await h.command(outsider, id, { action: "access", explanation: "I represent it" })
    expect(await read(outsider)).toEqual([null, false, false])
  })

  it("lists the personal contacts, the possible successors and the work still open", async () => {
    const h = harness()
    const id = await h.registered()
    await add(h, id, collaborator, "collaborator")
    const linked = contact({ linkedSub: owner.sub })
    const named = contact({ name: "Nome" })
    const reachable = contact({ phone: "+39 333 0000000" })
    await h.command(owner, id, { action: "contacts", contacts: [linked, named, reachable, contact()] })
    await start(h, id)
    await h.command(owner, id, {
      action: "invite",
      email: partner.email!,
      role: "responsible",
      explanation: "Next year",
    })
    await h.command(owner, id, {
      action: "membership",
      sub: collaborator.sub,
      role: "responsible",
      remove: false,
      explanation: "Elected",
    })
    await h.command(owner, id, { action: "invite", email: "helper@example.org", role: "collaborator", explanation: "" })
    // Between the Direttivo and the person invited: it stays there.
    await h.command(staff, id, { action: "invite", email: "secret@example.org", role: "responsible", explanation: "" })
    await h.command(owner, id, { action: "save", requestId: null, profile, explanation: "New text" })
    const r = h.rows.get(id)!
    const statuses = ["draft", "submitted", "changes_requested", "approved", "scheduled", "published", "rejected"]
    const work: OpenWork = {
      events: statuses.map((status) => ({ id: randomUUID(), title: "Serata", status })),
      promotions: statuses.map((status) => ({ id: randomUUID(), title: "Post", status })),
    }
    const { requests } = await h.service.get(owner, id)
    const checklist = handoverChecklist(r, r.handover!, requests, work)
    expect(checklist.successorReady).toBe(false)
    expect(checklist.personalContacts).toEqual([linked.id, named.id, reachable.id])
    expect(checklist.pendingSuccessors.map(({ kind, name, status }) => [kind, name, status])).toEqual([
      ["invitation", partner.email, "submitted"],
      ["role", collaborator.name, "submitted"],
    ])
    expect(checklist.openItems.profileRequests).toEqual([
      { id: r.requests.at(-1)!.id, title: profile.name, status: "draft" },
    ])
    expect(checklist.openItems.events.map((e) => e.status)).toEqual(statuses.slice(0, 3))
    expect(checklist.openItems.promotions.map((p) => p.status)).toEqual(statuses.slice(0, 5))
    // The one a client reads, without the parts only the wiring provides.
    expect((await h.service.get(owner, id)).handoverChecklist).toEqual({
      ...checklist,
      openItems: { ...checklist.openItems, events: [], promotions: [] },
    })
    // An invitation no one can accept any more is not a successor on the way.
    r.invitations = r.invitations.map((i) => ({ ...i, expiresAt: "2020-01-01T00:00:00.000Z" }))
    expect(handoverChecklist(r, r.handover!, requests, work).pendingSuccessors.map((s) => s.kind)).toEqual(["role"])
  })

  it("lists a contact the website still shows, until the proposal removing it is approved", async () => {
    const h = harness()
    const id = await h.registered()
    const presidency = { ...contact({ name: "Nome", linkedSub: owner.sub }), visibility: "public" as const }
    const listed = { ...profile, contacts: [presidency] }
    await h.command(staff, id, { action: "publish", profile: listed, note: "Known" })
    await start(h, id)
    const toReview = async () => (await h.service.get(owner, id)).handoverChecklist?.personalContacts
    // Without the name and the link, or without the contact at all: only in the proposal so far.
    for (const contacts of [[{ ...presidency, name: "", linkedSub: null }], []]) {
      await h.command(owner, id, { action: "contacts", contacts })
      expect(await toReview()).toEqual([presidency.id])
    }
    await h.command(staff, id, { action: "publish", profile: { ...profile, contacts: [] }, note: "Known" })
    await h.command(owner, id, { action: "contacts", contacts: [] })
    expect(await toReview()).toEqual([])
  })

  it("lists a contact other associations still see as it was before a proposal made it public", async () => {
    const h = harness()
    const id = await h.registered()
    const listed = contact({ name: "Nome", phone: "+39 000 0000000", visibility: "associations" })
    await h.command(owner, id, { action: "contacts", contacts: [listed] })
    await start(h, id)
    const toReview = async () => (await h.service.get(owner, id)).handoverChecklist?.personalContacts
    const impersonal = { ...listed, name: "", phone: "", visibility: "public" as const }
    await h.command(owner, id, { action: "contacts", contacts: [impersonal] })
    expect(await toReview()).toEqual([listed.id])
    await h.command(staff, id, { action: "publish", profile: { ...profile, contacts: [impersonal] }, note: "Known" })
    expect(await toReview()).toEqual([])
  })

  it("confirms every personal contact an association can have at once", async () => {
    const h = harness()
    const id = await h.registered()
    const personal = (visibility: "public" | "polinetwork", count: number) =>
      Array.from({ length: count }, () => ({ ...contact({ name: "Nome" }), visibility }))
    const published = personal("public", MAX_PUBLIC_CONTACTS) as Profile["contacts"]
    await h.command(staff, id, { action: "publish", profile: { ...profile, contacts: published }, note: "Known" })
    await h.command(owner, id, {
      action: "contacts",
      contacts: [...personal("public", MAX_PUBLIC_CONTACTS), ...personal("polinetwork", MAX_OTHER_CONTACTS)],
    })
    await start(h, id)
    const ids = (await h.service.get(owner, id)).handoverChecklist!.personalContacts
    expect(ids).toHaveLength(2 * MAX_PUBLIC_CONTACTS + MAX_OTHER_CONTACTS)
    const input = { action: "handoverConfirm", step: "contacts", contactIds: ids } as const
    const base = { id, revision: h.rows.get(id)!.revision, commandId: randomUUID() }
    await h.service.command(owner, commandSchema.parse({ ...base, ...input }))
    expect(h.rows.get(id)!.handover!.contactsConfirmedAt).not.toBeNull()
  })

  it("counts as open work only the association's own events that are not over", () => {
    const now = Date.parse("2026-05-10T12:00:00.000Z")
    const event = (startsAt: string | null, endsAt: string | null, patch = {}) => ({
      associationId: "a",
      managedBy: "association" as const,
      content: { startsAt, endsAt } as Parameters<typeof ownUpcoming>[0][number]["content"],
      ...patch,
    })
    const undated = event(null, null)
    const running = event("2026-05-10T10:00:00.000Z", "2026-05-10T14:00:00.000Z")
    const over = event("2026-05-09T10:00:00.000Z", "2026-05-09T14:00:00.000Z")
    // An unsent draft can have only its end.
    const ended = event(null, "2026-05-09T14:00:00.000Z")
    const ending = event(null, "2026-05-11T14:00:00.000Z")
    const next = "2026-06-01T10:00:00.000Z"
    const theirs = event(next, null, { associationId: "b" })
    const poliNetworks = event(next, null, { managedBy: "polinetwork" as const })
    const all = [undated, running, over, ended, ending, theirs, poliNetworks]
    expect(ownUpcoming(all, "a", now)).toEqual([undated, running, ending])
  })

  it("reaches the outgoing responsible's home and the approvers' counter", async () => {
    const h = eventHarness()
    const id = await h.association()
    await start(h.h, id)
    const { id: targetId, startedAt: at } = h.h.rows.get(id)!.handover!
    const items = async (v: Viewer) => (await h.home.home(v)).items.filter((i) => i.kind === "handover.ongoing")
    expect(await items(owner)).toEqual([
      { kind: "handover.ongoing", associationId: id, associationName: profile.name, targetId, urgency: "todo", at },
    ])
    expect(await items(collaborator)).toEqual([])
    expect((await h.home.home(staff)).counters).toMatchObject({ handovers: 1 })
    await cancel(h.h, id, owner)
    expect(await items(owner)).toEqual([])
    expect((await h.home.home(staff)).counters).toMatchObject({ handovers: 0 })
  })
})

describe("Confirming the contacts", () => {
  it("needs none stale, and exactly the ones reviewed", async () => {
    const { h, id } = await started()
    await add(h, id, collaborator, "collaborator")
    const theirs = contact({ linkedSub: collaborator.sub, name: "Nome" })
    const mine = contact({ linkedSub: owner.sub })
    const office = contact()
    await h.command(owner, id, { action: "contacts", contacts: [theirs, mine, office] })
    await h.command(collaborator, id, { action: "leave", reason: "Graduated" })
    const stale = { code: "CONFLICT", message: "Update the stale contacts before confirming the handover" }
    await expect(confirm(h, id, "contacts", [theirs.id, mine.id])).rejects.toMatchObject(stale)
    await h.command(owner, id, { action: "contacts", contacts: [{ ...theirs, linkedSub: null }, mine, office] })
    const changed = { code: "CONFLICT", message: "The contacts changed. Review them again before confirming." }
    for (const shown of [[], [mine.id], [mine.id, mine.id], [theirs.id, mine.id, office.id], [mine.id, randomUUID()]])
      await expect(confirm(h, id, "contacts", shown)).rejects.toMatchObject(changed)
    expect(h.rows.get(id)!.handover?.contactsConfirmedAt).toBeNull()
    await confirm(h, id, "contacts", [mine.id, theirs.id])
    expect(h.rows.get(id)!.handover).toMatchObject({
      contactsConfirmedAt: expect.any(String),
      openItemsReviewedAt: null,
    })
    expect(history(h, id).at(-1)).toEqual(["handover.confirmed", { step: "contacts" }])
    await confirm(h, id, "openItems")
    expect(h.rows.get(id)!.handover?.openItemsReviewedAt).toEqual(expect.any(String))
  })
})

describe("Completing a handover", () => {
  it("needs another active responsible and both steps, and tells the other responsibles", async () => {
    const h = harness()
    const id = await h.registered()
    await add(h, id, collaborator, "collaborator")
    await start(h, id)
    await confirm(h, id, "contacts")
    await confirm(h, id, "openItems")
    await expect(complete(h, id, false)).rejects.toMatchObject({
      code: "CONFLICT",
      message: "Get a new responsible approved before completing the handover",
    })
    await cancel(h, id, owner)
    await add(h, id, partner, "responsible")
    await start(h, id)
    const both = { code: "CONFLICT", message: "Confirm both steps before completing the handover" }
    await expect(complete(h, id, false)).rejects.toMatchObject(both)
    await confirm(h, id, "openItems")
    await expect(complete(h, id, false)).rejects.toMatchObject(both)
    await confirm(h, id, "contacts")
    // As `leave`, also while the association is suspended.
    await h.command(staff, id, { action: "status", status: "suspended", hide: false, reason: "Paused" })
    const before = h.mails.length
    // One that went stale since the confirmation has to be updated first.
    const r = h.rows.get(id)!
    r.contacts = [contact({ name: "Nome", linkedSub: "gone" })]
    await expect(complete(h, id, false)).rejects.toMatchObject({
      message: "Update the stale contacts before confirming the handover",
    })
    r.contacts = []
    await complete(h, id, false)
    expect(h.mails.length).toBe(before)
    expect(h.rows.get(id)).toMatchObject({ handover: null })
    expect(h.rows.get(id)!.members.every((m) => m.active)).toBe(true)

    await h.command(staff, id, { action: "status", status: "active", hide: false, reason: "Back" })
    await start(h, id)
    await confirm(h, id, "contacts")
    await confirm(h, id, "openItems")
    await complete(h, id, false)
    expect(h.mails.slice(before).map((m) => [m.to, m.text, m.recipient])).toEqual([
      // The address is read from the account when it is sent.
      ["", "Owner ha completato il passaggio di consegne.", { associationId: id, sub: partner.sub }],
    ])
    expect(history(h, id).at(-1)).toEqual(["handover.completed", { leave: false }])
  })

  it("leaving with it does exactly what `leave` does", async () => {
    const outcome = async (leave: (h: Harness, id: string) => Promise<unknown>) => {
      const { h, id } = await started()
      await h.command(owner, id, { action: "contacts", contacts: [contact({ linkedSub: owner.sub })] })
      await h.command(owner, id, {
        action: "invite",
        email: "next@example.org",
        role: "responsible",
        explanation: "Next year",
      })
      await confirm(h, id, "contacts", [h.rows.get(id)!.contacts[0].id])
      await confirm(h, id, "openItems")
      await leave(h, id)
      const r = h.rows.get(id)!
      return {
        members: r.members.map(({ sub, role, active, endedAt }) => ({ sub, role, active, ended: !!endedAt })),
        requests: r.requests.map(({ kind, status, response }) => ({ kind, status, response })),
        invitations: r.invitations,
        stale: (await h.service.get(partner, id)).contacts.map((c) => c.stale),
        left: r.events.filter((e) => e.action === "Representative left").length,
        handover: r.handover,
        closed: history(h, id).at(-1),
      }
    }
    const leaving = await outcome((h, id) => h.command(owner, id, { action: "leave", reason: "Graduated" }))
    const completing = await outcome((h, id) => complete(h, id, true))
    expect({ ...completing, closed: null }).toEqual({ ...leaving, closed: null })
    expect(completing).toMatchObject({ invitations: [], stale: [true], left: 1, handover: null })
    expect(completing.members[0]).toEqual({ sub: owner.sub, role: "responsible", active: false, ended: true })
    expect(completing.closed).toEqual(["handover.completed", { leave: true }])
    expect(leaving.closed).toEqual(["handover.cancelled", { byOperator: false, automatic: true }])
  })
})

describe("Closing a handover", () => {
  it("takes a reason from an approver, none from who started it, even one who also approves", async () => {
    const { h, id } = await started()
    await expect(cancel(h, id, staff)).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Give a reason for closing the handover",
    })
    await cancel(h, id, staff, "Stuck for months")
    expect(history(h, id).at(-1)).toEqual(["handover.cancelled", { byOperator: true, reason: "Stuck for months" }])
    await start(h, id)
    await cancel(h, id, { ...owner, operator: true })
    expect(history(h, id).at(-1)).toEqual(["handover.cancelled", { byOperator: false }])
  })

  it("happens by itself once who started it is no longer responsible, or the association closes", async () => {
    const closing: { [how: string]: (h: Harness, id: string) => Promise<unknown> } = {
      leave: (h, id) => h.command(owner, id, { action: "leave", reason: "Graduated" }),
      revoke: (h, id) => h.command(staff, id, { action: "revoke", sub: owner.sub, reason: "Graduated" }),
      demotion: (h, id) =>
        h.command(staff, id, { action: "role", sub: owner.sub, role: "collaborator", reason: "Elections" }),
      "approved removal": async (h, id) => {
        await h.command(partner, id, {
          action: "membership",
          sub: owner.sub,
          role: "responsible",
          remove: true,
          explanation: "Graduated",
        })
        const requestId = h.rows.get(id)!.requests.at(-1)!.id
        await h.command(staff, id, { action: "review", requestId, decision: "approve", reason: "Checked" })
      },
      archive: (h, id) => h.command(staff, id, { action: "status", status: "archived", hide: true, reason: "Closed" }),
      delete: (h, id) => h.command(staff, id, { action: "delete", reason: "Duplicate" }),
      merge: async (h, id) =>
        h.command(staff, id, { action: "merge", destinationId: await h.registered(), reason: "Duplicate" }),
    }
    for (const [how, close] of Object.entries(closing)) {
      const { h, id } = await started()
      await close(h, id)
      expect([how, h.rows.get(id)!.handover]).toEqual([how, null])
      expect([how, history(h, id).at(-1)]).toEqual([
        how,
        ["handover.cancelled", { byOperator: false, automatic: true }],
      ])
    }
  })

  it("does not follow a change that concerns someone else", async () => {
    const { h, id } = await started()
    await h.command(staff, id, { action: "revoke", sub: partner.sub, reason: "Graduated" })
    await h.command(staff, id, { action: "status", status: "suspended", hide: false, reason: "Paused" })
    // The destination of a merge keeps its own.
    const source = await h.registered()
    await h.command(staff, source, { action: "merge", destinationId: id, reason: "Duplicate" })
    expect(h.rows.get(id)!.handover?.outgoingSub).toBe(owner.sub)
  })

  it("follows its account into another one, and closes if that one had been revoked", async () => {
    const { h, id } = await started()
    const merged = structuredClone(h.rows.get(id)!)
    mergeAccountInto(merged, { from: owner.sub, into: "owner-google" })
    expect(merged.handover?.outgoingSub).toBe("owner-google")
    const revoked = structuredClone(h.rows.get(id)!)
    revoked.members.push({ sub: "owner-google", name: "Owner", role: "collaborator", active: false })
    mergeAccountInto(revoked, { from: owner.sub, into: "owner-google" })
    expect(revoked.handover).toBeNull()
    expect(revoked.events.at(-1)).toMatchObject({ action: "handover.cancelled", actor: "PoliNetwork" })
  })
})

describe("Handover API", () => {
  const caller = (h: Harness, sub: string, permissions: string[] = []) => {
    const actor: Actor = { kind: "user", sub, client: "admin", telegramId: null }
    const context: Context = {
      auth: { kind: "token", actor, scopes: new Set(["backend:admin"]) },
      access: {
        has: (_, permission) => permissions.includes(permission),
        current: () => null,
        subjectBySub: () => undefined,
        subjectByTelegramId: () => undefined,
        status: () => ({ fresh: true, generation: 1, subjects: 1, lastSyncAt: 1 }),
      },
    }
    return makeRouter(h.service).createCaller(context)
  }

  it("admits representatives without permissions, and records the step and never a contact or a reason", async () => {
    const { h, id } = await started()
    const mine = contact({ linkedSub: owner.sub, name: "Nome" })
    await h.command(owner, id, { action: "contacts", contacts: [mine] })
    const send = (sub: string, command: object, permissions?: string[]) =>
      caller(h, sub, permissions).command({
        ...command,
        id,
        revision: h.rows.get(id)!.revision,
        commandId: randomUUID(),
      } as never)
    audited.length = 0
    // As a client sends them: uppercase IDs too.
    await send(owner.sub, { action: "handoverConfirm", step: "contacts", contactIds: [mine.id.toUpperCase()] })
    await send(owner.sub, { action: "handoverConfirm", step: "openItems" })
    await expect(send(outsider.sub, { action: "handoverCancel" })).rejects.toMatchObject({ code: "NOT_FOUND" })
    await expect(send(staff.sub, { action: "handoverCancel", reason: "x" })).rejects.toMatchObject({
      code: "NOT_FOUND",
    })
    const approver = ["admin:access", "associations:review"]
    await expect(send(staff.sub, { action: "handoverCancel", reason: "  " }, approver)).rejects.toMatchObject({
      code: "BAD_REQUEST",
    })
    await send(staff.sub, { action: "handoverCancel", reason: "Private reason" }, approver)
    await start(h, id)
    await confirm(h, id, "contacts", [mine.id])
    await confirm(h, id, "openItems")
    await send(owner.sub, { action: "handoverComplete", leave: true })
    const succeeded = () => audited.filter((e) => (e as { outcome?: string }).outcome !== "error")
    await vi.waitFor(() => expect(JSON.stringify(succeeded())).toContain("handoverComplete"))
    const recorded = JSON.stringify(audited)
    expect(recorded).toContain('"step":"contacts"')
    expect(recorded).toContain('"leave":true')
    for (const secret of [mine.id, "private.example.org", "Nome", "Private reason"])
      expect(recorded).not.toContain(secret)
  })
})
