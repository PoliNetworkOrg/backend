import { randomUUID } from "node:crypto"
import type { Actor } from "@polinetwork/auth-kit"
import { beforeAll, describe, expect, it } from "vitest"
import type { Contact, HomeItem, HomeItemKind } from "@/associations/contract"
import type { HomeEvent, PresentedEvent } from "@/associations/events"
import { eventItems, sortHomeItems } from "@/associations/home"
import type { Viewer } from "@/associations/service"
import type { Context } from "@/trpc"
import {
  collaborator,
  content,
  eventHarness,
  outsider,
  owner,
  partner,
  profile,
  staff,
  stranger,
} from "./associations-fixture"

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

type Harness = ReturnType<typeof eventHarness>
const day = 86_400_000
const inDays = (days: number) => new Date(Date.now() + days * day).toISOString()
/** What a viewer's items say about an association: `kind`, or `kind:target`'s target. */
const itemsOf = async (h: Harness, v: Viewer, associationId?: string) =>
  (await h.home.home(v)).items.filter((i) => !associationId || i.associationId === associationId)
const kinds = async (h: Harness, v: Viewer, associationId?: string) =>
  (await itemsOf(h, v, associationId)).map((i) => i.kind)
const requestId = (h: Harness, id: string) => h.h.rows.get(id)!.requests.at(-1)!.id
const review = (h: Harness, id: string, decision: "approve" | "changes" | "reject") =>
  h.h.command(staff, id, { action: "review", requestId: requestId(h, id), decision, reason: "Checked" })
const saveProfile = (h: Harness, v: Viewer, id: string, patch = {}, explanation = "New activities") =>
  h.h.command(v, id, { action: "save", requestId: null, profile: { ...profile, ...patch }, explanation })
const setStatus = (h: Harness, id: string, status: "active" | "suspended" | "archived") =>
  h.h.command(staff, id, { action: "status", status, hide: false, reason: "Check" })
const contact = (patch: Partial<Contact> = {}): Contact => ({
  id: randomUUID(),
  function: "other",
  label: "Tesoreria",
  email: "tesoreria@example.org",
  name: "",
  phone: "",
  linkedSub: null,
  visibility: "polinetwork",
  ...patch,
})

