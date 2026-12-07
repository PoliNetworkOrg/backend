import { createHash, randomUUID } from "node:crypto"
import { TRPCError } from "@trpc/server"
import { ReasonError } from "@/utils/reason"
import * as C from "./contract"
import { type Concept, conceptOf } from "./roles"
import type { Activity, Assignment, Invite, Mail, PeopleState, Person, UnitOfWork, Viewer } from "./types"

/**
 * Fails a People call with a reason code (`error.data.reason`, see `C.PEOPLE_REASONS`) and a message that says what
 * happened and what to do next.
 */
export function fail(
  code: "BAD_REQUEST" | "FORBIDDEN" | "NOT_FOUND" | "CONFLICT" | "PRECONDITION_FAILED",
  reason: C.PeopleReason,
  message: string
): never {
  throw new TRPCError({ code, message, cause: new ReasonError(reason, message) })
}
export const nameOf = (p: Person) => `${p.firstName} ${p.lastName}`
export const ref = (p: Person) => ({ id: p.id, name: nameOf(p) })
export const hash = (v: Uint8Array | string) => createHash("sha256").update(v).digest("hex")
export const today = (now: Date) =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Rome",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now)
/** The Rome date (YYYY-MM-DD) of an ISO timestamp: People shows every date as the emails do. */
export const romeDay = (iso: string) => today(new Date(iso))
export function find(state: PeopleState, id: string) {
  return (
    state.persons[id] ?? fail("NOT_FOUND", "person_not_found", "This person is no longer in People: reload the list.")
  )
}
/** An account's setup checklist choices: all unset until it makes one. */
export function checklistOf(state: PeopleState, sub: string): C.MyChecklist {
  const saved = state.checklists[sub]
  return saved
    ? { notSocio: saved.notSocio, passkeyDismissed: saved.passkeyDismissed, doneSince: saved.doneSince }
    : { notSocio: false, passkeyDismissed: false, doneSince: null }
}

export function own(state: PeopleState, viewer: Viewer) {
  return Object.values(state.persons).find((p) => p.accountSub === viewer.sub) ?? null
}
export const general = (v: Viewer, permission: string) => v.can("admin:access") && v.can(permission)
export function requireGeneral(v: Viewer, permission: string) {
  if (!general(v, permission))
    fail(
      "FORBIDDEN",
      "missing_permission",
      `This needs the ${permission} and admin:access permissions: ask HR if you need them.`
    )
}
export function requireSelf(v: Viewer) {
  if (!v.can("people:self"))
    fail("FORBIDDEN", "missing_permission", "This needs the people:self permission, which comes with a People role.")
}
export function requireOwn(s: PeopleState, v: Viewer) {
  requireSelf(v)
  return (
    own(s, v) ??
    fail(
      "FORBIDDEN",
      "not_linked_to_record",
      "Your account isn't linked to a People record yet: open the invite HR sent you, or ask HR to link it."
    )
  )
}

const order = (a: Assignment) =>
  [a.since, C.ASSIGNMENT_KINDS.indexOf(a.kind), a.team ?? "", a.endedOn ?? "9999-12-31", a.id].join("|")
/** A person's assignments, oldest first, with retired teams included only for internal record maintenance. */
export function assignmentsOf(s: PeopleState, personId: string, includeRetiredTeams = false) {
  return Object.values(s.assignments)
    .filter(
      (a) =>
        a.personId === personId &&
        (includeRetiredTeams || a.kind !== "team" || C.teamIdSchema.safeParse(a.team).success)
    )
    .sort((a, b) => order(a).localeCompare(order(b)))
}
/** The current assignment of a concept: shown as current, even while Auth hasn't confirmed it. */
export function current(s: PeopleState, personId: string, concept: Concept) {
  return assignmentsOf(s, personId, true).find((a) => !a.endedOn && conceptOf(a) === concept) ?? null
}
/** Current and in effect: not a start still waiting for Auth, or for someone to approve it. */
export const confirmed = (a: Assignment) =>
  !a.endedOn && !(a.change === "start" && (a.status === "sent" || a.status === "needs_approval"))
