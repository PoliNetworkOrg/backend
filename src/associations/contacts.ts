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

/** Every contact the association has anywhere: those above, and those its published profile still shows. */
export const knownContacts = (r: AssociationRecord): Contact[] =>
  uniqueContacts([...allContacts(r), ...(r.published?.contacts ?? [])])

/** Contacts without the account each is linked to, which only the association's representatives and approvers know. */
export const withoutLinks = <T extends Contact>(contacts: T[]): T[] => contacts.map((c) => ({ ...c, linkedSub: null }))

/**
 * Recomputes which contacts are linked to someone who no longer represents the association. Run after every change of
 * the record or of its representatives, under the same lock, so it never drifts. Tolerates a record saved before
 * contacts existed, as an account merge reads it.
 */
export function refreshStaleContacts(r: AssociationRecord) {
  const active = new Set(r.members.flatMap((m) => (m.active ? [m.sub] : [])))
  const profiles = [r.profile, r.published, workingProposal(r)?.profile]
  const contacts: Contact[] = [...profiles.flatMap((p) => p?.contacts ?? []), ...(r.contacts ?? [])]
  r.staleContacts = [...new Set(contacts.flatMap((c) => (c.linkedSub && !active.has(c.linkedSub) ? [c.id] : [])))]
}

/** The contact for collaborations is cleared once it is nowhere: not in the working profile, the others or the website. */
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