describe("Home items about associations", () => {
  it("say nothing to an account that deals with no association", async () => {
    const h = eventHarness()
    const id = await h.association()
    await saveProfile(h, owner, id)
    await h.submitted(id)
    expect(await h.home.home(outsider)).toEqual({ items: [], counters: null })
  })

  it("profile.unpublished: a responsible, while nothing is published nor being prepared", async () => {
    const h = eventHarness()
    const id = await h.association()
    expect(await kinds(h, owner)).toEqual([])
    h.h.rows.get(id)!.published = null
    expect(await itemsOf(h, owner)).toEqual([
      {
        kind: "profile.unpublished",
        associationId: id,
        associationName: profile.name,
        targetId: null,
        urgency: "todo",
        at: null,
      },
    ])
    expect(await kinds(h, collaborator)).toEqual([])
    await saveProfile(h, owner, id)
    await h.h.command(owner, id, { action: "submit", requestId: requestId(h, id) })
    expect(await kinds(h, owner)).toEqual([])
  })

  it("profile.draft and profile.toSubmit: the author's draft, and one ready for a responsible to send", async () => {
    const h = eventHarness()
    const id = await h.association()
    // Not ready: only its author has something to do.
    await saveProfile(h, collaborator, id, { descriptionEn: "" })
    expect(await kinds(h, collaborator)).toEqual(["profile.draft"])
    expect(await kinds(h, owner)).toEqual([])
    await h.h.command(collaborator, id, {
      action: "save",
      requestId: requestId(h, id),
      profile,
      explanation: "New activities",
    })
    expect(await kinds(h, collaborator)).toEqual(["profile.draft"])
    expect(await itemsOf(h, owner)).toMatchObject([{ kind: "profile.toSubmit", targetId: requestId(h, id) }])
    await h.h.command(owner, id, { action: "submit", requestId: requestId(h, id) })
    expect([await kinds(h, collaborator), await kinds(h, owner)]).toEqual([[], []])
  })

  it("profile.draft: a responsible's own, while it is not ready to be sent", async () => {
    const h = eventHarness()
    const id = await h.association()
    await saveProfile(h, owner, id, {}, "")
    expect(await kinds(h, owner)).toEqual(["profile.draft"])
  })

  it("profile.changes: every representative, until it is sent again", async () => {
    const h = eventHarness()
    const id = await h.association()
    await saveProfile(h, owner, id)
    await h.h.command(owner, id, { action: "submit", requestId: requestId(h, id) })
    await review(h, id, "changes")
    const request = h.h.rows.get(id)!.requests.at(-1)!
    for (const v of [owner, collaborator])
      expect(await itemsOf(h, v)).toMatchObject([
        { kind: "profile.changes", targetId: request.id, urgency: "action", at: request.createdAt },
      ])
    await h.h.command(owner, id, { action: "submit", requestId: request.id })
    expect(await kinds(h, owner)).toEqual([])
  })

  it("access.toConfirm: the responsibles asked to confirm, until one answers", async () => {
    const h = eventHarness()
    const id = await h.association()
    await h.h.command(stranger, id, {
      action: "access",
      explanation: "I run the socials",
      verification: { method: "responsible" },
    })
    expect(await itemsOf(h, owner)).toMatchObject([
      { kind: "access.toConfirm", targetId: requestId(h, id), urgency: "action" },
    ])
    // Neither the collaborators nor whoever asks.
    expect([await kinds(h, collaborator), await kinds(h, stranger)]).toEqual([[], []])
    await h.h.command(owner, id, { action: "confirmAccess", requestId: requestId(h, id), decision: "confirm" })
    expect(await kinds(h, owner)).toEqual([])
    expect(h.h.rows.get(id)!.members.find((m) => m.sub === stranger.sub)).toMatchObject({ active: true })
  })

  it("request.changes: the applicant alone, for their own registration and access requests", async () => {
    const h = eventHarness()
    const { id } = await h.h.service.create(stranger, {
      profile: { ...profile, name: "Zeta" },
      explanation: "I founded it",
      submit: true,
      commandId: randomUUID(),
    })
    expect(await kinds(h, stranger)).toEqual([])
    // The profile prepared beside the registration, until the Direttivo decides on it.
    await saveProfile(h, stranger, id)
    const registration = h.h.rows.get(id)!.requests[0]
    await h.h.command(staff, id, {
      action: "review",
      requestId: registration.id,
      decision: "changes",
      reason: "Which role?",
    })
    expect(await itemsOf(h, stranger)).toMatchObject([
      { kind: "request.changes", targetId: registration.id, urgency: "action" },
      { kind: "profile.draft", urgency: "todo" },
    ])
    // The Direttivo may ask to change the profile before deciding on the registration.
    const draft = h.h.rows.get(id)!.requests[1]
    await h.h.command(stranger, id, { action: "submit", requestId: registration.id })
    await h.h.command(stranger, id, { action: "submit", requestId: draft.id })
    expect(await kinds(h, stranger)).toEqual([])
    await review(h, id, "changes")
    expect(await itemsOf(h, stranger)).toMatchObject([
      { kind: "profile.changes", targetId: draft.id, urgency: "action" },
    ])
    const alfa = await h.association()
    await h.h.command(partner, alfa, { action: "access", explanation: "I am the new president" })
    expect(await kinds(h, partner)).toEqual([])
    await review(h, alfa, "changes")
    expect(await itemsOf(h, partner)).toMatchObject([{ kind: "request.changes", associationId: alfa }])
    expect(await kinds(h, owner)).toEqual([])
    // Suspended, the association takes no answer.
    await setStatus(h, alfa, "suspended")
    expect(await kinds(h, partner)).toEqual([])
  })

  it("request.changes: an accepted invitation, for whoever can answer", async () => {
    const h = eventHarness()
    const id = await h.association()
    await h.h.command(owner, id, {
      action: "invite",
      role: "collaborator",
      email: partner.email!,
      explanation: "Events",
    })
    const url = h.h.mails.at(-1)!.action!.url
    // Opened with an account other than the one invited, it waits for PoliNetwork.
    await h.h.service.accept(stranger, url.match(/token=([\w-]+)/)![1])
    expect(await kinds(h, stranger)).toEqual([])
    await review(h, id, "changes")
    const asked = [{ kind: "request.changes", associationId: id, targetId: requestId(h, id), urgency: "action" }]
    expect(await itemsOf(h, stranger)).toMatchObject(asked)
    expect(await itemsOf(h, owner)).toMatchObject(asked)
    for (const other of [collaborator, partner, outsider, staff]) expect(await kinds(h, other)).toEqual([])
    await setStatus(h, id, "suspended")
    for (const v of [stranger, owner]) expect(await kinds(h, v)).toEqual([])
    await setStatus(h, id, "active")
    // One answer is enough.
    await h.h.command(stranger, id, { action: "reply", requestId: requestId(h, id), explanation: "I run the events" })
    for (const v of [stranger, owner]) expect(await kinds(h, v)).toEqual([])
  })

  it("contact.stale: one per contact, for the responsibles, until it is linked again", async () => {
    const h = eventHarness()
    const id = await h.association()
    const linked = contact({ linkedSub: collaborator.sub })
    const other = contact({ label: "Eventi", linkedSub: collaborator.sub })
    await h.h.command(owner, id, { action: "contacts", contacts: [linked, other, contact()] })
    expect(await kinds(h, owner)).toEqual([])
    await h.h.command(staff, id, { action: "add", email: partner.email!, role: "collaborator", reason: "Known" })
    await h.h.command(staff, id, { action: "revoke", sub: collaborator.sub, reason: "Left" })
    const stale = await itemsOf(h, owner)
    expect(stale.map((i) => [i.kind, i.urgency, i.at])).toEqual(
      Array.from({ length: 2 }, () => ["contact.stale", "action", null])
    )
    expect(stale.map((i) => i.targetId).toSorted()).toEqual([linked.id, other.id].toSorted())
    expect(await kinds(h, partner)).toEqual([])
    await h.h.command(owner, id, { action: "contacts", contacts: [{ ...linked, linkedSub: owner.sub }] })
    expect(await kinds(h, owner)).toEqual([])
  })
})