export function confirmedOf(s: PeopleState, personId: string, concept: Concept) {
  const a = current(s, personId, concept)
  return a && confirmed(a) ? a : null
}
/** Teams the person leads, as far as People knows. Authorization reads Auth instead. */
export function leadsOf(s: PeopleState, personId: string) {
  return assignmentsOf(s, personId).flatMap((a) =>
    a.kind === "team" && a.teamRole === "lead" && confirmed(a) ? [a.team as C.TeamId] : []
  )
}
/** Whether a change for the person waits for Auth: a new one could be applied before it. */
export const waiting = (s: PeopleState, personId: string) =>
  Object.values(s.commands).some((c) => c.personId === personId && c.status === "queued")

/** A record People created for a role given in Auth, which nobody has worked on since. */
export function automatic(u: UnitOfWork, p: Person) {
  return (
    p.createdBy === "auth" &&
    p.updatedBy === "auth" &&
    !p.notes &&
    !waiting(u.state, p.id) &&
    !Object.values(u.state.invites).some((i) => i.personId === p.id) &&
    !Object.values(u.state.mail).some((m) => m.personId === p.id)
  )
}

/** Today in Rome, and the instant, for changes made in one transaction. */
export type Clock = { date: string; now: Date }

/**
 * Folds the automatic record of an account into another record of the same person: its assignments and history
 * move over, and where both have a current assignment for a concept the one Auth holds stays, taking the
 * other's People data. Records made by people are never merged. The caller frees `other`'s account first.
 */
export function absorb(u: UnitOfWork, p: Person, other: Person, actor: string, at: Clock) {
  const s = u.state
  for (const a of assignmentsOf(s, other.id, true)) {
    const mine = a.endedOn ? null : current(s, p.id, conceptOf(a))
    if (mine) {
      a.fields = Object.keys(a.fields).length ? a.fields : mine.fields
      a.capoScope ??= mine.capoScope
      a.capoOfReferenceId ??= mine.capoOfReferenceId === other.id ? null : mine.capoOfReferenceId
      // A change still on its way for it no longer settles it: a refused start would bring it back.
      Object.assign(mine, {
        endedOn: at.date,
        endReason: "Already held in PoliNetwork Auth",
        change: "end",
        status: mine.status === "sent" ? "applied" : mine.status,
        commandId: null,
      })
    }
    a.personId = p.id
  }
  for (const a of Object.values(s.assignments)) if (a.capoOfReferenceId === other.id) a.capoOfReferenceId = p.id
  for (const c of Object.values(s.commands)) if (c.personId === other.id) c.personId = p.id
  p.contactEmail ??= other.contactEmail
  delete s.persons[other.id]
  u.merges.push({ from: other.id, into: p.id })
  log(u, p.id, actor, `Absorbed ${other.id}, created for the account's roles in PoliNetwork Auth`, at.now)
}

export function log(u: UnitOfWork, personId: string, actor: string, text: string, now: Date) {
  u.activity.push({ personId, actor, text, at: now.toISOString() })
}
/** Once a Capo Admin's appointment has ended, the admins who had them as reference have none. */
export function clearCapoReferences(u: UnitOfWork, capoId: string, actor: string, now: Date) {
  for (const a of Object.values(u.state.assignments)) {
    if (a.kind !== "admin" || a.endedOn || a.capoOfReferenceId !== capoId) continue
    a.capoOfReferenceId = null
    log(u, a.personId, actor, `Their Capo Admin of reference, ${capoId}, ended`, now)
  }
}

const blank = (value: string) => value.trim() || null
/**
 * Allocates the next `P-0000` ID, or null once the four digits are used up. The `person` counter only moves
 * forward, so the ID of a record merged into another is never given again.
 */
