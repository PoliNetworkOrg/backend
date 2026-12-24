import { randomUUID } from "node:crypto"
import { allContacts, isStaleContact, uniqueContacts } from "./contacts"
import type { Contact, Handover, HandoverChecklist, HandoverStep, Request } from "./contract"
import { type Record as AssociationRecord, liveMembershipRequest } from "./service"

// The guided handover (see "Handover" in docs/associations/README.md): an outgoing responsible finds a successor, reviews
// the personal contacts and checks the open work. It never changes a representation by itself, and an association has
// one at most.

type OpenWorkItem = { id: string; title: string; status: string }
/** The association's own events and its promotion requests, which its record doesn't hold. */
export type OpenWork = { events: OpenWorkItem[]; promotions: OpenWorkItem[] }
export const NO_OPEN_WORK: OpenWork = { events: [], promotions: [] }
const OPEN_EVENTS = ["draft", "submitted", "changes_requested"]
const OPEN_PROMOTIONS = ["draft", "submitted", "changes_requested", "approved", "scheduled"]
const OPEN_PROFILES = ["draft", "changes", "submitted"]

const isResponsible = (r: Pick<AssociationRecord, "members">, matches: (sub: string) => boolean) =>
  r.members.some((m) => m.active && m.role === "responsible" && matches(m.sub))
/** Another active responsible, who carries on when the outgoing one is done. */
const successorReady = (r: Pick<AssociationRecord, "members">, h: Handover) =>
  isResponsible(r, (sub) => sub !== h.outgoingSub)

const isPersonal = (h: Handover) => (c: Contact) => c.linkedSub === h.outgoingSub || !!c.name.trim() || !!c.phone.trim()
/**
 * What the outgoing responsible reviews: the contacts linked to them, or with a person's name or a phone number. Also
 * those only the website still shows, removed or made impersonal by a proposal PoliNetwork hasn't approved, and those
 * other associations still see as they were before such a proposal made them public.
 */
export const personalContacts = (r: AssociationRecord, h: Handover): Contact[] =>
  uniqueContacts([...allContacts(r), ...r.contacts, ...(r.published?.contacts ?? [])].filter(isPersonal(h)))
/**
 * Those stale in the version the association works on. An earlier copy, on the website or kept for other associations,
 * goes away when PoliNetwork approves the proposal that corrected it.
 */
const hasStaleContacts = (r: AssociationRecord, h: Handover) =>
  allContacts(r)
    .filter(isPersonal(h))
    .some((c) => isStaleContact(r, c))

export const startHandover = (outgoingSub: string): Handover => ({
  id: randomUUID(),
  outgoingSub,
  startedAt: new Date().toISOString(),
  contactsConfirmedAt: null,
  openItemsReviewedAt: null,
})

/**
 * What is left to do, for the outgoing responsible. `requests` are those they may read: a request someone else sent
 * stays between its author and PoliNetwork here too.
 */
export function handoverChecklist(
  r: AssociationRecord,
  h: Handover,
  requests: readonly Request[],
  work: OpenWork
): HandoverChecklist {
  const now = new Date().toISOString()
  return {
    successorReady: successorReady(r, h),
    pendingSuccessors: requests
      .filter(
        (q) =>
          // Never an invitation that has expired: no one can accept it any more.
          ((q.kind === "access" && (q.status === "submitted" || q.status === "changes")) ||
            liveMembershipRequest(r, q, now)) &&
          q.role === "responsible" &&
          !q.remove &&
          q.targetSub !== h.outgoingSub
      )
      .map((q) => ({
        requestId: q.id,
        kind: q.kind === "access" ? "access" : q.membershipSource === "invite" ? "invitation" : "role",
        name: q.targetName || q.email || q.byName,
        status: q.status,
        accepted: q.accepted,
      })),
    personalContacts: personalContacts(r, h).map((c) => c.id),
    openItems: {
      profileRequests: requests
        .filter((q) => q.kind === "content" && OPEN_PROFILES.includes(q.status))
        .map((q) => ({ id: q.id, title: q.profile?.name ?? "", status: q.status })),
      events: work.events.filter((e) => OPEN_EVENTS.includes(e.status)),
      promotions: work.promotions.filter((p) => OPEN_PROMOTIONS.includes(p.status)),
    },
  }
}

const STALE = "Update the stale contacts before confirming the handover"
/** Why a step can't be confirmed now, or null. `shown`: the personal contacts the outgoing responsible reviewed. */
export function confirmRefusal(r: AssociationRecord, h: Handover, step: HandoverStep, shown: readonly string[]) {
  if (step === "openItems") return null
  if (hasStaleContacts(r, h)) return STALE
  const personal = personalContacts(r, h)
  const reviewed = new Set(shown)
  if (personal.length !== reviewed.size || personal.some((c) => !reviewed.has(c.id)))
    return "The contacts changed. Review them again before confirming."
  return null
}

/** Why it can't be completed now, or null. */
export function completeRefusal(r: AssociationRecord, h: Handover) {
  if (!successorReady(r, h)) return "Get a new responsible approved before completing the handover"
  if (!h.contactsConfirmedAt || !h.openItemsReviewedAt) return "Confirm both steps before completing the handover"
  // One may have gone stale since the contacts were confirmed.
  if (hasStaleContacts(r, h)) return STALE
  return null
}

/**
 * Closes the handover, with a history entry, once its outgoing responsible no longer is one (they left, were revoked,
 * removed or made a collaborator) or the association is archived, deleted or merged into another. Run after any change
 * to the record; `actor` is who made it.
 */
export function settleHandover(r: AssociationRecord, actor: string) {
  const h = r.handover
  if (!h) return
  if (!r.deletedAt && r.status !== "archived" && isResponsible(r, (sub) => sub === h.outgoingSub)) return
  r.handover = null
  r.events.push({
    id: randomUUID(),
    at: new Date().toISOString(),
    actor,
    action: "handover.cancelled",
    detail: JSON.stringify({ byOperator: false, automatic: true }),
  })
}
