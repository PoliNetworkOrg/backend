import { isDeepStrictEqual } from "node:util"
import type { Contact, Profile, PublicContact, Request } from "./contract"
import type { Record as AssociationRecord } from "./service"

// An association's contacts by function (see "Contacts and collaborations" in docs/associations/README.md). The public
// ones live in the profile, reviewed and published with it; the others in the record, saved at once. Not to be confused
// with `supportContacts`, PoliNetwork's own contacts for applicants.

export const isPublicContact = (c: Contact): c is PublicContact => c.visibility === "public"

/** The profile proposal still open, if any: an association has one at most. */
export const workingProposal = (r: Pick<AssociationRecord, "requests">): Request | undefined =>
  r.requests.find((q) => q.kind === "content" && ["draft", "changes", "submitted"].includes(q.status))

/** The profile as it is being worked on: the open proposal's, else the registered one. */
export const workingProfile = (r: AssociationRecord): Profile => workingProposal(r)?.profile ?? r.profile

/**
 * Each contact once, the first copy: one made non-public stays in the published profile until the proposal that removes
 * it is approved, and stays in the registered one if that proposal is rejected.
 */
export function uniqueContacts(contacts: Contact[]): Contact[] {
  const seen = new Set<string>()
  return contacts.filter((c) => !seen.has(c.id) && seen.add(c.id))
}

/** The contacts a `contacts` command replaces: the working profile's public ones, then the others. */
export const allContacts = (r: AssociationRecord): Contact[] =>
  uniqueContacts([...workingProfile(r).contacts, ...r.contacts])

/**
 * Every contact the association has anywhere: those above, and those an open proposal removes, still in the registered
 * profile or on the website until it is approved.
 */
export const knownContacts = (r: AssociationRecord): Contact[] =>
  uniqueContacts([...allContacts(r), ...r.profile.contacts, ...(r.published?.contacts ?? [])])

/** Contacts without the account each is linked to, which only the association's representatives and approvers know. */
export const withoutLinks = <T extends Contact>(contacts: T[]): T[] => contacts.map((c) => ({ ...c, linkedSub: null }))

/**
 * Whether a contact is linked to someone who no longer represents the association. Worked out when it is read, from the
 * link shown: linking it again, or to no one, clears it at once.
 */
export const isStaleContact = (r: Pick<AssociationRecord, "members">, c: Contact) =>
  !!c.linkedSub && !r.members.some((m) => m.sub === c.linkedSub && m.active)

/**
 * The non-public copies of contacts made public but not on the website yet. They are kept, and shown to whoever saw
 * them, until the proposal is approved: rejected or withdrawn, the contact stays as it was.
 */
export function awaitingPublication(r: AssociationRecord, shown: PublicContact[]): Contact[] {
  const online = new Set([r.profile, r.published].flatMap((p) => p?.contacts.map((c) => c.id) ?? []))
  const proposed = new Set(shown.flatMap((c) => (online.has(c.id) ? [] : [c.id])))
  return r.contacts.filter((c) => proposed.has(c.id))
}

/** Without an open proposal, a contact has one copy: the public one if the profile lists it. */
export function dropReplacedContacts(r: AssociationRecord) {
  if (workingProposal(r)) return
  const listed = new Set(r.profile.contacts.map((c) => c.id))
  if (r.contacts.some((c) => listed.has(c.id))) r.contacts = r.contacts.filter((c) => !listed.has(c.id))
}

/** The contact for collaborations is cleared once it is nowhere: no proposal, profile or website has it. */
export function dropRemovedCollaborationContact(r: AssociationRecord) {
  const { contactId } = r.collaboration
  if (contactId && !knownContacts(r).some((c) => c.id === contactId))
    r.collaboration = { ...r.collaboration, contactId: null, updatedAt: new Date().toISOString() }
}

const named = ({ label, visibility }: Contact) => ({ label, visibility })
/** What a `contacts` command changed, for the history: labels and visibility, never a name, a phone or an address. */
export function describeContactChanges(before: Contact[], after: Contact[]) {
  const previous = new Map(before.map((c) => [c.id, c]))
  const kept = new Set(after.map((c) => c.id))
  return {
    added: after.filter((c) => !previous.has(c.id)).map(named),
    removed: before.filter((c) => !kept.has(c.id)).map(named),
    changed: after
      .filter((c) => {
        const was = previous.get(c.id)
        return was && !isDeepStrictEqual(was, c)
      })
      .map(named),
  }
}

/** How many contacts of each visibility there are: all the audit log keeps about them. */
export function contactCounts(contacts: Contact[]) {
  const counts = { public: 0, associations: 0, polinetwork: 0 }
  for (const c of contacts) counts[c.visibility]++
  return counts
}