export function nextPersonId(s: PeopleState) {
  const sequence = Math.max(s.counters.person ?? 0, ...Object.keys(s.persons).map((id) => Number(id.slice(2)))) + 1
  if (sequence > 9999) return null
  s.counters.person = sequence
  return `P-${String(sequence).padStart(4, "0")}`
}
export function newPerson(s: PeopleState, input: C.PersonInput, actor: string, now: Date): Person {
  const at = now.toISOString()
  const p: Person = {
    id:
      nextPersonId(s) ??
      fail("PRECONDITION_FAILED", "id_space_exhausted", "People has run out of person IDs (P-9999): tell IT."),
    firstName: input.firstName,
    lastName: input.lastName,
    contactEmail: blank(input.contactEmail),
    phone: blank(input.phone),
    notes: null,
    courseCode: null,
    campus: null,
    otherAssociations: [],
    representativeRoles: [],
    representativeOther: null,
    needsAttention: null,
    accountSub: null,
    linkedAt: null,
    linkedBy: null,
    linkMethod: null,
    createdBy: actor,
    createdAt: at,
    updatedBy: actor,
    updatedAt: at,
  }
  s.persons[p.id] = p
  return p
}
/** An empty profile, to check a new record's profile fields with `applyProfile` before creating it. */
export const newProfile = () =>
  ({
    courseCode: null,
    campus: null,
    otherAssociations: [],
    representativeRoles: [],
    representativeOther: null,
  }) as Pick<
    Person,
    "courseCode" | "campus" | "otherAssociations" | "representativeRoles" | "representativeOther"
  > as Person
const ROLE_LABELS = {
  ccs: "CCS",
  school: "School",
  senate: "Senate",
  board: "Board (CdA)",
  other: "Other",
} satisfies Record<C.RepresentativeRole, string>
const courseLabel = (s: PeopleState, code: number) => {
  const course = s.courses[code]
  return course ? `${course.name} (${code})` : String(code)
}
const rolesLabel = (roles: C.RepresentativeRole[], other: string | null) =>
  roles.map((role) => (role === "other" && other ? `${ROLE_LABELS[role]} (${other})` : ROLE_LABELS[role])).join(", ")
/** "Course set to …", "Campus changed to …", "Other associations cleared". */
const change = (what: string, before: unknown, after: string | null) =>
  after === null ? `${what} cleared` : `${what} ${before === null ? "set" : "changed"} to ${after}`

/**
 * Applies the profile fields of a create or update input to the record, as `C.personInputSchema` describes them
 * (omitted: unchanged), after checking the rules on the record as it will be saved. Returns the activity to log.
 */
export function applyProfile(s: PeopleState, p: Person, input: C.PersonInput): string[] {
  const courseCode = input.courseCode === undefined ? p.courseCode : input.courseCode
  if (courseCode !== null && courseCode !== p.courseCode) {
    const course =
      s.courses[courseCode] ??
      fail("BAD_REQUEST", "course_invalid", "That course isn't in the list: choose one from it.")
    if (!course.active)
      fail("BAD_REQUEST", "course_retired", "That course is no longer offered: choose a current one from the list.")
  }
  const roles = input.representativeRoles ?? p.representativeRoles
  const named = input.representativeOther === undefined ? undefined : input.representativeOther || null
  let other: string | null = null
  if (roles.includes("other")) {
    other = named === undefined ? p.representativeOther : named
    if (!other) fail("BAD_REQUEST", "seat_invalid", "Name the Other seat, or untick it.")
  } else if (named)
    fail("BAD_REQUEST", "seat_invalid", "Only an Other seat takes a name: tick Other, or clear the name.")
  if (courseCode === null && roles.some((role) => role === "ccs" || role === "school"))
    fail("BAD_REQUEST", "seat_invalid", "A CCS or school seat needs the person's course: set the course first.")
  const campus = input.campus === undefined ? p.campus : input.campus
  const associations = input.otherAssociations ?? p.otherAssociations

  const log: string[] = []
  if (courseCode !== p.courseCode)
    log.push(change("Course", p.courseCode, courseCode === null ? null : courseLabel(s, courseCode)))
  if (campus !== p.campus) log.push(change("Campus", p.campus, campus === null ? null : C.CAMPUSES[campus]))
  if (JSON.stringify(associations) !== JSON.stringify(p.otherAssociations))
    log.push(
      change(
        "Other associations",
        p.otherAssociations.length ? p.otherAssociations : null,
        associations.length ? associations.join(", ") : null
      )
    )
  if (JSON.stringify(roles) !== JSON.stringify(p.representativeRoles) || other !== p.representativeOther)
    log.push(
      change(
        "Representative roles",
        p.representativeRoles.length ? p.representativeRoles : null,
        roles.length ? rolesLabel(roles, other) : null
      )
    )
  Object.assign(p, {
    courseCode,
    campus,
    otherAssociations: associations,
    representativeRoles: roles,
    representativeOther: other,
  })
  return log
}

