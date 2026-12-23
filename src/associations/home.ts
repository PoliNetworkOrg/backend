import { allContacts, isStaleContact, workingProposal } from "./contacts"
import type { Home, HomeItem, HomeItemKind, Request } from "./contract"
import type { createEventService, HomeEvent } from "./events"
import type { createPromotionService, StoredPromotion } from "./promotions"
import {
  canBePublished,
  canConfirmAccess,
  canReply,
  isRepresentationRequest,
  type Record,
  type Viewer,
} from "./service"

// "Da fare": what needs an account's attention across the associations it deals with, and how long the approvers'
// queues are (see "Home" in docs/associations/README.md). Computed from the current state on every call, never stored.

const DAY_MS = 86_400_000

/** Who waits on whom. */
export const HOME_URGENCY = {
  "profile.changes": "action",
  "profile.draft": "todo",
  "profile.toSubmit": "todo",
  "profile.unpublished": "todo",
  "access.toConfirm": "action",
  "request.changes": "action",
  "contact.stale": "action",
  "event.toAnswer": "action",
  "event.changes": "action",
  "event.draft": "todo",
  "event.upcoming": "info",
  "promotion.changes": "action",
  "promotion.draft": "todo",
  "promotion.scheduled": "info",
  "promotion.published": "info",
  "handover.ongoing": "todo",
} satisfies { [K in HomeItemKind]: HomeItem["urgency"] }
/** What the commands refuse while the association is suspended: nothing to do about them until it is active again. */
const NEEDS_ACTIVE: ReadonlySet<HomeItemKind> = new Set(["profile.changes", "contact.stale"])
const ORDER = { action: 0, todo: 1, info: 2 }

type Found = { kind: HomeItemKind; targetId: string | null; at: string | null }

/**
 * An association's event items: an invitation to answer (as the organizer of a Direttivo's event or as a co-organizer),
 * else its own event to integrate or to send; and, apart, the events the website shows in the next 7 days, its own or
 * co-organized.
 */
export function eventItems(
  events: readonly Pick<
    HomeEvent,
    | "id"
    | "associationId"
    | "organizerConsent"
    | "organizerNamed"
    | "coOrganizers"
    | "status"
    | "canEdit"
    | "content"
    | "published"
  >[],
  associationId: string,
  now = Date.now()
): Found[] {
  const items: Found[] = []
  for (const e of events) {
    const at = e.content.startsAt
    const own = e.associationId === associationId
    const toAnswer =
      (own && e.organizerConsent?.canRespond) || e.coOrganizers.some((a) => a.id === associationId && a.canRespond)
    if (toAnswer) items.push({ kind: "event.toAnswer", targetId: e.id, at })
    else if (own && e.canEdit && e.status === "changes_requested")
      items.push({ kind: "event.changes", targetId: e.id, at })
    else if (own && e.canEdit && e.status === "draft") items.push({ kind: "event.draft", targetId: e.id, at })
    // The approved version stays online while a change awaits review.
    const published = e.status === "cancelled" ? null : e.published
    // Declined, a Direttivo's event may stay online, but under PoliNetwork's name. Its answer to a later version, not
    // online yet, changes nothing.
    const organizes = own && e.organizerNamed
    const startsAt = Date.parse(published?.content.startsAt ?? "")
    if (
      published &&
      (organizes || published.coOrganizers.some((a) => a.id === associationId)) &&
      startsAt >= now &&
      startsAt <= now + 7 * DAY_MS
    )
      items.push({ kind: "event.upcoming", targetId: e.id, at: published.content.startsAt })
  }
  return items
}

/**
 * An association's promotion items for one of its representatives: a request PoliNetwork sent back, a draft (its
 * author's, or any for a responsible), one scheduled within 7 days, one published in the last 7.
 */
