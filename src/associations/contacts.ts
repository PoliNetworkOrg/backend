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
 * Each contact once, the first copy: one made non-public stays in the registered profile and on the website until a
 * proposal without it is approved.
 */
export function uniqueContacts(contacts: Contact[]): Contact[] {
  const seen = new Set<string>()
  return contacts.filter((c) => !seen.has(c.id) && seen.add(c.id))
}

/**
 * A profile's contacts without those since made non-public. The public copy of one stays in the registered profile and
 * on the website until a proposal without it is approved, but the association's choice stands even when that proposal
 * is withdrawn or rejected, and after it is approved. No other proposal or publication brings it back, whatever its
 * client sends: only a `contacts` command makes it public again, by adding it to the open proposal.
 */
export function withoutRestricted<T extends Contact>(r: AssociationRecord, contacts: T[]): T[] {
  const proposed = new Set(workingProposal(r)?.profile?.contacts.map((c) => c.id))
  const restricted = new Set(r.contacts.flatMap((c) => (proposed.has(c.id) ? [] : [c.id])))
  return contacts.filter((c) => !restricted.has(c.id))
}

/**
 * The contacts a `contacts` command replaces: the public ones of the open proposal, else of the registered profile
 * without those since made non-public, then the others.
 */
export const allContacts = (r: AssociationRecord): Contact[] =>
  uniqueContacts([
    ...(workingProposal(r)?.profile?.contacts ?? withoutRestricted(r, r.profile.contacts)),
    ...r.contacts,
  ])

/**
 * Every contact the association has anywhere: those above, and those an open proposal removes, still in the registered
 * profile or on the website until it is approved.
 */
export const knownContacts = (r: AssociationRecord): Contact[] =>
  uniqueContacts([...allContacts(r), ...r.profile.contacts, ...(r.published?.contacts ?? [])])

/** Every profile a record keeps, closed proposals' too. */
const storedProfiles = (r: AssociationRecord): Profile[] =>
  [r.profile, r.published, ...r.requests.map((q) => q.profile)].flatMap((p) => p ?? [])

/** How many contacts `eraseContacts` erases, each once however many copies the record keeps. */
export const countStoredContacts = (r: AssociationRecord): number =>
  uniqueContacts([...r.contacts, ...storedProfiles(r).flatMap((p) => p.contacts)]).length

/**
 * Erases every contact of an association merged into another, closed proposals' too: it never comes back, so nobody
 * needs those names and numbers any more.
 */
export function eraseContacts(r: AssociationRecord) {
  r.contacts = []
  for (const p of storedProfiles(r)) p.contacts = []
  r.collaboration = { ...r.collaboration, open: false, contactId: null }
}

/** Contacts without the account each is linked to, which only the association's representatives and approvers know. */
export const withoutLinks = <T extends Contact>(contacts: T[]): T[] => contacts.map((c) => ({ ...c, linkedSub: null }))

/**
 * Whether a contact is linked to someone who no longer represents the association. Worked out when it is read, from the
 * link shown: linking it again, or to no one, clears it at once.
 */
export const isStaleContact = (r: Pick<AssociationRecord, "members">, c: Contact) =>
  !!c.linkedSub && !r.members.some((m) => m.sub === c.linkedSub && m.active)

/**
 * The public contacts sent, in the order of the profile being worked on, new ones last. A contact made non-public is
 * read after the others, so the order sent says nothing: made public again as it was, it is not a change to approve.
 */
export function inWorkingOrder(r: AssociationRecord, shown: PublicContact[]): PublicContact[] {
  const position = new Map(workingProfile(r).contacts.map((c, index) => [c.id, index]))
  const at = (c: PublicContact) => position.get(c.id) ?? position.size
  return shown.toSorted((a, b) => at(a) - at(b))
}

/**
 * The non-public copies of contacts made public in a way still to approve: not in the registered profile, or there with
 * other content. They are kept, and shown to whoever saw them, until the proposal is approved: rejected or withdrawn,
 * the contact stays as it was.
 */
export function awaitingPublication(r: AssociationRecord, shown: PublicContact[]): Contact[] {
  const approved = new Map(r.profile.contacts.map((c) => [c.id, c]))
  const proposed = new Set(shown.flatMap((c) => (isDeepStrictEqual(approved.get(c.id), c) ? [] : [c.id])))
  return r.contacts.filter((c) => proposed.has(c.id))
}

/**
 * Once a profile is approved or published, the contacts it makes public lose the non-public copy kept until then, unless
 * a proposal still open leaves them out or has another version of them: rejected or withdrawn, the copy is what is left.
 */
export function dropReplacedContacts(r: AssociationRecord) {
  const working = new Map(workingProfile(r).contacts.map((c) => [c.id, c]))
  const listed = new Set(r.profile.contacts.flatMap((c) => (isDeepStrictEqual(working.get(c.id), c) ? [c.id] : [])))
  r.contacts = r.contacts.filter((c) => !listed.has(c.id))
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