export function touch(p: Person, actor: string, now: Date) {
  p.updatedBy = actor
  p.updatedAt = now.toISOString()
}

export function newAssignment(
  s: PeopleState,
  fields: Pick<Assignment, "personId" | "kind" | "since" | "assignedBy" | "status"> & Partial<Assignment>
): Assignment {
  const a: Assignment = {
    id: randomUUID(),
    team: null,
    teamRole: null,
    capoScope: null,
    capoOfReferenceId: null,
    fields: {},
    endedOn: null,
    endReason: null,
    change: "start",
    refusal: null,
    commandId: null,
    ...fields,
  }
  s.assignments[a.id] = a
  return a
}

export function queueMail(s: PeopleState, personId: string, id: string, to: string, subject: string, text: string) {
  // Its text was redacted when it failed: it takes the new one.
  if (s.mail[id]?.status === "failed")
    Object.assign(s.mail[id], {
      to,
      subject,
      text,
      status: "pending",
      attemptedAt: null,
      error: null,
      attempts: 0,
      retryAt: null,
    })
  s.mail[id] ??= {
    id,
    personId,
    to,
    subject,
    text,
    status: "pending",
    attemptedAt: null,
    error: null,
    attempts: 0,
    retryAt: null,
  }
}

/** An invite link's token, wherever it appears in an email. */
const INVITE_TOKEN = /([?&]token=)[A-Za-z0-9_-]{43}/g
/** The email without the tokens of its invite links, which nobody needs once it is sent, failed or cancelled. */
export const redact = (text: string) => text.replace(INVITE_TOKEN, "$1[redacted]")
/**
 * Ends a mail: it won't be sent (again). Its invite link, if any, is redacted: the table keeps no usable link, and the
 * fix for one that failed is a new invite, with a new link.
 */
export function settleMail(mail: Mail, status: "sent" | "failed" | "cancelled", error: string | null) {
  Object.assign(mail, { status, error, retryAt: null, text: redact(mail.text) })
}

export function validateFields(team: C.TeamId, fields: C.TeamFields) {
  for (const [key, value] of Object.entries(fields)) {
    const spec = C.TEAMS[team].fields.find((f) => f.key === key)
    if (!spec || (spec.kind === "text" ? typeof value !== "string" : !Array.isArray(value)))
      fail(
        "BAD_REQUEST",
        "team_field_invalid",
        `${C.TEAMS[team].name} has no field "${key}", or it takes another kind of value.`
      )
    if (
      spec.kind === "multi" &&
      "options" in spec &&
      Array.isArray(value) &&
      value.some((v) => !(spec.options as readonly string[]).includes(v))
    )
      fail("BAD_REQUEST", "team_field_invalid", `One of the values of "${spec.label}" isn't among its options.`)
  }
}

/** Closes an open invite, and cancels its email if the outbox hasn't sent it yet: its link would no longer work. */
export function closeInvite(s: PeopleState, invite: Invite, reason: NonNullable<Invite["revokeReason"]>, now: Date) {
  Object.assign(invite, { revokedAt: now.toISOString(), revokeReason: reason })
  const mail = s.mail[`invite:${invite.id}`]
  if (mail?.status === "pending")
    settleMail(mail, "cancelled", `Not sent: the invite was ${reason === "replaced" ? "replaced" : "closed"}`)
}

/** The person's last invite that wasn't revoked, superseded or accepted, whether or not it has expired. */
export function lastInvite(s: PeopleState, personId: string): Invite | null {
  return (
    Object.values(s.invites)
      .filter((i) => i.personId === personId && !i.revokedAt && !i.acceptedAt)
      .sort((a, b) => (a.sentAt < b.sentAt ? 1 : -1))[0] ?? null
  )
}
/** The person's open invite: not revoked, accepted, superseded or expired. */
export function openInvite(s: PeopleState, personId: string, now: Date): Invite | null {
  const invite = lastInvite(s, personId)
  return invite && invite.expiresAt > now.toISOString() ? invite : null
}
/** Where an invite's email stands. A cancelled one was never sent, since its invite closed first. */
export function inviteMail(s: PeopleState, invite: Invite): C.InviteMail {
  const mail = s.mail[`invite:${invite.id}`]
  if (!mail)
    return { status: "failed", error: "No email was queued for this invite: send it again.", attemptedAt: null }
  return {
    status: mail.status === "cancelled" ? "failed" : mail.status,
    error: mail.error,
    attemptedAt: mail.attemptedAt,
  }
}