/** The admin's `eventsNeedingAttention` (portal-calendar.tsx), which the event items replace. */
function eventNextAction(event: PresentedEvent, associationId: string): HomeItemKind | null {
  const invitations = [
    ...(event.organizerConsent && event.associationId
      ? [{ id: event.associationId, canRespond: event.organizerConsent.canRespond }]
      : []),
    ...event.coOrganizers,
  ]
  if (invitations.some((association) => association.id === associationId && association.canRespond))
    return "event.toAnswer"
  if (event.associationId !== associationId || !event.canEdit) return null
  if (event.status === "changes_requested") return "event.changes"
  if (event.status === "draft") return "event.draft"
  return null
}

describe("Home items about events", () => {
  /** The items of an association, checked against what the admin worked out from the association's whole list. */
  async function eventsOf(h: Harness, v: Viewer, id: string) {
    const items = (await itemsOf(h, v, id)).filter((i) => i.kind.startsWith("event."))
    const listed = await h.events.list(v, id)
    expect(items.flatMap((i) => (i.kind === "event.upcoming" ? [] : [`${i.targetId} ${i.kind}`])).toSorted()).toEqual(
      listed
        .flatMap((e) => {
          const kind = eventNextAction(e, id)
          return kind ? [`${e.id} ${kind}`] : []
        })
        .toSorted()
    )
    return items.map((i) => [i.kind, i.targetId])
  }

  it("event.draft and event.changes: the association's own event, for who can edit it", async () => {
    const h = eventHarness()
    const id = await h.association()
    const { id: event } = await h.events.create(collaborator, {
      id: randomUUID(),
      associationId: id,
      content: content(),
    })
    for (const v of [owner, collaborator]) expect(await eventsOf(h, v, id)).toEqual([["event.draft", event]])
    await h.command(owner, event, { action: "submit" })
    for (const v of [owner, collaborator]) expect(await eventsOf(h, v, id)).toEqual([])
    await h.command(staff, event, { action: "changes", note: "Which room?" })
    for (const v of [owner, collaborator]) expect(await eventsOf(h, v, id)).toEqual([["event.changes", event]])
    expect((await itemsOf(h, owner))[0]).toMatchObject({ urgency: "action", at: h.rows.get(event)!.content.startsAt })
  })

  it("event.toAnswer: the invited associations' responsibles, until they answer", async () => {
    const h = eventHarness()
    const id = await h.association()
    const invited = await h.h.registered()
    await h.h.command(staff, invited, { action: "add", email: partner.email!, role: "responsible", reason: "Known" })
    await h.h.command(staff, invited, { action: "add", email: stranger.email!, role: "collaborator", reason: "Known" })
    const event = await h.submitted(id, { coOrganizerIds: [invited] })
    expect(await eventsOf(h, partner, invited)).toEqual([["event.toAnswer", event]])
    expect(await eventsOf(h, stranger, invited)).toEqual([])
    // `owner` is a responsible of both: the invitation is about the invited one.
    expect(await eventsOf(h, owner, invited)).toEqual([["event.toAnswer", event]])
    expect(await eventsOf(h, owner, id)).toEqual([])
    await h.command(partner, event, { action: "respondCollaboration", associationId: invited, accept: true })
    expect(await eventsOf(h, partner, invited)).toEqual([])
  })

  it("the Direttivo's events: the organizer answers, an approver gets the draft taken back", async () => {
    const h = eventHarness()
    const id = await h.association()
    const { id: event } = await h.events.createAsPoliNetwork(staff, {
      id: randomUUID(),
      associationId: id,
      content: content(),
    })
    // Not sent yet: the association's calendar does not list it, for the approvers either.
    expect([await eventsOf(h, owner, id), await eventsOf(h, staff, id)]).toEqual([[], []])
    await h.command(staff, event, { action: "submit" })
    expect(await eventsOf(h, owner, id)).toEqual([["event.toAnswer", event]])
    expect(await eventsOf(h, collaborator, id)).toEqual([])
    expect(await eventsOf(h, staff, id)).toEqual([])
    await h.command(staff, event, { action: "withdraw" })
    expect(await eventsOf(h, staff, id)).toEqual([["event.draft", event]])
    expect(await eventsOf(h, owner, id)).toEqual([])
  })

  it("event.toAnswer: also while credited on the website without its answer", async () => {
    const h = eventHarness()
    const id = await h.association()
    const { id: event } = await h.events.createAsPoliNetwork(staff, {
      id: randomUUID(),
      associationId: id,
      content: content(),
    })
    await h.command({ ...staff, override: true }, event, { action: "publish" })
    expect((await eventsOf(h, owner, id)).filter(([kind]) => kind === "event.toAnswer")).toEqual([
      ["event.toAnswer", event],
    ])
    // Declined, it stays online under PoliNetwork's name: no longer theirs to be reminded of.
    h.rows.get(event)!.published!.content.startsAt = inDays(3)
    expect(await eventsOf(h, collaborator, id)).toEqual([["event.upcoming", event]])
    await h.command(owner, event, { action: "respondCollaboration", associationId: id, accept: false })
    expect([await eventsOf(h, owner, id), await eventsOf(h, collaborator, id)]).toEqual([[], []])
  })

  it("event.upcoming: follows the organizer's answer to the version online, not to the one being prepared", async () => {
    const h = eventHarness()
    const id = await h.association()
    const other = await h.h.registered()
    const { id: event } = await h.events.createAsPoliNetwork(staff, {
      id: randomUUID(),
      associationId: id,
      content: content({ startsAt: inDays(3), endsAt: null }),
    })
    const answer = (accept: boolean) =>
      h.command(owner, event, { action: "respondCollaboration", associationId: id, accept })
    /** The Direttivo adds or removes a co-organizer, then asks everyone again. */
    const askAgain = async (coOrganizerIds: string[]) => {
      await h.command(staff, event, {
        action: "save",
        content: content({ startsAt: inDays(3), endsAt: null, coOrganizerIds }),
      })
      await h.command(staff, event, { action: "withdraw" })
      await h.command(staff, event, { action: "submit" })
    }
    await h.command(staff, event, { action: "submit" })
    await answer(true)
    const upcoming = [["event.upcoming", event]]
    expect(await eventsOf(h, collaborator, id)).toEqual(upcoming)
    // The website still names the association that declines the new version.
    await askAgain([other])
    await answer(false)
    expect(await eventsOf(h, collaborator, id)).toEqual(upcoming)
    // Declined online too, asking again does not bring the reminder back.
    h.rows.get(event)!.published!.collaborationDecisions[id] = "declined"
    await h.command(staff, event, { action: "withdraw" })
    await h.command(staff, event, { action: "submit" })
    expect(h.rows.get(event)!.collaborationDecisions[id]).toBeUndefined()
    expect(await eventsOf(h, collaborator, id)).toEqual([])
  })

  it("event.upcoming: the representatives, for what the website shows in the next 7 days", async () => {
    const h = eventHarness()
    const id = await h.association()
    const other = await h.h.registered()
    await h.h.command(staff, other, { action: "add", email: partner.email!, role: "collaborator", reason: "Known" })
    const at = async (days: number) => {
      const event = await h.submitted(id, { startsAt: inDays(days), endsAt: null, coOrganizerIds: [other] })
      await h.command(owner, event, { action: "respondCollaboration", associationId: other, accept: true })
      await h.command(staff, event, { action: "approve", note: "" })
      return event
    }
    const soon = await at(3)
    await at(8)
    const past = await at(1)
    h.rows.get(past)!.published!.content.startsAt = inDays(-1)
    const cancelled = await at(2)
    await h.command(owner, cancelled, { action: "cancel", note: "" })
    for (const v of [owner, collaborator]) expect(await eventsOf(h, v, id)).toEqual([["event.upcoming", soon]])
    expect(await eventsOf(h, partner, other)).toEqual([["event.upcoming", soon]])
    expect((await itemsOf(h, partner))[0]).toMatchObject({ urgency: "info", at: h.rows.get(soon)!.content.startsAt })
    expect(await itemsOf(h, staff)).toEqual([])
    // A change under review leaves the approved version online: still announced, with its own date.
    const start = h.rows.get(soon)!.published!.content.startsAt
    await h.command(owner, soon, { action: "save", content: content({ startsAt: inDays(20), endsAt: null }) })
    expect(await itemsOf(h, owner, id)).toMatchObject([{ kind: "event.upcoming", targetId: soon, at: start }])
    // Archived, its organizer takes it off the website, for the co-organizers too.
    await h.h.command(staff, id, { action: "status", status: "archived", hide: true, reason: "Closed" })
    expect(await itemsOf(h, partner, other)).toEqual([])
  })

  it("port the admin's cases one by one", () => {
    const now = Date.parse("2026-12-16T12:00:00Z")
    const [alfa, beta] = [randomUUID(), randomUUID()]
    const at = (days: number) => new Date(now + days * day).toISOString()
    const event = (fields: object) =>
      ({
        id: randomUUID(),
        associationId: alfa,
        organizerConsent: null,
        organizerNamed: true,
        coOrganizers: [],
        status: "draft",
        canEdit: true,
        published: null,
        content: { startsAt: at(10) },
        ...fields,
      }) as unknown as HomeEvent
    const published = (days: number, coOrganizers: object[] = []) => ({ content: { startsAt: at(days) }, coOrganizers })
    const cases: [HomeEvent, HomeItemKind[]][] = [
      [event({ associationId: beta, coOrganizers: [{ id: alfa, canRespond: true }] }), ["event.toAnswer"]],
      [event({ organizerConsent: { decision: null, canRespond: true } }), ["event.toAnswer"]],
      [event({ associationId: beta, coOrganizers: [{ id: alfa, canRespond: false }] }), []],
      [event({ status: "changes_requested" }), ["event.changes"]],
      [event({ status: "draft" }), ["event.draft"]],
      [event({ status: "draft", canEdit: false }), []],
      [event({ status: "submitted" }), []],
      [event({ associationId: beta, status: "changes_requested" }), []],
      [event({ status: "approved", canEdit: false, published: published(3) }), ["event.upcoming"]],
      [event({ associationId: beta, status: "approved", published: published(3, [{ id: alfa }]) }), ["event.upcoming"]],
      // Named by the event, but not credited on the website.
      [event({ associationId: beta, status: "approved", published: published(3) }), []],
      [event({ status: "approved", published: published(8) }), []],
      [event({ status: "approved", published: published(-1) }), []],
      [event({ status: "cancelled", published: published(3) }), []],
      [event({ status: "changes_requested", published: published(2) }), ["event.changes", "event.upcoming"]],
    ]
    for (const [e, expected] of cases) {
      const found = eventItems([e], alfa, now).map((i) => i.kind)
      expect(found).toEqual(expected)
      expect(found.find((kind) => kind !== "event.upcoming") ?? null).toBe(eventNextAction(e, alfa))
    }
  })
})

