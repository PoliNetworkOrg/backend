import { createHash, randomBytes, randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { TRPCError } from "@trpc/server"
import type { z } from "zod"
import {
  allContacts,
  awaitingPublication,
  contactCounts,
  countStoredContacts,
  describeContactChanges,
  dropRemovedCollaborationContact,
  dropReplacedContacts,
  eraseContacts,
  inWorkingOrder,
  isPublicContact,
  isStaleContact,
  knownContacts,
  uniqueContacts,
  withoutLinks,
  withoutRestricted,
  workingProfile,
  workingProposal,
} from "./contacts"
import type {
  Collaboration,
  Command,
  Contact,
  createSchema,
  Event,
  Handover,
  Member,
  Profile,
  ProfileInput,
  Request,
  RequesterIdentity,
} from "./contract"
import { MAX_OTHER_CONTACTS, MAX_PUBLIC_CONTACTS } from "./contract"
import { type CourseCatalogue, campusesOf, checkProfileCourses, namesCourses, sortCatalogue } from "./courses"
import type { CreditNotice } from "./credits"
import type { EventInvite, EventNotice } from "./events"
import {
  completeRefusal,
  confirmRefusal,
  handoverChecklist,
  NO_OPEN_WORK,
  type OpenWork,
  settleHandover,
  startHandover,
} from "./handover"
import type { PromotionNotice } from "./promotions"

/**
 * Who is calling. `operator` approves (`admin:access` + `associations:review`). A representative needs no permission:
 * the approved representation in the association's record is what lets them act on it, and only on it. `override`
 * (an operator with `associations:override`, which only the Master Admin holds) may also publish a Direttivo's event
 * without the associations' answers, to fix extreme cases.
 */
export type Viewer = {
  sub: string
  name: string
  operator: boolean
  override?: boolean
  /** Decides on promotion requests (`associations:promotions:review`): apart from `operator`, neither includes the other. */
  promotionReviewer?: boolean
  /** Runs the promotion credits (`associations:credits:manage`), likewise on its own. */
  creditsManager?: boolean
  email?: string
  identity?: RequesterIdentity
}
export type Invitation = { requestId: string; hash: string; expiresAt: string }
/** `endedAt`: when an inactive representation ended (left, revoked, archived), for those that ended after it was added. */
export type StoredMember = Member & { endedAt?: string }
export type Record = {
  id: string
  legacyId: number | null
  revision: number
  creator: string
  registered: boolean
  status: "pending" | "active" | "suspended" | "archived"
  profile: Profile
  published: Profile | null
  members: StoredMember[]
  requests: Request[]
  events: Event[]
  invitations: Invitation[]
  /** The contacts other associations or PoliNetwork only may see; the public ones are in the profile. */
  contacts: Contact[]
  collaboration: Collaboration
  /** The one in progress. */
  handover: Handover | null
  notes: string
  commands: (string | CommandReceipt)[]
  creationFingerprint?: string
  importedPublicationText?: Pick<Profile, "name" | "descriptionIt" | "descriptionEn">
  /** Deleted by the Direttivo (see `retire`): kept, with its history, for approvers only. */
  deletedAt?: string
  deletedReason?: string
  /** The association it was merged into, when deleted by a merge. */
  mergedInto?: string
  /** The requests of an unregistered application its deletion closed, with what they were, for `restore`. */
  deletionClosed?: { id: string; status: Request["status"]; response: string }[]
  /** Invitations already accepted, until they would have expired: accepting again with that account answers the same. */
  acceptedInvitations?: (Invitation & { sub: string })[]
}
/** An account PoliNetwork Auth knows, found by its address for a representative added without an invitation. */
export type Account = { sub: string; name: string; email: string | null }
/**
 * A calendar event a merge moved to the destination. `waiting` when it still waits for answers (`submitted`); `invite`
 * when it now waits for the destination's answer, which it was never asked for: the source's invitation, still
 * unanswered, moved with it.
 */
export type MovedEvent = { id: string; invite: boolean; waiting: boolean }
/** What a command changed, for the audit log: the states of what it names, and the events a merge moved. */
export type CommandResult = {
  id: string
  replayed: boolean
  /** Saved what was already there: nothing to record. */
  unchanged?: boolean
  before?: unknown
  after?: unknown
  movedEvents?: MovedEvent[]
}
type CommandReceipt = { key: string; fingerprint: string; id: string }
type ReviewDecision = Extract<Command, { action: "review" }>["decision"]

/** An email in the outbox; `text` is one paragraph per line, `action` the button (its URL scrubbed once sent). */
export type Mail = {
  id: string
  /** Empty when the address is read from the account in `recipient` as it is sent. */
  to: string
  subject: string
  text: string
  action?: { label: string; url: string }
  invitation?: { associationId: string; requestId: string; hash: string }
  reviewDecision?: ReviewDecision
  /** A calendar event notification, sent with the standard email layout instead of `text`. */
  event?: EventNotice
  /** A promotion's notification, likewise, always with an empty `to`. */
  promotion?: PromotionNotice
  /** A sanction on the association's credits, likewise. */
  credits?: CreditNotice
  /** Sent only while `sub` still represents the association, as the outbox checks before sending. */
  recipient?: { associationId: string; sub: string }
  accessConfirmation?: { associationId: string; requestId: string; sub: string }
  eventInvite?: EventInvite
}
/** What a change may emit besides the record, and the requester's requests in the last day, counted under a lock. */
export type ChangeEffects = { mail: Mail[]; recentRequests: number; recentInvitation: boolean }
export type Store = {
  list(): Promise<Record[]>
  get(id: string): Promise<Record | null>
  byInvitation(hash: string): Promise<Record | null>
  published(): Promise<Record[]>
  /** Registered, active associations, published or not: the directory applicants search. */
  active(): Promise<Record[]>
  /** How many of them the directory lists: counted, no record is loaded. */
  countActive(): Promise<number>
  /**
   * `prepare` runs only for a new registration, once no saved one answers the command, and outside the transaction: it
   * may read the database without holding a connection. The check it returns runs in the transaction, and refuses the
   * registration by throwing.
   */
  create(
    record: Record,
    commandId: string,
    actor: string,
    prepare?: () => Promise<() => void>
  ): Promise<{ id: string; replayed: boolean }>
  /**
   * Changes two records under their row locks. With `moveEvents`, the source's calendar events move to the destination in
   * the same transaction (`moveEventAssociation`): its own, and those it co-organizes. It is told which ones moved. The
   * source's promotions move too, as they are.
   */
  transfer<T>(
    from: string,
    to: string,
    operation: (source: Record, destination: Record) => T,
    actor?: string,
    moveEvents?: (moved: MovedEvent[]) => void
  ): Promise<T>
  /**
   * Changes one record under its row lock. A change that archives or deletes the association also withdraws its open
   * promotions, in the same transaction. With `requester`, first takes that account's lock and counts its access and
   * representative requests of the last day (`recentRequests`), so concurrent requests can't pass the limit together.
   */
  change<T>(
    id: string,
    operation: (record: Record, effects: ChangeEffects) => T,
    options?: { requester?: string; actor?: string; recipient?: string }
  ): Promise<T>
}
function fail(
  code: "FORBIDDEN" | "NOT_FOUND" | "CONFLICT" | "BAD_REQUEST" | "TOO_MANY_REQUESTS",
  message: string
): never {
  throw new TRPCError({ code, message })
}
const MAX_COMMAND_KEYS = 200
const invitationDate = new Intl.DateTimeFormat("it-IT", {
  dateStyle: "long",
  timeStyle: "short",
  timeZone: "Europe/Rome",
})

const reviewSubject = {
  approve: "Richiesta approvata",
  changes: "Integrazioni richieste",
  reject: "Richiesta respinta",
} satisfies { [Decision in ReviewDecision]: string }

function reviewMailText(request: Request, associationName: string, decision: ReviewDecision) {
  const purpose =
    request.kind === "registration"
      ? "registrazione"
      : request.kind === "content"
        ? "pubblicazione della scheda"
        : request.kind === "access" || request.membershipSource === "invite"
          ? "accesso come referente"
          : request.remove
            ? "rimozione di un referente"
            : "cambio di ruolo"
  const subject = `${reviewSubject[decision]} — ${associationName}`
  const description = `la richiesta di ${purpose} per ${associationName}`
  if (decision === "changes") {
    return {
      subject,
      text: [
        `PoliNetwork ti chiede di integrare ${description}.`,
        "Apri la richiesta per leggere le indicazioni e inviare le integrazioni.",
      ].join("\n"),
    }
  }
  if (decision === "reject") {
    return {
      subject,
      text: [`PoliNetwork ha respinto ${description}.`, "Apri la richiesta per leggere la motivazione."].join("\n"),
    }
  }
  const next =
    request.kind === "content"
      ? "La scheda approvata è ora pubblicata sul sito di PoliNetwork."
      : request.kind === "registration"
        ? request.targetSub
          ? "L’associazione è ora nel registro. Da Le mie associazioni puoi gestirla e proporre la scheda per il sito."
          : "L’associazione è ora nel registro."
        : request.kind === "access" || request.membershipSource === "invite"
          ? "Ora puoi gestire l’associazione dal portale con l’account approvato."
          : "Puoi consultare l’elenco aggiornato dei referenti nel portale."
  return { subject, text: [`PoliNetwork ha approvato ${description}.`, next].join("\n") }
}
/** Access and representative requests an account may open per day, across associations. */
export const MAX_DAILY_REQUESTS = 20
/** Representatives per association, active ones and those awaiting approval together. */
export const MAX_REPRESENTATIVES = 10
const hash = (token: string) => createHash("sha256").update(token).digest("hex")
export const fingerprint = (input: unknown) =>
  hash(
    JSON.stringify(input, (_key, value) =>
      value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(
            Object.keys(value)
              .sort()
              .map((key) => [key, value[key]])
          )
        : value
    )
  )
/**
 * The fingerprint of a registration. The course fields and the contacts count only once they leave their defaults, as a
 * profile was fingerprinted before they existed: a retry of a registration saved then still finds it. A command needs none of this:
 * it leaves out the fields its client does not know, as it did then.
 */
function registrationFingerprint(input: { profile: Profile }) {
  const { courses, crossProgramme, campuses, contacts, ...rest } = input.profile
  return fingerprint({
    ...input,
    profile: {
      ...rest,
      ...(courses.length ? { courses } : {}),
      ...(crossProgramme ? { crossProgramme } : {}),
      ...(campuses.length ? { campuses } : {}),
      ...(contacts.length ? { contacts } : {}),
    },
  })
}
/**
 * The profile a `save` or `publish` leaves, with the course fields and contacts its client left out (see
 * `profileInputSchema`) as they are now: in the request being edited, else in the published profile, else in the
 * registered one. The contacts made non-public meanwhile, which a client may still send as a profile listed them, are
 * left out.
 */
function completeProfile(input: ProfileInput, r: Record, requestId: string | null = null): Profile {
  const edited = r.requests.find((q) => q.id === requestId)?.profile
  const current = edited ?? r.published ?? r.profile
  const contacts = input.contacts ?? current.contacts
  return {
    ...input,
    courses: input.courses ?? current.courses,
    crossProgramme: input.crossProgramme ?? current.crossProgramme,
    campuses: input.campuses ?? current.campuses,
    contacts: withoutRestricted(r, contacts),
  }
}
/** A read whose failure waits for the caller that needs the value: a retry answered by its receipt never does. */
const settled = <T>(read: Promise<T>): Promise<() => T> =>
  read.then(
    (value) => () => value,
    (error: unknown) => () => {
      throw error
    }
  )
function replay(r: Record, key: string, digest: string) {
  const prior = r.commands.find((entry) => (typeof entry === "string" ? entry : entry.key) === key)
  if (!prior) return
  if (typeof prior === "string" || prior.fingerprint !== digest)
    fail("CONFLICT", "This command ID was already used. Reload before continuing.")
  return { id: prior.id, replayed: true }
}
function remember(r: Record, receipt: CommandReceipt) {
  r.commands.push(receipt)
  if (r.commands.length > MAX_COMMAND_KEYS) r.commands.splice(0, r.commands.length - MAX_COMMAND_KEYS)
}
/** The account's active representation. */
const memberOf = (r: Record, sub: string | null) => r.members.find((m) => m.sub === sub && m.active)
/**
 * A representation the viewer can act on: approved here, on an association that isn't archived. Archiving ends
 * representation even though the member rows stay.
 */
const activeMember = (r: Record, v: Viewer) => (r.status !== "archived" ? memberOf(r, v.sub) : undefined)
const awaitingDecision = (q: Request) => q.status === "submitted" || q.status === "changes"

export const isRepresentationRequest = (q: Request) => q.kind === "access" || q.kind === "membership"

export const hasOpenRepresentationRequest = (r: Record, sub: string) =>
  r.requests.some((q) => isRepresentationRequest(q) && q.targetSub === sub && awaitingDecision(q))

/** Accepted requests count without a token; unaccepted invitations count only while their link still works. */
export const liveMembershipRequest = (r: Record, q: Request, now: string) =>
  q.kind === "membership" &&
  awaitingDecision(q) &&
  (q.accepted || r.invitations.some((invite) => invite.requestId === q.id && invite.expiresAt > now))

/**
 * Active representatives plus those proposed or asking for access and awaiting a decision. A role change for someone
 * already active adds no one.
 */
const representatives = (r: Record, now = new Date().toISOString()) =>
  r.members.filter((m) => m.active).length +
  r.requests.filter(
    (q) =>
      (liveMembershipRequest(r, q, now) || (q.kind === "access" && awaitingDecision(q))) &&
      !q.remove &&
      !memberOf(r, q.targetSub)
  ).length
/** Ends an active representation, remembering when. */
function end(member: StoredMember, at = new Date().toISOString()) {
  if (!member.active) return
  member.active = false
  member.endedAt = at
}
/** Stop pending requests that would otherwise carry an ended representation forward. */
export function closePendingRepresentation(r: Record, response: string, matches: (q: Request) => boolean) {
  const closed = new Set<string>()
  for (const q of r.requests) {
    if (!isRepresentationRequest(q) || !awaitingDecision(q) || !matches(q)) continue
    q.status = "withdrawn"
    q.response = response
    q.updatedAt = new Date().toISOString()
    closed.add(q.id)
  }
  r.invitations = r.invitations.filter((i) => !closed.has(i.requestId))
  return closed.size > 0
}

const endRepresentation = (r: Record, sub: string, except?: string) =>
  closePendingRepresentation(
    r,
    "Referente rimosso",
    (q) => q.id !== except && (q.targetSub === sub || (q.kind === "membership" && q.by === sub && !q.staffProposal))
  )

/** The handover in progress, if the viewer started it. */
const ownHandover = (r: Record, v: Viewer) =>
  r.handover?.outgoingSub === v.sub && activeMember(r, v) ? r.handover : null
const accessible = (r: Record, v: Viewer) => (r.deletedAt ? v.operator : accessibleRecord(r, v))
const accessibleRecord = (r: Record, v: Viewer) =>
  v.operator ||
  !!activeMember(r, v) ||
  r.creator === v.sub ||
  r.requests.some((q) => q.kind !== "content" && (q.by === v.sub || q.targetSub === v.sub))
const writable = (r: Record, v: Viewer) => v.operator || (r.status === "active" && !!activeMember(r, v))
const accessRole = (r: Record): Request["role"] =>
  r.members.some((m) => m.active && m.role === "responsible") ? "collaborator" : "responsible"
const responsible = (r: Record, v: Viewer) =>
  v.operator || (r.status === "active" && activeMember(r, v)?.role === "responsible")
/** Who answers when PoliNetwork asks for more about a request: whoever sent it; for an invitation, its invitee too. */
export const canReply = (r: Record, q: Request, v: Viewer) =>
  q.kind === "membership"
    ? (q.membershipSource === "invite" && !!q.accepted && q.targetSub === v.sub) ||
      (q.by === v.sub && responsible(r, v))
    : q.by === v.sub
/** Whether the directory lists an association: registered, active and not deleted, published or not. */
const listed = (r: Record) => r.registered && r.status === "active" && !r.deletedAt
/**
 * A contact is linked to someone who represents the association then; one whose link went stale since may stay as it
 * is, in any copy the association has.
 */
function checkContactLinks(r: Record, contacts: Contact[]) {
  const stored = [r.profile, r.published, workingProfile(r)].flatMap((p) => p?.contacts ?? [])
  const links = new Set([...stored, ...r.contacts].map((c) => `${c.id} ${c.linkedSub}`))
  if (contacts.some((c) => c.linkedSub && !links.has(`${c.id} ${c.linkedSub}`) && !memberOf(r, c.linkedSub)))
    fail("BAD_REQUEST", "Contact linked to someone who doesn't represent the association")
}
/** The name the directory shows: the published one, else the registered one. */
const directoryName = (r: Record) => r.published?.name ?? r.profile.name
const isActiveResponsible = (r: Record, sub: string) =>
  r.registered && r.status === "active" && !r.deletedAt && memberOf(r, sub)?.role === "responsible"

/** An access request the association's responsibles are asked to confirm: they see it, and how it ends. */
const askedToConfirm = (r: Record, q: Request, sub: string) =>
  isActiveResponsible(r, sub) && q.kind === "access" && q.verification?.method === "responsible" && q.targetSub !== sub

export const canConfirmAccess = (r: Record, q: Request, sub: string) =>
  askedToConfirm(r, q, sub) && q.status === "submitted" && !q.responsibleResponse

/** Whether some responsible can still answer: when none can (they left, or it was suspended), PoliNetwork decides. */
const awaitingResponsible = (r: Record, q: Request) => r.members.some((m) => canConfirmAccess(r, q, m.sub))

function activateRepresentation(r: Record, q: Request, sub: string, name: string) {
  const member = r.members.find((m) => m.sub === sub)
  if (member?.active) fail("CONFLICT", "The applicant already has access")
  if (r.members.filter((m) => m.active).length >= MAX_REPRESENTATIVES)
    fail("CONFLICT", `An association can have at most ${MAX_REPRESENTATIVES} representatives.`)
  if (member) Object.assign(member, { name, role: q.role, active: true })
  else r.members.push({ sub, name, role: q.role, active: true })
}

const openStatus = (status: Request["status"]) => ["draft", "changes", "submitted"].includes(status)
/**
 * Whoever is registering an association, until the Direttivo decides. They may also prepare and send its public profile,
 * a separate request that can be approved once the association is registered.
 */
const applicant = (r: Record, v: Viewer) =>
  !r.registered && r.requests.some((q) => q.kind === "registration" && q.by === v.sub && openStatus(q.status))
/** A profile an applicant prepared with a registration closes when the registration does, unless it is approved. */
function closeApplicantProfile(r: Record, v: Viewer, response: string) {
  if (r.registered || r.requests.some((q) => q.kind === "registration" && openStatus(q.status))) return
  const applicants = new Set(r.requests.flatMap((q) => (q.kind === "registration" && q.targetSub ? [q.by] : [])))
  for (const q of r.requests) {
    if (q.kind !== "content" || !openStatus(q.status) || !applicants.has(q.by)) continue
    q.status = "withdrawn"
    q.response = response
    q.updatedAt = new Date().toISOString()
    event(r, v, "Public profile closed with the registration", "", q.id)
  }
}
const operator = (v: Viewer) => {
  if (!v.operator) fail("FORBIDDEN", "PoliNetwork approval is required")
}
const event = (r: Record, v: Viewer, action: string, detail = "", requestId?: string) =>
  r.events.push({ id: randomUUID(), at: new Date().toISOString(), actor: v.name, action, detail, requestId })
function request(v: Viewer, kind: Request["kind"], explanation: string, profile: Profile | null = null): Request {
  const now = new Date().toISOString()
  return {
    id: randomUUID(),
    redirectId: null,
    kind,
    status: "draft",
    by: v.sub,
    byName: v.name,
    // The person the request would give access to: for a membership proposal, the invitee once they accept.
    ...(v.identity && (kind === "registration" || kind === "access") && { requesterIdentity: v.identity }),
    explanation,
    response: "",
    profile,
    targetSub: null,
    targetName: null,
    targetEmail: "",
    role: "responsible",
    email: v.email ?? "",
    remove: false,
    accepted: false,
    createdAt: now,
    updatedAt: now,
    decidedBy: null,
  }
}
/** What a public profile needs before it is sent. */
export const canBePublished = (p: Profile) => !!p.descriptionIt.trim() && !!p.descriptionEn.trim()
function validatePublication(p: Profile) {
  if (!canBePublished(p)) fail("BAD_REQUEST", "Complete both descriptions before submitting the public profile")
}
function summary(r: Record, v: Viewer) {
  return {
    id: r.id,
    name: r.profile.name,
    status: r.status,
    registered: r.registered,
    published: !!r.published,
    // The approved logo, as on the website: lists show it next to the name.
    logo: r.published?.logo ?? null,
    role: activeMember(r, v)?.role ?? null,
    pending: r.requests.filter((q) => q.status === "submitted" && (v.operator || q.by === v.sub)).length,
    unrepresented: !r.members.some((m) => m.active && m.role === "responsible"),
    deletedAt: r.deletedAt ?? null,
    mergedInto: r.mergedInto ?? null,
    handoverOngoing: v.operator && !!r.handover,
  }
}
/**
 * Ends the viewer's own representation, with their pending requests. An association always has a responsible: the last
 * one names another before leaving. Only the Direttivo can leave it without one, by revoking.
 */
function leave(r: Record, v: Viewer, reason: string) {
  const member = activeMember(r, v)
  if (!member) fail("NOT_FOUND", "Active representative not found")
  if (
    member.role === "responsible" &&
    !r.members.some((m) => m.active && m.role === "responsible" && m.sub !== member.sub)
  )
    fail("CONFLICT", "Name another responsible before leaving")
  end(member)
  endRepresentation(r, member.sub)
  event(r, v, "Representative left", reason)
}
/**
 * Moves a merged association's representatives to the destination: the stronger role for someone already in both.
 * Someone who left the destination or was revoked there stays out, as an account merge never undoes it: they can ask
 * again. Their pending requests to join it close.
 */
function moveRepresentatives(source: Record, destination: Record) {
  const moved = new Set<string>()
  let excluded = 0
  for (const member of source.members.filter((m) => m.active)) {
    const there = destination.members.find((m) => m.sub === member.sub)
    if (there?.active) {
      if (member.role === "responsible") there.role = "responsible"
    } else if (there) {
      excluded++
      continue
    } else destination.members.push({ ...member })
    moved.add(member.sub)
  }
  closePendingRepresentation(
    destination,
    "Referente aggiunto con l’unione delle associazioni",
    (q) => !!q.targetSub && moved.has(q.targetSub) && (q.kind === "access" || q.membershipSource === "invite")
  )
  // Those awaiting approval count too, as for any other addition.
  if (representatives(destination) > MAX_REPRESENTATIVES)
    fail("CONFLICT", `An association can have at most ${MAX_REPRESENTATIVES} representatives. Remove some first.`)
  return { moved, excluded }
}
function checkMerge(source: Record, destination: Record) {
  if (source.deletedAt || !source.registered) fail("CONFLICT", "Only a registered association can be merged")
  if (destination.deletedAt || !destination.registered || destination.status === "archived")
    fail("CONFLICT", "Merge into a registered association that is not archived")
}
/**
 * Deletes a record without erasing it: what archiving does, and its open requests close too. It leaves every list but
 * the approvers' and the website (its published profile goes), and its calendar events are hidden with it.
 */
function retire(r: Record, response: string, reason: string, mergedInto?: string) {
  const now = new Date().toISOString()
  for (const member of r.members) end(member, now)
  const closed: NonNullable<Record["deletionClosed"]> = []
  for (const q of r.requests) {
    if (!["draft", "submitted", "changes"].includes(q.status)) continue
    closed.push({ id: q.id, status: q.status, response: q.response })
    q.status = "withdrawn"
    q.response = response
    q.updatedAt = now
  }
  if (!r.registered) r.deletionClosed = closed
  r.invitations = []
  r.published = null
  delete r.importedPublicationText
  if (r.registered) r.status = "archived"
  r.deletedAt = now
  r.deletedReason = reason
  if (mergedInto) r.mergedInto = mergedInto
}
/**
 * Restores a deleted record. A registered association comes back archived, as deleting left it; an application still
 * waiting for registration comes back as it was, its requests reopened, since archiving does not apply to it.
 */
function unretire(r: Record) {
  for (const { id, status, response } of r.deletionClosed ?? []) {
    const q = r.requests.find((q) => q.id === id && q.status === "withdrawn")
    if (!q) continue
    q.status = status
    q.response = response
    q.updatedAt = new Date().toISOString()
  }
  delete r.deletionClosed
  delete r.deletedAt
  delete r.deletedReason
}
const roleName = (role: Member["role"]) => (role === "responsible" ? "responsabile" : "collaboratore")
/** `work`: the association's events and promotions, for the checklist of a handover the viewer started. */
export function present(r: Record, v: Viewer, work: OpenWork = NO_OPEN_WORK) {
  const handover = ownHandover(r, v)
  if (!accessible(r, v)) fail("NOT_FOUND", "Association not found")
  const member = !!activeMember(r, v)
  const insider = v.operator || member
  // A claimant sees their own application, never another claimant's evidence or the private working profile. The
  // profile they prepared with a registration stays theirs to read once it closes with it, so they know why.
  const requests = r.requests.filter(
    (q) =>
      v.operator ||
      (q.kind === "content"
        ? member || applicant(r, v) || (!r.registered && q.by === v.sub)
        : q.by === v.sub || q.targetSub === v.sub || askedToConfirm(r, q, v.sub))
  )
  // Requests the viewer sees only because they are asked to confirm them.
  const onlyToConfirm = new Set(
    requests.filter((q) => !v.operator && q.by !== v.sub && askedToConfirm(r, q, v.sub)).map((q) => q.id)
  )
  // Outside the association, the published contacts without the representative each is linked to.
  const published =
    r.published && !insider ? { ...r.published, contacts: withoutLinks(r.published.contacts) } : r.published
  return {
    ...summary(r, v),
    revision: r.revision,
    profile:
      v.operator || member || (!r.registered && r.creator === v.sub)
        ? r.profile
        : (published ?? {
            ...r.profile,
            descriptionIt: "",
            descriptionEn: "",
            email: "",
            links: [],
            logo: null,
            courses: [],
            crossProgramme: false,
            campuses: [],
            contacts: [],
          }),
    publishedProfile: published,
    members: insider ? r.members : [],
    contacts: insider ? allContacts(r).map((c) => ({ ...c, stale: isStaleContact(r, c) })) : [],
    collaboration: insider ? r.collaboration : { ...r.collaboration, contactId: null },
    handover: insider ? r.handover : null,
    handoverChecklist: handover ? handoverChecklist(r, handover, requests, work) : null,
    requests: requests.map((stored) => {
      const q = awaitingResponsible(r, stored) ? { ...stored, awaitingResponsible: true } : stored
      const canConfirm = canConfirmAccess(r, q, v.sub)
      // A responsible asked to confirm reads who is asking, never what they wrote to PoliNetwork nor PoliNetwork's
      // answers about it: only a responsible's own decision, and no address beyond the account's.
      if (onlyToConfirm.has(q.id))
        return {
          ...q,
          explanation: "",
          reply: undefined,
          response: q.responsibleResponse ? q.response : "",
          targetEmail: "",
          ...(canConfirm && { canConfirmAccess: true }),
        }
      return {
        ...q,
        ...(q.reply && { explanation: `${q.explanation}\n\n${q.reply}` }),
        ...(canConfirm && { canConfirmAccess: true }),
      }
    }),
    events: r.events
      .filter(
        (e) =>
          v.operator ||
          (e.requestId ? requests.some((q) => q.id === e.requestId) : member && e.action !== "Internal note updated")
      )
      .map((e) => (e.requestId && onlyToConfirm.has(e.requestId) ? { ...e, detail: "" } : e)),
    notes: v.operator ? r.notes : null,
    canEdit: writable(r, v) || applicant(r, v),
    canSubmit: responsible(r, v) || applicant(r, v),
    canManage: responsible(r, v),
    operator: v.operator,
  }
}
export function createAssociationService(
  store: Store,
  dashboardUrl: string,
  /** Whether a URL is an image uploaded through the portal (see `uploadedImages`). */
  isUpload: (url: string) => boolean = () => false,
  /** The account that uses an address, if exactly one does (PoliNetwork Auth's directory). */
  findAccount: (email: string) => Promise<Account | null> = async () => null,
  /**
   * After a merge, for the moved events still waiting for answers: invites the destination's responsibles where it now
   * must answer, and publishes a Direttivo's event the merge completed. Run after the merge is saved; a failure is
   * logged there, never undoing the merge.
   */
  afterMerge: (v: Viewer, destinationId: string, events: MovedEvent[]) => Promise<void> = async () => {},
  /**
   * An account's address and, if it has one, its name; with `wait: false`, only what is already known, without waiting
   * for Auth.
   */
  contact: (sub: string, options?: { wait?: boolean }) => Promise<{ email?: string; name?: string }> = async () => ({}),
  /** Politecnico's courses, which profiles name by code (`polimi_courses`). */
  catalogue: CourseCatalogue = async () => [],
  /** An association's own events and its promotion requests, as the viewer reads them (see `handoverChecklist`). */
  openWork: (v: Viewer, associationId: string) => Promise<OpenWork> = async () => NO_OPEN_WORK
) {
  /** The catalogue, read only for a profile that names courses or campuses. */
  const catalogueFor = async (p: Profile | null) => (p && namesCourses(p) ? catalogue() : [])
  /**
   * A logo is uploaded through the portal. One already in the record, such as a logo imported from the old website,
   * stays allowed until it is replaced: in its current or published profile, or in a request still being worked on, not
   * in one closed long ago.
   */
  function checkLogo(profile: Profile, r?: Record) {
    if (!profile.logo || isUpload(profile.logo)) return
    const open = r?.requests.filter((q) => ["draft", "changes", "submitted"].includes(q.status)) ?? []
    const kept = r && [r.profile, r.published, ...open.map((q) => q.profile)].some((p) => p?.logo === profile.logo)
    if (!kept) fail("BAD_REQUEST", "Upload the logo through the portal")
  }
  async function confirmationRecipients(r: Record) {
    const responsibleMembers = r.members.filter((m) => isActiveResponsible(r, m.sub))
    return Promise.all(responsibleMembers.map(async ({ sub }) => ({ sub, email: (await contact(sub)).email })))
  }

  /**
   * The record with its representatives' and applicants' names as Auth has them now, so that a name set after a request
   * replaces the one it was sent with ("Account senza nome", say). From what is already known, never waiting for Auth;
   * the stored name stays for an account Auth does not name.
   */
  async function withCurrentNames(records: Record[]) {
    const subs = new Set(
      records.flatMap((r) => [
        ...r.members.map((m) => m.sub),
        ...r.requests.flatMap((q) => (q.targetSub ? [q.by, q.targetSub] : [q.by])),
      ])
    )
    const names = new Map(
      (
        await Promise.all([...subs].map(async (sub) => [sub, (await contact(sub, { wait: false })).name] as const))
      ).flatMap(([sub, name]) => (name ? [[sub, name] as const] : []))
    )
    if (!names.size) return records
    return records.map((r) => ({
      ...r,
      members: r.members.map((m) => ({ ...m, name: names.get(m.sub) ?? m.name })),
      requests: r.requests.map((q) => ({
        ...q,
        byName: names.get(q.by) ?? q.byName,
        targetName: (q.targetSub && names.get(q.targetSub)) ?? q.targetName,
      })),
    }))
  }

  return {
    async list(v: Viewer) {
      const records = await withCurrentNames((await store.list()).filter((r) => accessible(r, v)))
      return {
        operator: v.operator,
        associations: records.map((r) => summary(r, v)),
        requests: records.flatMap((r) =>
          present(r, v).requests.map((q) => ({ ...q, associationId: r.id, associationName: r.profile.name }))
        ),
      }
    },
    /** One association of the directory, without asking Auth whether a responsible can confirm access. */
    async lookup(id: string) {
      // The same records as the directory, with a migrated record's public name.
      const r = (await store.active()).find((r) => r.id === id && listed(r))
      return r ? { id: r.id, name: directoryName(r), revision: r.revision } : null
    },
    /** How many associations {@link directory} lists. */
    async count() {
      return { count: await store.countActive() }
    },
    /**
     * Every registered, active association, published on the website or not, so an applicant can ask to represent one
     * and a representative can name it as a co-organizer. Before the profile is published it shows the registered name
     * and no logo. Its contacts are those this viewer may see: the published profile's for any account, `associations`
     * ones for whoever represents an active association, every one for its own representatives and approvers.
     */
    async directory(v: Viewer) {
      const records = (await store.active()).filter(listed)
      const represents = records.some((r) => memberOf(r, v.sub))
      return records.map((r) => {
        const own = v.operator || !!memberOf(r, v.sub)
        const contacts = uniqueContacts([
          ...(r.published?.contacts ?? []),
          ...r.contacts.filter((c) => own || (represents && c.visibility === "associations")),
        ])
        const { open, contactId } = r.collaboration
        return {
          id: r.id,
          name: directoryName(r),
          logo: r.published?.logo ?? null,
          revision: r.revision,
          courses: r.published?.courses ?? [],
          crossProgramme: r.published?.crossProgramme ?? false,
          campuses: r.published?.campuses ?? [],
          // Every responsible has an address in Auth: the request checks it, when it is sent.
          ...(r.members.some((m) => isActiveResponsible(r, m.sub)) && { canAskResponsible: true }),
          contacts: contacts.map(({ linkedSub: _, ...c }) => c),
          collaboration: { open, contactId: open && contacts.some((c) => c.id === contactId) ? contactId : null },
        }
      })
    },
    /** What merging `id` into `destinationId` would move and drop, changing nothing. */
    async mergePreview(v: Viewer, { id, destinationId }: { id: string; destinationId: string }) {
      operator(v)
      if (id === destinationId) fail("BAD_REQUEST", "Choose a different association")
      const [source, destination] = await Promise.all([store.get(id), store.get(destinationId)])
      if (!source || !destination) return fail("NOT_FOUND", "Association not found")
      checkMerge(source, destination)
      const droppedContacts = countStoredContacts(source)
      const { moved, excluded } = moveRepresentatives(source, destination)
      return { representatives: moved.size, excludedRepresentatives: excluded, droppedContacts }
    },
    /**
     * The courses a profile may name: those still offered, and those no longer offered that a profile the viewer can see
     * lists, so that it still reads with their names. Campuses are those of the courses still offered.
     */
    async courses(v: Viewer) {
      const all = await catalogue()
      const listed = new Set<number>()
      const visible = (r: Record) => {
        if (!accessible(r, v)) return r.registered && r.status === "active" && !r.deletedAt ? [r.published] : []
        const p = present(r, v)
        return [p.profile, p.publishedProfile, ...p.requests.map((q) => q.profile)]
      }
      for (const r of await store.list())
        for (const profile of visible(r)) for (const code of profile?.courses ?? []) listed.add(code)
      return {
        courses: sortCatalogue(all.filter((c) => c.active || listed.has(c.code))),
        campuses: campusesOf(all),
      }
    },
    async get(v: Viewer, id: string) {
      const r = await store.get(id)
      if (!r) return fail("NOT_FOUND", "Association not found")
      const [named] = await withCurrentNames([r])
      return present(named, v, ownHandover(r, v) ? await openWork(v, r.id) : undefined)
    },
    async create(v: Viewer, input: z.infer<typeof createSchema>, onReplay?: () => void) {
      checkLogo(input.profile)
      const q = request(v, "registration", input.explanation, input.profile)
      q.status = input.submit ? "submitted" : "draft"
      q.targetSub = v.operator ? null : v.sub
      q.targetName = v.operator ? null : v.name
      q.accepted = !v.operator
      const r: Record = {
        id: randomUUID(),
        legacyId: null,
        revision: 0,
        creator: v.sub,
        registered: false,
        status: "pending",
        profile: input.profile,
        published: null,
        members: [],
        requests: [q],
        events: [],
        invitations: [],
        contacts: [],
        collaboration: { open: false, contactId: null, updatedAt: null },
        handover: null,
        notes: "",
        commands: [],
      }
      if (v.operator && input.submit) {
        r.registered = true
        r.status = "active"
        r.requests = []
      }
      event(
        r,
        v,
        v.operator && input.submit
          ? "Association registered by PoliNetwork"
          : input.submit
            ? "Registration submitted"
            : "Registration draft saved"
      )
      // Nobody represents it yet.
      if (input.profile.contacts.some((contact) => contact.linkedSub))
        fail("BAD_REQUEST", "Contact linked to someone who doesn't represent the association")
      const { commandId, ...registration } = input
      r.creationFingerprint = registrationFingerprint(registration)
      // Read only once no saved registration answers the command: its retry never waits for the catalogue, which may have
      // changed since it was checked.
      const result = await store.create(r, commandId, v.sub, async () => {
        const courses = await settled(catalogueFor(input.profile))
        return () => checkProfileCourses(input.profile, courses(), null)
      })
      if (result.replayed) onReplay?.()
      return { id: result.id }
    },
    /**
     * `unlistedContact`: an access request names a contact PoliNetwork no longer lists, as the router checked. A retry
     * of a request already saved still answers as the first call did.
     */
    async command(v: Viewer, c: Command, options: { unlistedContact?: boolean } = {}): Promise<CommandResult> {
      const { commandId, revision: _, ...payload } = c
      const key = `${v.sub}:${commandId}`
      const digest = fingerprint(payload)
      if (c.action === "merge") {
        operator(v)
        const [from, to] = [c.id.toLowerCase(), c.destinationId.toLowerCase()]
        if (from === to) fail("BAD_REQUEST", "Choose a different association")
        let movedEvents: MovedEvent[] = []
        const merged: CommandResult = await store.transfer(
          from,
          to,
          (source, destination) => {
            const prior = replay(source, key, digest)
            if (prior) return prior
            if (source.revision !== c.revision) fail("CONFLICT", "The association changed. Reload before continuing.")
            checkMerge(source, destination)
            // The destination keeps its own contacts, as its profile: the source's are erased.
            const droppedContacts = countStoredContacts(source)
            const { moved, excluded } = moveRepresentatives(source, destination)
            retire(source, `Associazione unita a ${destination.profile.name}`, c.reason, destination.id)
            eraseContacts(source)
            remember(source, { key, fingerprint: digest, id: destination.id })
            source.revision++
            destination.revision++
            event(source, v, "Association merged into another", `${destination.profile.name}. ${c.reason}`)
            settleHandover(source, v.name)
            event(
              destination,
              v,
              "Association merged into this one",
              `${source.profile.name}. ${c.reason}${excluded ? ` (${excluded} referenti non riammessi: avevano lasciato l’associazione o erano stati revocati)` : ""}${droppedContacts ? ` (contatti eliminati: ${droppedContacts})` : ""}`
            )
            return {
              id: destination.id,
              replayed: false,
              before: { deleted: false, mergedInto: null },
              after: {
                deleted: true,
                mergedInto: destination.id,
                representatives: moved.size,
                ...(excluded && { excludedRepresentatives: excluded }),
                ...(droppedContacts && { droppedContacts }),
              },
            }
          },
          v.sub,
          (events) => {
            movedEvents = events
          }
        )
        if (merged.replayed) return merged
        const waiting = movedEvents.filter((e) => e.waiting)
        if (waiting.length) await afterMerge(v, merged.id, waiting)
        return { ...merged, movedEvents }
      }
      let added: Account | null = null
      if (c.action === "add") {
        operator(v)
        // A retry answers as the first call did, without asking the directory again.
        const current = await store.get(c.id)
        const prior = current && replay(current, key, digest)
        if (prior) return prior
        added = await findAccount(c.email)
        if (!added) fail("NOT_FOUND", "No account uses this address: send an invitation instead")
      }
      let states: Pick<CommandResult, "before" | "after"> = {}
      let unchanged = false
      if (c.action === "redirect") {
        operator(v)
        // Canonical IDs: the store returns them lowercase, and the same association must not pass as two.
        const [from, to] = [c.id.toLowerCase(), c.destinationId.toLowerCase()]
        if (from === to) fail("BAD_REQUEST", "Choose a different association")
        return store.transfer(
          from,
          to,
          (source, destination) => {
            const prior = replay(source, key, digest)
            if (prior) return prior
            if (source.revision !== c.revision) fail("CONFLICT", "Reload the request before continuing")
            const q = source.requests.find(
              (q) => q.id === c.requestId && q.kind === "registration" && q.status === "submitted"
            )
            if (!q || source.registered || !destination.registered || destination.status !== "active")
              fail("CONFLICT", "Only an unapproved registration can be redirected to an active association")
            const forwarded = {
              ...q,
              id: randomUUID(),
              kind: "access" as const,
              profile: null,
              response: "",
              decidedBy: null,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              staffProposal: true,
              role: accessRole(destination),
            }
            // Staff may register without an applicant: there is then no one to give access to.
            if (!q.targetSub || !q.accepted) fail("CONFLICT", "This registration has no applicant to redirect")
            if (destination.members.some((m) => m.sub === q.targetSub && m.active))
              fail("CONFLICT", "The applicant already has access")
            if (hasOpenRepresentationRequest(destination, q.targetSub))
              fail("CONFLICT", "The applicant already has an open access request")
            if (representatives(destination) >= MAX_REPRESENTATIVES)
              fail("CONFLICT", `An association can have at most ${MAX_REPRESENTATIVES} representatives.`)
            destination.requests.push(forwarded)
            q.status = "withdrawn"
            q.response = c.reason
            q.decidedBy = v.name
            q.redirectId = destination.id
            source.status = "archived"
            closeApplicantProfile(source, v, "Registrazione trasferita")
            remember(source, { key, fingerprint: digest, id: destination.id })
            source.revision++
            destination.revision++
            event(source, v, "Registration redirected", c.reason, q.id)
            event(destination, v, "Access request received from an existing application", "", forwarded.id)
            return { id: destination.id, replayed: false }
          },
          v.sub
        )
      }
      const requesting = ["access", "invite", "membership"].includes(c.action) && !v.operator
      // Read before the change, as the mail needs their addresses: the responsibles asked to confirm an access request.
      const notifying = c.action === "access" && c.verification?.method === "responsible"
      const record = notifying ? await store.get(c.id) : null
      const recipients = record ? await confirmationRecipients(record) : []
      // Read before the change, used after its receipt: a retry its receipt answers never reads it, and a saved
      // command's retry answers even if the read fails. An approval reads it only for a proposed profile naming courses
      // or campuses; if the record changes in between, the revision check refuses the command before it is used.
      const approving = c.action === "review" && c.decision === "approve"
      const current = c.action === "save" || c.action === "publish" || approving ? await store.get(c.id) : null
      const answered = !!current?.commands.some((entry) => (typeof entry === "string" ? entry : entry.key) === key)
      const proposed = approving && current?.requests.find((q) => q.id === c.requestId)
      const courses = answered
        ? // The receipt answers the retry before the catalogue is needed, unless it was dropped in between.
          () => fail("CONFLICT", "The association changed. Reload before continuing.")
        : await settled(
            current && (c.action === "save" || c.action === "publish")
              ? catalogueFor(completeProfile(c.profile, current, c.action === "save" ? c.requestId : null))
              : catalogueFor(proposed && proposed.kind === "content" ? proposed.profile : null)
          )
      return store.change(
        c.id,
        (r, { mail, recentRequests, recentInvitation }) => {
          // Recheck authorization before idempotency: a former representative cannot reuse commands to read the record.
          // Only approvers know that a deleted association exists, even through an old receipt or revision.
          if ((c.action !== "access" || r.deletedAt) && !accessible(r, v)) fail("NOT_FOUND", "Association not found")
          const prior = replay(r, key, digest)
          if (prior) return prior
          if (options.unlistedContact) fail("BAD_REQUEST", "Choose one of PoliNetwork's contacts")
          if (r.revision !== c.revision) fail("CONFLICT", "The association changed. Reload before continuing.")
          if (r.deletedAt && c.action !== "restore" && c.action !== "note")
            fail("CONFLICT", "Restore the association first")
          if (requesting && recentRequests >= MAX_DAILY_REQUESTS)
            fail("TOO_MANY_REQUESTS", "Too many requests today. Contact PoliNetwork.")
          // `membership` changes the role of someone already active, so only access requests and invitations add one.
          const adding = c.action === "access" || c.action === "invite"
          if (adding && representatives(r) >= MAX_REPRESENTATIVES)
            fail(
              "CONFLICT",
              `An association can have at most ${MAX_REPRESENTATIVES} representatives. Remove one first.`
            )
          if (c.action === "save") {
            let q = c.requestId ? r.requests.find((q) => q.id === c.requestId) : undefined
            if (q && q.kind !== "registration" && q.kind !== "content")
              fail("BAD_REQUEST", "This request has no editable profile")
            if (q?.kind === "registration") {
              if (q.by !== v.sub || r.registered) fail("FORBIDDEN", "Only the applicant can edit this request")
            } else if (!writable(r, v) && !applicant(r, v)) fail("FORBIDDEN", "You cannot edit this association")
            if (q && !["draft", "changes"].includes(q.status))
              fail("CONFLICT", "Withdraw the submitted request before editing")
            const profile = completeProfile(c.profile, r, c.requestId)
            // Before a new request is added, so that only logos already in the record count as kept.
            checkLogo(profile, r)
            checkProfileCourses(profile, courses(), r.published)
            checkContactLinks(r, profile.contacts)
            if (!q) {
              if (c.requestId) fail("NOT_FOUND", "Request not found")
              if (r.requests.some((q) => q.kind === "content" && ["draft", "changes", "submitted"].includes(q.status)))
                fail("CONFLICT", "There is already a working profile")
              q = request(v, "content", c.explanation, profile)
              r.requests.push(q)
            }
            q.profile = profile
            q.explanation = c.explanation
            q.updatedAt = new Date().toISOString()
            if (!r.registered && q.kind === "registration") r.profile = profile
            event(r, v, "Draft saved", "", q.id)
          } else if (c.action === "reply") {
            const q = r.requests.find((q) => q.id === c.requestId)
            if (!q || !canReply(r, q, v) || q.status !== "changes" || q.profile !== null)
              fail("FORBIDDEN", "Only an authorized participant can answer a request for information")
            if (isRepresentationRequest(q) && !v.operator && r.status !== "active")
              fail("FORBIDDEN", "The association is not active")
            q.reply = c.explanation
            q.status = "submitted"
            q.updatedAt = new Date().toISOString()
            event(r, v, "Requested information supplied", "", q.id)
          } else if (c.action === "submit" || c.action === "withdraw") {
            const q = r.requests.find((q) => q.id === c.requestId)
            if (!q) fail("NOT_FOUND", "Request not found")
            if (q.kind === "content" ? !responsible(r, v) && !applicant(r, v) : q.by !== v.sub && !v.operator)
              fail("FORBIDDEN", "You cannot submit this request")
            if (q.kind === "membership" && !responsible(r, v))
              fail("FORBIDDEN", "Only an active responsible can manage this proposal")
            if (c.action === "submit") {
              if (q.kind === "access" && !v.operator && r.status !== "active")
                fail("FORBIDDEN", "The association is not active")
              if (!["draft", "changes"].includes(q.status)) fail("CONFLICT", "This request cannot be submitted")
              if (!q.explanation.trim()) fail("BAD_REQUEST", "Explain the request before submitting")
              if (q.kind === "content" && q.profile) validatePublication(q.profile)
              // The profile of an association not registered yet follows its registration to PoliNetwork, never ahead.
              if (
                q.kind === "content" &&
                !r.registered &&
                !r.requests.some((p) => p.kind === "registration" && ["submitted", "changes"].includes(p.status))
              )
                fail("CONFLICT", "Send the registration first")
              q.status = "submitted"
            } else {
              if (!["draft", "changes", "submitted"].includes(q.status))
                fail("CONFLICT", "This request is already closed")
              q.status = "withdrawn"
              r.invitations = r.invitations.filter((i) => i.requestId !== q.id)
            }
            q.updatedAt = new Date().toISOString()
            event(r, v, c.action === "submit" ? "Request submitted" : "Request withdrawn", "", q.id)
          } else if (c.action === "access") {
            if (!r.registered || r.status !== "active" || memberOf(r, v.sub))
              fail("FORBIDDEN", "This association is not available for an access request")
            if (hasOpenRepresentationRequest(r, v.sub)) fail("CONFLICT", "You already have an open access request")
            const q = request(v, "access", c.explanation)
            q.status = "submitted"
            q.staffProposal = v.operator
            q.role = accessRole(r)
            q.targetSub = v.sub
            q.targetName = v.name
            q.accepted = true
            q.verification = c.verification
            if (c.verification?.method === "responsible") {
              const notified = recipients.filter(({ sub, email }) => !!email && canConfirmAccess(r, q, sub))
              if (!notified.length) fail("CONFLICT", "No responsible is available for confirmation")
              // Asked again within a day, after withdrawing: the outbox writes to a responsible only if no mail about
              // this applicant reached them in the last day (see `confirmationDeliveredRecently`), so a request withdrawn before
              // its mail went out still gets one.
              for (const { sub, email } of notified) {
                if (!email) continue
                mail.push({
                  id: randomUUID(),
                  to: email,
                  subject: `Conferma una richiesta per ${r.profile.name}`,
                  text: `Una persona ha chiesto di diventare referente di ${r.profile.name}. Apri il portale per vedere chi ha inviato la richiesta e rispondere.`,
                  action: {
                    label: "Apri la richiesta",
                    url: `${dashboardUrl}/dashboard/associations/${r.id}?tab=requests&request=${q.id}`,
                  },
                  accessConfirmation: { associationId: r.id, requestId: q.id, sub },
                })
              }
            }
            r.requests.push(q)
            event(r, v, "Access requested", "", q.id)
          } else if (c.action === "confirmAccess") {
            const q = r.requests.find((item) => item.id === c.requestId)
            if (!q || !canConfirmAccess(r, q, v.sub))
              fail("FORBIDDEN", "Only an active responsible can answer this access request")
            const confirmed = c.decision === "confirm"
            // Either answer closes the request: a confirmation gives access, a refusal rejects it.
            if (confirmed) activateRepresentation(r, q, q.by, q.targetName ?? q.byName)
            q.status = confirmed ? "approved" : "rejected"
            q.response = confirmed
              ? "Un responsabile dell’associazione ha confermato il tuo ruolo. Ora hai accesso."
              : "Un responsabile dell’associazione non ha confermato il tuo ruolo."
            q.decidedBy = v.name
            q.responsibleResponse = confirmed ? "confirmed" : "declined"
            q.updatedAt = new Date().toISOString()
            if (q.email)
              mail.push({
                id: randomUUID(),
                to: q.email,
                subject: `${confirmed ? "Richiesta di accesso confermata" : "Richiesta di accesso non confermata"} — ${r.profile.name}`,
                text: confirmed
                  ? q.response
                  : [q.response, "Se pensi che sia un errore, scrivi a PoliNetwork."].join("\n"),
                action: confirmed
                  ? { label: "Apri l’associazione", url: `${dashboardUrl}/dashboard/associations/${r.id}` }
                  : {
                      label: "Apri la richiesta",
                      url: `${dashboardUrl}/dashboard/associations/${r.id}?tab=requests&request=${q.id}`,
                    },
                ...(confirmed && { recipient: { associationId: r.id, sub: q.by } }),
              })
            states = {
              before: { requestId: q.id, status: "submitted" },
              after: { requestId: q.id, status: q.status, ...(confirmed && { sub: q.by, role: q.role }) },
            }
            event(r, v, confirmed ? "Access confirmed by responsible" : "Access confirmation declined", "", q.id)
          } else if (c.action === "invite" || c.action === "membership") {
            if (!responsible(r, v) || !r.registered || r.status !== "active")
              fail("FORBIDDEN", "Only a responsible or approver can propose representatives for an active association")
            const q = request(v, "membership", c.explanation)
            q.status = "submitted"
            q.role = c.role
            q.staffProposal = v.operator
            q.membershipSource = c.action === "invite" ? "invite" : "member"
            if (c.action === "invite") {
              if (recentInvitation) fail("TOO_MANY_REQUESTS", "An invitation was recently sent to this address")
              const now = new Date().toISOString()
              if (
                r.requests.some(
                  (q) => q.email.toLowerCase() === c.email.toLowerCase() && liveMembershipRequest(r, q, now)
                )
              )
                fail("CONFLICT", "An invitation is already pending for this address")
              q.email = c.email
              const token = randomBytes(32).toString("base64url")
              const expiresAt = new Date(Date.now() + 14 * 86400000)
              const role = c.role === "responsible" ? "responsabile" : "collaboratore"
              r.invitations.push({
                requestId: q.id,
                hash: hash(token),
                expiresAt: expiresAt.toISOString(),
              })
              mail.push({
                id: randomUUID(),
                to: c.email,
                subject: `Invito a rappresentare ${r.profile.name}`,
                text: [
                  `${v.name} ti invita a entrare nel portale come ${role} di ${r.profile.name}.`,
                  "Se sei socio, accedi con il tuo account PoliNetwork. Puoi usare anche un account Google.",
                  v.operator
                    ? "Dopo l’accettazione, PoliNetwork verificherà il collegamento."
                    : "Se accetti con l’account invitato, potrai ottenere subito l’accesso. Se usi un account diverso, PoliNetwork verificherà la richiesta.",
                  `L’invito si può usare una sola volta e scade il ${invitationDate.format(expiresAt)} (ora italiana).`,
                ].join("\n"),
                action: { label: "Accetta l’invito", url: `${dashboardUrl}/associations/invite?token=${token}` },
                invitation: { associationId: r.id, requestId: q.id, hash: hash(token) },
              })
            } else {
              const member = r.members.find((m) => m.sub === c.sub && m.active)
              if (!member) fail("NOT_FOUND", "Representative not found")
              const duplicate = c.remove
                ? r.requests.some(
                    (pending) => pending.targetSub === member.sub && pending.remove && awaitingDecision(pending)
                  )
                : hasOpenRepresentationRequest(r, member.sub)
              if (duplicate) fail("CONFLICT", "This representative already has a pending request")
              q.targetSub = member.sub
              q.targetName = member.name
              q.accepted = true
              q.remove = c.remove
            }
            r.requests.push(q)
            event(r, v, "Representative change requested", "", q.id)
          } else if (c.action === "review") {
            operator(v)
            const q = r.requests.find((q) => q.id === c.requestId)
            if (!q || q.status !== "submitted") fail("CONFLICT", "The request is not awaiting review")
            if (c.decision === "approve") {
              if (r.status === "archived" || r.status === "suspended")
                fail("CONFLICT", "Reactivate the association before approving changes")
              if (q.kind === "content") {
                if (!r.registered || !q.profile) fail("BAD_REQUEST", "Register the association first")
                // Against what is published now: a course kept then, and no longer offered, may have left it since.
                checkProfileCourses(q.profile, namesCourses(q.profile) ? courses() : [], r.published)
                validatePublication(q.profile)
                r.profile = q.profile
                r.published = q.profile
                delete r.importedPublicationText
                dropReplacedContacts(r)
              } else {
                if (q.kind !== "registration" && (!q.accepted || !q.targetSub))
                  fail("BAD_REQUEST", "The invited person must accept before approval")
                if (q.kind === "registration") {
                  if (r.registered) fail("CONFLICT", "Already registered")
                  r.registered = true
                  r.status = "active"
                  if (q.profile) r.profile = q.profile
                }
                const target = r.members.find((m) => m.sub === q.targetSub)
                if (q.kind === "membership" && !q.staffProposal) {
                  const proposer = memberOf(r, q.by)
                  if (proposer?.role !== "responsible") fail("CONFLICT", "The proposer is no longer a responsible")
                }
                if ((q.kind === "access" || q.membershipSource === "invite") && target?.active)
                  fail("CONFLICT", "Use an explicit role change for an existing representative")
                if (q.kind === "membership" && q.membershipSource === "member" && !target?.active)
                  fail("CONFLICT", "The target is no longer a representative")
                if (q.kind === "access" && c.role) q.role = c.role
                const endingResponsibility =
                  target?.active && target.role === "responsible" && (q.remove || q.role !== "responsible")
                if (
                  (q.remove || q.role !== "responsible") &&
                  target?.active &&
                  target.role === "responsible" &&
                  !r.members.some((m) => m.active && m.role === "responsible" && m.sub !== target.sub)
                )
                  fail(
                    "CONFLICT",
                    "Approve a replacement responsible first; use explicit revocation for urgent removal"
                  )
                if (
                  !q.remove &&
                  q.targetSub &&
                  !target?.active &&
                  r.members.filter((m) => m.active).length >= MAX_REPRESENTATIVES
                )
                  fail("CONFLICT", `An association can have at most ${MAX_REPRESENTATIVES} representatives.`)
                if (q.targetSub && target) {
                  target.role = q.role
                  if (q.remove) end(target)
                  else target.active = true
                } else if (q.targetSub)
                  r.members.push({ sub: q.targetSub, name: q.targetName ?? q.targetSub, role: q.role, active: true })
                if (q.targetSub && q.remove) endRepresentation(r, q.targetSub, q.id)
                else if (q.targetSub && endingResponsibility)
                  closePendingRepresentation(
                    r,
                    "Responsabile sostituito",
                    (pending) =>
                      pending.id !== q.id &&
                      pending.kind === "membership" &&
                      pending.by === q.targetSub &&
                      !pending.staffProposal
                  )
              }
            }
            q.status = c.decision === "approve" ? "approved" : c.decision === "changes" ? "changes" : "rejected"
            q.response = c.reason
            q.decidedBy = v.name
            q.updatedAt = new Date().toISOString()
            if (q.status !== "changes") r.invitations = r.invitations.filter((i) => i.requestId !== q.id)
            if (q.email)
              mail.push({
                id: randomUUID(),
                to: q.membershipSource === "invite" && q.accepted ? q.targetEmail || q.email : q.email,
                ...reviewMailText(q, r.profile.name, c.decision),
                reviewDecision: c.decision,
                action: {
                  label: "Apri la richiesta",
                  url: `${dashboardUrl}/dashboard/associations/${r.id}?tab=requests&request=${q.id}`,
                },
              })
            event(r, v, `Request ${q.status}`, c.reason, q.id)
          } else if (c.action === "status") {
            operator(v)
            if (!r.registered) fail("BAD_REQUEST", "Review registration first")
            r.status = c.status
            if (c.hide || c.status === "archived") {
              r.published = null
              delete r.importedPublicationText
            }
            if (c.status === "archived") {
              for (const member of r.members) end(member)
              closePendingRepresentation(r, "Associazione archiviata", () => true)
              r.invitations = []
            }
            event(r, v, `Association ${c.status}`, c.reason)
          } else if (c.action === "unpublish") {
            operator(v)
            r.published = null
            delete r.importedPublicationText
            event(r, v, "Profile unpublished", c.reason)
          } else if (c.action === "note") {
            operator(v)
            r.notes = c.note
            event(r, v, "Internal note updated")
          } else if (c.action === "leave") {
            leave(r, v, c.reason)
          } else if (c.action === "revoke") {
            operator(v)
            const member = memberOf(r, c.sub)
            if (!member) fail("NOT_FOUND", "Active representative not found")
            end(member)
            endRepresentation(r, member.sub)
            event(r, v, "Representative revoked", c.reason)
          } else if (c.action === "contacts") {
            // As `save`, and only while the association is active, whoever asks.
            if (!r.registered || r.status !== "active" || !writable(r, v))
              fail("FORBIDDEN", "You cannot edit this association")
            if (new Set(c.contacts.map((x) => x.id)).size !== c.contacts.length)
              fail("BAD_REQUEST", "List each contact once")
            const shown = inWorkingOrder(r, c.contacts.filter(isPublicContact))
            const hidden = c.contacts.filter((x) => !isPublicContact(x))
            if (shown.length > MAX_PUBLIC_CONTACTS)
              fail("BAD_REQUEST", `An association can have at most ${MAX_PUBLIC_CONTACTS} public contacts`)
            // With the copies kept until the proposal is approved: withdrawn, they are back in the list.
            const saved = [...hidden, ...awaitingPublication(r, shown)]
            if (saved.length > MAX_OTHER_CONTACTS)
              fail("BAD_REQUEST", `An association can have at most ${MAX_OTHER_CONTACTS} non-public contacts`)
            checkContactLinks(r, c.contacts)
            const before = allContacts(r)
            const working = workingProfile(r)
            let proposal: Request | undefined
            // Compared by value: PostgreSQL returns the keys of a saved contact in its own order.
            if (!isDeepStrictEqual(working.contacts, shown)) {
              proposal = workingProposal(r)
              if (proposal?.status === "submitted") fail("CONFLICT", "Withdraw the submitted request before editing")
              if (!proposal) {
                proposal = request(v, "content", "Aggiornamento dei contatti pubblici.")
                r.requests.push(proposal)
              }
              proposal.profile = { ...working, contacts: shown }
              proposal.updatedAt = new Date().toISOString()
            }
            unchanged = !proposal && isDeepStrictEqual(r.contacts, saved)
            if (!unchanged) {
              r.contacts = saved
              states = {
                before: { contacts: contactCounts(before) },
                after: { contacts: contactCounts(c.contacts) },
              }
              event(r, v, "contacts.saved", JSON.stringify(describeContactChanges(before, c.contacts)), proposal?.id)
            }
          } else if (c.action === "collaboration") {
            // Its representatives' choice, never an approver's on their behalf.
            if (!r.registered || r.status !== "active" || !activeMember(r, v))
              fail("FORBIDDEN", "You cannot edit this association")
            if (c.contactId && !knownContacts(r).some((x) => x.id === c.contactId))
              fail("BAD_REQUEST", "Choose one of the association's contacts")
            const { open, contactId } = r.collaboration
            unchanged = open === c.open && contactId === c.contactId
            if (!unchanged) {
              states = { before: { open, contactId }, after: { open: c.open, contactId: c.contactId } }
              r.collaboration = { open: c.open, contactId: c.contactId, updatedAt: new Date().toISOString() }
              const opened = c.open ? "Open to collaborations" : "Closed to collaborations"
              event(r, v, open === c.open ? "Collaboration contact changed" : opened)
            }
          } else if (c.action === "publish") {
            operator(v)
            if (!r.registered) fail("BAD_REQUEST", "Register the association first")
            // As when approving a proposed profile.
            if (r.status === "archived" || r.status === "suspended")
              fail("CONFLICT", "Reactivate the association before approving changes")
            const profile = completeProfile(c.profile, r)
            checkLogo(profile, r)
            checkProfileCourses(profile, courses(), r.published)
            checkContactLinks(r, profile.contacts)
            validatePublication(profile)
            r.profile = profile
            r.published = profile
            delete r.importedPublicationText
            dropReplacedContacts(r)
            event(r, v, "Profile published by PoliNetwork", c.note)
          } else if (c.action === "role") {
            operator(v)
            if (r.status === "archived") fail("CONFLICT", "Reactivate the association first")
            const member = memberOf(r, c.sub)
            if (!member) fail("NOT_FOUND", "Active representative not found")
            if (member.role === c.role) fail("CONFLICT", "The representative already has this role")
            if (
              member.role === "responsible" &&
              !r.members.some((m) => m.active && m.role === "responsible" && m.sub !== member.sub)
            )
              fail("CONFLICT", "Name another responsible first")
            const was = member.role
            member.role = c.role
            states = { before: { sub: member.sub, role: was }, after: { sub: member.sub, role: c.role } }
            // A pending change of their role is settled; a former responsible's proposals lose their proposer.
            closePendingRepresentation(
              r,
              "Ruolo cambiato da PoliNetwork",
              (q) => q.kind === "membership" && q.targetSub === member.sub && !q.remove
            )
            if (was === "responsible")
              closePendingRepresentation(
                r,
                "Responsabile sostituito",
                (q) => q.kind === "membership" && q.by === member.sub && !q.staffProposal
              )
            event(r, v, "Representative role changed", `${member.name}: ${roleName(c.role)}. ${c.reason}`)
          } else if (c.action === "add") {
            const account = added
            if (!account) fail("NOT_FOUND", "No account uses this address: send an invitation instead")
            if (!r.registered) fail("BAD_REQUEST", "Register the association first")
            if (r.status === "archived") fail("CONFLICT", "Reactivate the association first")
            if (memberOf(r, account.sub)) fail("CONFLICT", "This account already represents the association")
            const former = r.members.find((m) => m.sub === account.sub)
            if (former) {
              former.active = true
              former.role = c.role
              former.name = account.name
            } else r.members.push({ sub: account.sub, name: account.name, role: c.role, active: true })
            // Their request or invitation closes, an invitation to this address too if not yet accepted.
            const address = c.email.trim().toLowerCase()
            closePendingRepresentation(
              r,
              "Referente aggiunto da PoliNetwork",
              (q) =>
                (q.targetSub === account.sub && (q.kind === "access" || q.membershipSource === "invite")) ||
                (q.membershipSource === "invite" && !q.accepted && q.email.trim().toLowerCase() === address)
            )
            // Counted once added: the request or invitation of theirs it closes frees its place.
            if (representatives(r) > MAX_REPRESENTATIVES)
              fail(
                "CONFLICT",
                `An association can have at most ${MAX_REPRESENTATIVES} representatives. Remove one first.`
              )
            states = { before: { sub: account.sub, role: null }, after: { sub: account.sub, role: c.role } }
            if (account.email)
              mail.push({
                id: randomUUID(),
                to: account.email,
                subject: `Ora rappresenti ${r.profile.name}`,
                text: [
                  `PoliNetwork ti ha aggiunto come ${roleName(c.role)} di ${r.profile.name}.`,
                  "Puoi già gestire l’associazione dal portale con questo account.",
                ].join("\n"),
                action: {
                  label: "Apri l’associazione",
                  url: `${dashboardUrl}/dashboard/associations/${r.id}`,
                },
                recipient: { associationId: r.id, sub: account.sub },
              })
            // Not the address: the history is every representative's to read.
            event(r, v, "Representative added by PoliNetwork", `${account.name}: ${roleName(c.role)}. ${c.reason}`)
          } else if (c.action === "delete") {
            operator(v)
            retire(r, "Associazione eliminata", c.reason)
            event(r, v, "Association deleted", c.reason)
            states = { before: { deleted: false }, after: { deleted: true } }
          } else if (c.action === "restore") {
            operator(v)
            if (!r.deletedAt) fail("CONFLICT", "The association is not deleted")
            if (r.mergedInto) fail("CONFLICT", "A merged association cannot be restored")
            unretire(r)
            event(r, v, "Association restored", c.reason)
            states = { before: { deleted: true }, after: { deleted: false, status: r.status } }
          } else if (c.action === "handoverStart") {
            if (!r.registered || activeMember(r, v)?.role !== "responsible")
              fail("FORBIDDEN", "Only an active responsible can start a handover")
            if (r.status !== "active") fail("CONFLICT", "Reactivate the association before starting a handover")
            if (r.handover) fail("CONFLICT", "A handover is already in progress")
            r.handover = startHandover(v.sub)
            event(r, v, "handover.started")
          } else if (
            c.action === "handoverConfirm" ||
            c.action === "handoverComplete" ||
            c.action === "handoverCancel"
          ) {
            if (!r.handover) fail("CONFLICT", "No handover is in progress")
            const own = ownHandover(r, v)
            if (!own) {
              if (c.action !== "handoverCancel" || !v.operator)
                fail("FORBIDDEN", "Only the outgoing responsible can continue the handover")
              if (!c.reason) fail("BAD_REQUEST", "Give a reason for closing the handover")
              r.handover = null
              event(r, v, "handover.cancelled", JSON.stringify({ byOperator: true, reason: c.reason }))
            } else if (c.action === "handoverCancel") {
              // Their own handover, even for one who is also an approver.
              r.handover = null
              event(r, v, "handover.cancelled", JSON.stringify({ byOperator: false }))
            } else if (c.action === "handoverConfirm") {
              const refusal = confirmRefusal(r, own, c.step, c.contactIds)
              if (refusal) fail("CONFLICT", refusal)
              own[c.step === "contacts" ? "contactsConfirmedAt" : "openItemsReviewedAt"] = new Date().toISOString()
              event(r, v, "handover.confirmed", JSON.stringify({ step: c.step }))
            } else {
              const refusal = completeRefusal(r, own)
              if (refusal) fail("CONFLICT", refusal)
              r.handover = null
              event(r, v, "handover.completed", JSON.stringify({ leave: c.leave }))
              if (c.leave) leave(r, v, "Passaggio di consegne completato")
              for (const { sub } of r.members)
                if (sub !== v.sub && isActiveResponsible(r, sub))
                  mail.push({
                    id: randomUUID(),
                    // Read from the account when it is sent.
                    to: "",
                    subject: `${r.profile.name}: passaggio di consegne completato`,
                    text: `${v.name} ha completato il passaggio di consegne.`,
                    action: {
                      label: "Apri l’associazione",
                      url: `${dashboardUrl}/dashboard/associations/${r.id}`,
                    },
                    recipient: { associationId: r.id, sub },
                  })
            }
          }
          closeApplicantProfile(r, v, "Registrazione chiusa senza approvazione")
          settleHandover(r, v.name)
          // Any command may publish or discard the public contacts of the open proposal.
          dropRemovedCollaborationContact(r)
          remember(r, { key, fingerprint: digest, id: r.id })
          if (unchanged) return { id: r.id, replayed: false, unchanged }
          r.revision++
          return { id: r.id, replayed: false, ...states }
        },
        {
          actor: v.sub,
          requester: requesting ? v.sub : undefined,
          recipient: c.action === "invite" ? c.email : undefined,
        }
      )
    },
    async invitation(token: string) {
      const r = await store.byInvitation(hash(token))
      const i = r?.invitations.find((i) => i.hash === hash(token) && i.expiresAt > new Date().toISOString())
      const q = r?.requests.find((q) => q.id === i?.requestId)
      if (!r || !i || !q || !["submitted", "changes"].includes(q.status) || r.status !== "active")
        fail("NOT_FOUND", "Invitation expired or revoked")
      return { associationName: r.profile.name, role: q.role, expiresAt: i.expiresAt }
    },
    async accept(v: Viewer, token: string): Promise<Pick<CommandResult, "id" | "replayed" | "before" | "after">> {
      const digest = hash(token)
      const r = await store.byInvitation(digest)
      if (!r) fail("NOT_FOUND", "Invitation expired or revoked")
      const invitation = r.invitations.find((i) => i.hash === digest)
      const request = r.requests.find((q) => q.id === invitation?.requestId)
      const address = v.email?.toLowerCase()
      const account =
        address && request && !request.staffProposal && request.email.toLowerCase() === address
          ? await findAccount(address).catch((error: unknown) => {
              if (error instanceof TRPCError && ["CONFLICT", "SERVICE_UNAVAILABLE"].includes(error.code)) return null
              throw error
            })
          : null
      return store.change(
        r.id,
        (r) => {
          const i = r.invitations.find((i) => i.hash === digest)
          const q = r.requests.find((q) => q.id === i?.requestId)
          // Accepted already by this account (a retry whose answer was lost): the same answer, changing nothing.
          const accepted = r.acceptedInvitations?.find(
            (a) => a.hash === digest && a.expiresAt > new Date().toISOString()
          )
          if (!i && accepted?.sub === v.sub) return { id: r.id, replayed: true }
          if (
            !i ||
            !q ||
            i.expiresAt <= new Date().toISOString() ||
            !["submitted", "changes"].includes(q.status) ||
            r.status !== "active"
          )
            fail("NOT_FOUND", "Invitation expired or revoked")
          if (memberOf(r, v.sub)) fail("CONFLICT", "You already represent this association")
          if (hasOpenRepresentationRequest(r, v.sub))
            fail("CONFLICT", "You already have an open representation request")
          q.targetSub = v.sub
          q.targetName = v.name
          q.accepted = true
          q.updatedAt = new Date().toISOString()
          r.invitations = r.invitations.filter((candidate) => candidate !== i)
          const now = new Date().toISOString()
          r.acceptedInvitations = [
            ...(r.acceptedInvitations ?? []).filter((a) => a.expiresAt > now),
            { ...i, sub: v.sub },
          ]
          r.revision++
          q.targetEmail = v.email ?? ""
          q.requesterIdentity = v.identity
          // With no place left, the acceptance waits for PoliNetwork like any other.
          const automatic =
            account?.sub === v.sub &&
            q.email.toLowerCase() === address &&
            q.status === "submitted" &&
            !q.staffProposal &&
            isActiveResponsible(r, q.by) &&
            r.members.filter((m) => m.active).length < MAX_REPRESENTATIVES
          if (automatic) {
            activateRepresentation(r, q, v.sub, v.name)
            q.status = "approved"
            q.response = "Hai accettato l’invito con l’account atteso. Ora hai accesso all’associazione."
            q.decidedBy = q.byName
            q.activatedByInvite = true
          }
          event(
            r,
            v,
            automatic ? "Invitation accepted; access activated" : "Invitation accepted; awaiting PoliNetwork",
            "",
            q.id
          )
          return {
            id: r.id,
            replayed: false,
            before: { requestId: q.id, accepted: false },
            after: {
              requestId: q.id,
              accepted: true,
              status: q.status,
              ...(automatic && { sub: v.sub, role: q.role }),
            },
          }
        },
        { actor: v.sub }
      )
    },
  }
}