export function promotionItems(
  promotions: readonly Pick<StoredPromotion, "id" | "status" | "authorSub" | "content" | "scheduledAt" | "published">[],
  viewer: { sub: string; responsible: boolean; active: boolean },
  now = Date.now()
): Found[] {
  return promotions.flatMap((p): Found[] => {
    const item = (kind: HomeItemKind, at: string | null): Found[] => [{ kind, targetId: p.id, at }]
    switch (p.status) {
      case "changes_requested":
        // A suspended association cannot change it.
        return viewer.active ? item("promotion.changes", p.content.desiredAt) : []
      case "draft":
        return viewer.responsible || p.authorSub === viewer.sub ? item("promotion.draft", p.content.desiredAt) : []
      case "scheduled": {
        const at = Date.parse(p.scheduledAt ?? "")
        return at >= now && at <= now + 7 * DAY_MS ? item("promotion.scheduled", p.scheduledAt) : []
      }
      case "published": {
        const at = Date.parse(p.published?.at ?? "")
        return at <= now && at >= now - 7 * DAY_MS ? item("promotion.published", p.published?.at ?? null) : []
      }
      default:
        return []
    }
  })
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
const byName = new Intl.Collator("it").compare
/** Urgency, then `at` (undated last), then the association's name; kind and target settle what is still equal. */
export function sortHomeItems(items: HomeItem[]) {
  return items.sort(
    (a, b) =>
      ORDER[a.urgency] - ORDER[b.urgency] ||
      (a.at === b.at ? 0 : a.at === null ? 1 : b.at === null ? -1 : Date.parse(a.at) - Date.parse(b.at)) ||
      byName(a.associationName, b.associationName) ||
      compare(a.associationId, b.associationId) ||
      compare(a.kind, b.kind) ||
      compare(a.targetId ?? "", b.targetId ?? "")
  )
}

/** The items from the association's own record, for one of its active representatives. */
function representativeItems(r: Record, v: Viewer, role: Record["members"][number]["role"]): Found[] {
  const items: Found[] = []
  const responsible = role === "responsible"
  const working = workingProposal(r)
  if (working?.status === "changes")
    items.push({ kind: "profile.changes", targetId: working.id, at: working.createdAt })
  if (working?.status === "draft") {
    // Only a responsible sends it, once it is complete.
    if (responsible && working.explanation.trim() && working.profile && canBePublished(working.profile))
      items.push({ kind: "profile.toSubmit", targetId: working.id, at: working.createdAt })
    else if (working.by === v.sub) items.push({ kind: "profile.draft", targetId: working.id, at: working.createdAt })
  }
  if (!responsible) return items
  if (r.registered && !r.published && !working) items.push({ kind: "profile.unpublished", targetId: null, at: null })
  for (const q of r.requests)
    if (canConfirmAccess(r, q, v.sub)) items.push({ kind: "access.toConfirm", targetId: q.id, at: q.createdAt })
  for (const c of allContacts(r))
    if (isStaleContact(r, c)) items.push({ kind: "contact.stale", targetId: c.id, at: null })
  if (r.handover?.outgoingSub === v.sub)
    items.push({ kind: "handover.ongoing", targetId: r.handover.id, at: r.handover.startedAt })
  return items
}

/**
 * The requests to integrate, for whoever can answer, and an applicant's profile prepared beside a registration, to send
 * or to change. A request to represent a suspended association cannot be answered.
 */
function applicantItems(r: Record, v: Viewer, member: boolean): Found[] {
  const items: Found[] = []
  const answerable = (q: Request) =>
    q.kind !== "content" && !(r.status === "suspended" && isRepresentationRequest(q)) && canReply(r, q, v)
  for (const q of r.requests)
    if (q.status === "changes" && answerable(q))
      items.push({ kind: "request.changes", targetId: q.id, at: q.createdAt })
  const working = workingProposal(r)
  if (!member && !r.registered && working?.by === v.sub && working.status !== "submitted")
    items.push({
      kind: working.status === "changes" ? "profile.changes" : "profile.draft",
      targetId: working.id,
      at: working.createdAt,
    })
  return items
}

/** Each as its queue lists it, and the handovers in progress. A profile sent with a registration waits for the registration's approval. */
function requestCounters(records: Record[]) {
  const counters = { profiles: 0, registrations: 0, access: 0, handovers: 0 }
  for (const r of records) {
    if (r.handover) counters.handovers++
    for (const q of r.requests) {
      if (q.status !== "submitted") continue
      if (q.kind === "registration") counters.registrations++
      else if (q.kind === "content") counters.profiles += r.registered ? 1 : 0
      // Waiting for the Direttivo: not for a responsible's confirmation, and an invitation only once accepted.
      else if (q.kind === "membership" ? q.accepted : !r.members.some((m) => canConfirmAccess(r, q, m.sub)))
        counters.access++
    }
  }
  return counters
}

export function createHomeService(
  registry: { list(): Promise<Record[]> },
  events: Pick<ReturnType<typeof createEventService>, "forHome" | "countSubmitted">,
  promotions: Pick<ReturnType<typeof createPromotionService>, "forHome" | "counts">
) {
  return {
    async home(v: Viewer): Promise<Home> {
      const now = Date.now()
      // One read of the register, then one of the events and one of the promotions of every association concerned.
      // Archived and deleted associations produce nothing.
      const register = await registry.list()
      const records = register.filter((r) => !r.deletedAt && r.status !== "archived")
      const memberOf = (r: Record) => r.members.find((m) => m.sub === v.sub && m.active)
      const own = records.filter((r) => r.registered && memberOf(r)).map((r) => r.id)
      const [calendar, submittedEvents, requested, promotionCounters] = await Promise.all([
        events.forHome(v, register),
        v.operator ? events.countSubmitted() : 0,
        own.length ? promotions.forHome(own, new Date(now)) : [],
        v.promotionReviewer ? promotions.counts(new Date(now)) : null,
      ])
      const promotionsOf = Map.groupBy(requested, (p) => p.associationId)
      const items: HomeItem[] = []
      for (const r of records) {
        const member = memberOf(r)
        const found = [...applicantItems(r, v, !!member), ...(member ? representativeItems(r, v, member.role) : [])]
        // The Direttivo has its own events to prepare for an association, without being reminded of its calendar.
        for (const item of eventItems(calendar.get(r.id) ?? [], r.id, now))
          if (member || item.kind !== "event.upcoming") found.push(item)
        if (member)
          found.push(
            ...promotionItems(
              promotionsOf.get(r.id) ?? [],
              { sub: v.sub, responsible: member.role === "responsible", active: r.status === "active" },
              now
            )
          )
        for (const { kind, targetId, at } of found) {
          const urgency = HOME_URGENCY[kind]
          if (r.status === "suspended" && (urgency !== "action" || NEEDS_ACTIVE.has(kind))) continue
          items.push({ kind, associationId: r.id, associationName: r.profile.name, targetId, urgency, at })
        }
      }
      return {
        items: sortHomeItems(items),
        // Each counter only with the permission that reviews its queue: promotions apart from the rest.
        counters: v.operator
          ? { ...requestCounters(records), events: submittedEvents, ...promotionCounters }
          : promotionCounters,
      }
    },
  }
}