describe("Home", () => {
  it("keeps only what can still be acted on for a suspended association, and nothing of an archived or deleted one", async () => {
    const h = eventHarness()
    const id = await h.association()
    await h.events.create(owner, { id: randomUUID(), associationId: id, content: content() })
    const linked = contact({ linkedSub: collaborator.sub })
    await h.h.command(owner, id, { action: "contacts", contacts: [linked] })
    await h.h.command(staff, id, { action: "revoke", sub: collaborator.sub, reason: "Left" })
    h.h.rows.get(id)!.published = null
    expect(await kinds(h, owner)).toEqual(["contact.stale", "event.draft", "profile.unpublished"])
    await setStatus(h, id, "suspended")
    // Its contacts and its profile cannot be changed until it is active again.
    expect(await kinds(h, owner)).toEqual([])
    await setStatus(h, id, "active")
    await saveProfile(h, owner, id)
    await h.h.command(owner, id, { action: "submit", requestId: requestId(h, id) })
    await review(h, id, "changes")
    expect(await kinds(h, owner)).toEqual(["profile.changes", "contact.stale", "event.draft"])
    await setStatus(h, id, "suspended")
    expect(await kinds(h, owner)).toEqual([])
    await setStatus(h, id, "archived")
    expect(await kinds(h, owner)).toEqual([])
    await setStatus(h, id, "active")
    await h.h.command(staff, id, { action: "delete", reason: "Duplicate" })
    expect(await kinds(h, owner)).toEqual([])
  })

  it("never tells a representative about another association", async () => {
    const h = eventHarness()
    const mine = await h.h.registered()
    await h.h.command(staff, mine, { action: "add", email: partner.email!, role: "responsible", reason: "Known" })
    const theirs = await h.association()
    await saveProfile(h, owner, theirs)
    await h.submitted(theirs)
    await h.events.create(owner, { id: randomUUID(), associationId: theirs, content: content() })
    expect((await itemsOf(h, partner)).filter((i) => i.associationId !== mine)).toEqual([])
    expect((await itemsOf(h, owner, theirs)).length).toBeGreaterThan(0)
    // Nor once they no longer represent it.
    await h.h.command(staff, theirs, { action: "revoke", sub: collaborator.sub, reason: "Left" })
    expect(await itemsOf(h, collaborator)).toEqual([])
  })

  it("counts the queues, as each lists them, for approvers alone", async () => {
    const h = eventHarness()
    const empty = { profiles: 0, registrations: 0, access: 0, events: 0, handovers: 0 }
    expect((await h.home.home(staff)).counters).toEqual(empty)
    const id = await h.association()
    await saveProfile(h, owner, id)
    await h.h.command(owner, id, { action: "submit", requestId: requestId(h, id) })
    await h.submitted(id)
    // One waits for the Direttivo, the other for a responsible first.
    await h.h.command(partner, id, { action: "access", explanation: "I am the new president" })
    await h.h.command(stranger, id, {
      action: "access",
      explanation: "I run the socials",
      verification: { method: "responsible" },
    })
    // An invitation not accepted yet waits for the person invited.
    await h.h.command(owner, id, { action: "invite", role: "collaborator", email: "new@example.org", explanation: "x" })
    const { id: registering } = await h.h.service.create(stranger, {
      profile: { ...profile, name: "Zeta" },
      explanation: "I founded it",
      submit: true,
      commandId: randomUUID(),
    })
    // Sent with the registration: it is reviewed after it, and not counted before.
    await saveProfile(h, stranger, registering)
    await h.h.command(stranger, registering, { action: "submit", requestId: requestId(h, registering) })
    const { counters } = await h.home.home(staff)
    expect(counters).toEqual({ profiles: 1, registrations: 1, access: 1, events: 1, handovers: 0 })
    expect(counters?.events).toBe((await h.events.queue(staff, "submitted")).length)
    expect((await h.home.home(owner)).counters).toBeNull()
    // The responsible who could confirm leaves: the Direttivo decides.
    h.h.rows.get(id)!.members.find((m) => m.sub === owner.sub)!.active = false
    expect((await h.home.home(staff)).counters?.access).toBe(2)
    // A deleted association leaves every queue.
    h.h.rows.get(id)!.deletedAt = new Date().toISOString()
    expect((await h.home.home(staff)).counters).toEqual({ ...empty, registrations: 1 })
  })

  it("sorts by urgency, date and name, always the same way", () => {
    const item = (fields: Partial<HomeItem>): HomeItem => ({
      kind: "event.changes",
      associationId: "00000000-0000-4000-8000-000000000001",
      associationName: "Beta",
      targetId: "a",
      urgency: "action",
      at: "2026-12-16T12:00:00.000Z",
      ...fields,
    })
    const sorted = [
      // The same instant, whatever the offset it is written with.
      item({ associationName: "àlfa", at: "2026-12-16T13:00:00+01:00" }),
      item({ targetId: "a" }),
      item({ targetId: "b" }),
      item({ kind: "event.toAnswer" }),
      item({ at: "2026-12-17T12:00:00.000Z" }),
      item({ kind: "contact.stale", at: null }),
      item({ kind: "event.draft", urgency: "todo", at: "2026-12-01T12:00:00.000Z" }),
      item({ kind: "event.upcoming", urgency: "info", at: "2026-12-01T12:00:00.000Z" }),
    ]
    expect(sortHomeItems([...sorted].reverse())).toEqual(sorted)
    expect(sortHomeItems([...sorted.slice(3), ...sorted.slice(0, 3)])).toEqual(sorted)
  })

  it("answers any signed-in account, with counters only for admin:access and associations:review together", async () => {
    const h = eventHarness()
    const id = await h.association()
    await h.submitted(id)
    const router = makeRouter(h.h.service, undefined, undefined, undefined, undefined, h.home)
    const call = (sub: string, permissions: string[]) => {
      const actor: Actor = { kind: "user", sub, client: "admin", telegramId: null }
      return router
        .createCaller({
          auth: { kind: "token", actor, scopes: new Set(["backend:admin"]) },
          access: {
            has: (_, permission) => permissions.includes(permission),
            current: () => null,
            subjectBySub: () => undefined,
            subjectByTelegramId: () => undefined,
            status: () => ({ fresh: true, generation: 1, subjects: 1, lastSyncAt: 1 }),
          },
        } satisfies Context)
        .home()
    }
    await expect(router.createCaller({}).home()).rejects.toMatchObject({ code: "UNAUTHORIZED" })
    expect(await call(outsider.sub, [])).toEqual({ items: [], counters: null })
    expect((await call(staff.sub, ["associations:review"])).counters).toBeNull()
    expect((await call(staff.sub, ["admin:access"])).counters).toBeNull()
    expect((await call(staff.sub, ["admin:access", "associations:review"])).counters).toEqual({
      profiles: 0,
      registrations: 0,
      access: 0,
      events: 1,
      handovers: 0,
    })
  })
})