function account(s: PeopleState, p: Person, now: Date): C.Account {
  if (p.accountSub)
    return {
      status: "linked",
      sub: p.accountSub,
      method: p.linkMethod ?? "manual",
      linkedOn: p.linkedAt ? romeDay(p.linkedAt) : null,
      linkedBy: p.linkedBy,
    }
  const invite = openInvite(s, p.id, now)
  return invite
    ? {
        status: "invite",
        email: invite.email,
        sentOn: romeDay(invite.sentAt),
        expiresOn: romeDay(invite.expiresAt),
        sentBy: invite.sentBy,
        mail: inviteMail(s, invite),
      }
    : { status: "none" }
}

export function assignmentView(s: PeopleState, a: Assignment): C.Assignment {
  const capo = a.capoOfReferenceId ? s.persons[a.capoOfReferenceId] : null
  return {
    id: a.id,
    kind: a.kind,
    team: a.team,
    teamRole: a.teamRole,
    capoScope: a.capoScope,
    capoOfReference: capo ? ref(capo) : null,
    fields: a.fields,
    since: a.since,
    endedOn: a.endedOn,
    endReason: a.endReason,
    assignedBy: a.assignedBy,
    change: a.change,
    status: a.status,
    refusal: a.refusal,
  }
}

/**
 * The Telegram account linked to each login account, by sub; an account it doesn't list has none. A read fills in the
 * usernames once its transaction is over, so views keep each account's object itself, never a copy (see `row`).
 */
export type TelegramLinks = ReadonlyMap<string, NonNullable<C.Telegram>>
/** The Telegram account linked to the record's login account, if any. */
export const telegramOf = (p: Person, links: TelegramLinks): C.Telegram =>
  (p.accountSub && links.get(p.accountSub)) || null

/**
 * A record as a list row; `now` tells an open invite from an expired one, and `links` gives the Telegram account linked
 * to its login account.
 */
export function row(
  s: PeopleState,
  p: Person,
  v: Viewer,
  now: Date,
  links: TelegramLinks,
  scopedContacts = false
): C.PersonRow {
  const self = !!p.accountSub && p.accountSub === v.sub
  const read = general(v, "people:read")
  const contacts = self || read || scopedContacts
  const view = C.personRowSchema.parse({
    id: p.id,
    firstName: p.firstName,
    lastName: p.lastName,
    contactEmail: contacts ? p.contactEmail : null,
    phone: contacts ? p.phone : null,
    telegram: null,
    account: self || read ? account(s, p, now) : { status: "none" },
    assignments: assignmentsOf(s, p.id).map((a) => assignmentView(s, a)),
    course: p.courseCode === null ? null : (s.courses[p.courseCode] ?? null),
    campus: p.campus,
    needsAttention: read ? p.needsAttention : null,
  })
  // After parsing, which would copy it: the read sets its username later.
  view.telegram = telegramOf(p, links)
  return view
}
export function record(
  s: PeopleState,
  p: Person,
  v: Viewer,
  activity: Activity[],
  now: Date,
  links: TelegramLinks
): C.PersonRecord {
  const read = general(v, "people:read")
  const view = C.personRecordSchema.parse({
    ...row(s, p, v, now, links),
    notes: read ? p.notes : null,
    activity: read ? activity.map(({ actor, text, at }) => ({ actor, text, at })) : [],
    // Associations and representative seats are personal data: People readers only, like notes.
    otherAssociations: read ? p.otherAssociations : [],
    representativeRoles: read ? p.representativeRoles : [],
    representativeOther: read ? p.representativeOther : null,
    createdBy: p.createdBy,
    createdAt: p.createdAt,
    updatedBy: p.updatedBy,
    updatedAt: p.updatedAt,
  })
  view.telegram = telegramOf(p, links)
  return view
}
