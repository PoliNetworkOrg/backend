import * as C from "./contract"
import { assignmentsOf, assignmentView, type Clock, closeInvite, current, log, nameOf, ref, touch } from "./model"
import { conceptOf } from "./roles"
import type { Activity, Assignment, PeopleState, Person, UnitOfWork } from "./types"

/** History that shows a record was linked to an account at some point, whatever it is now. */
const LINK_HISTORY = /^(Linked account|Unlinked account|Account merged in PoliNetwork Auth|Absorbed P-)|moved here$/
const INSTEAD = "End their roles instead, or merge the record into the right one."

export type Problem = { reason: C.PeopleReason; message: string }

/**
 * Why `persons.delete` refuses a record, or null when it may go. Only a record that never became real may: never
 * linked to an account (not now, not by an accepted invite, not in its history, not created for a role held in Auth),
 * and none of its roles ever sent to PoliNetwork Auth (all `pending`, or ended while pending). While an email to it is
 * being sent, it waits.
 */
export function deletionProblem(s: PeopleState, p: Person, history: readonly Activity[]): Problem | null {
  if (
    p.accountSub ||
    p.linkMethod ||
    p.createdBy === "auth" ||
    Object.values(s.invites).some((i) => i.personId === p.id && i.acceptedAt) ||
    history.some((entry) => LINK_HISTORY.test(entry.text))
  )
    return {
      reason: "record_was_linked",
      message: `${nameOf(p)} is or was linked to an account, so the record can't be deleted. ${INSTEAD}`,
    }
  if (
    Object.values(s.commands).some((c) => c.personId === p.id) ||
    assignmentsOf(s, p.id, true).some((a) => a.status !== "pending" || a.commandId || a.assignedBy === "auth")
  )
    return {
      reason: "role_was_sent",
      message: `A role of ${nameOf(p)} was sent to PoliNetwork Auth, so the record can't be deleted. ${INSTEAD}`,
    }
  // The outbox would settle it on a record that no longer exists.
  if (Object.values(s.mail).some((m) => m.personId === p.id && m.status === "sending"))
    return {
      reason: "mail_sending",
      message: `An email to ${nameOf(p)} is being sent right now: try again in a minute.`,
    }
  return null
}

/**
 * What the audit log keeps of a deleted record: its structure, without free text or profile data. The HR note, the
 * phone, the profile fields and the history are counted, not copied.
 */
export function deletedSnapshot(s: PeopleState, p: Person, history: Activity[], now: Date) {
  return {
    id: p.id,
    name: nameOf(p),
    contactEmail: p.contactEmail,
    createdBy: p.createdBy,
    createdAt: p.createdAt,
    updatedBy: p.updatedBy,
    updatedAt: p.updatedAt,
    assignments: assignmentsOf(s, p.id, true).map((a) => ({
      kind: a.kind,
      team: a.team,
      teamRole: a.teamRole,
      // Free text: only whether it had one.
      capoScope: a.capoScope !== null,
      capoOfReferenceId: a.capoOfReferenceId,
      since: a.since,
      endedOn: a.endedOn,
      status: a.status,
      assignedBy: a.assignedBy,
    })),
    invites: Object.values(s.invites)
      .filter((i) => i.personId === p.id)
      .sort((a, b) => (a.sentAt < b.sentAt ? -1 : 1))
      .map((i) => ({
        email: i.email,
        sentBy: i.sentBy,
        sentAt: i.sentAt,
        expiresAt: i.expiresAt,
        state: i.revokedAt
          ? `closed: ${i.revokeReason ?? "revoked"}`
          : i.expiresAt <= now.toISOString()
            ? "expired"
            : "open",
      })),
    counts: {
      note: p.notes ? 1 : 0,
      phone: p.phone ? 1 : 0,
      profileFields: [
        p.courseCode !== null,
        p.campus !== null,
        p.otherAssociations.length > 0,
        p.representativeRoles.length > 0,
      ].filter(Boolean).length,
      activity: history.length,
    },
  }
}
export type DeletedSnapshot = ReturnType<typeof deletedSnapshot>

/**
 * Removes a record that may be deleted (see {@link deletionProblem}) from the state, with its assignments, invites and
 * emails, after withdrawing its open invites; the store then deletes it and its history. Admins who had it as their
 * Capo Admin of reference have none.
 */
export function deleteRecord(u: UnitOfWork, p: Person, history: Activity[], actor: string, now: Date) {
  const s = u.state
  let invitesRevoked = 0
  for (const invite of Object.values(s.invites))
    if (invite.personId === p.id && !invite.revokedAt && !invite.acceptedAt) {
      if (invite.expiresAt > now.toISOString()) invitesRevoked++
      closeInvite(s, invite, "revoked", now)
    }
  for (const a of Object.values(s.assignments)) {
    if (a.capoOfReferenceId !== p.id || a.personId === p.id) continue
    a.capoOfReferenceId = null
    if (!a.endedOn) log(u, a.personId, actor, `Their Capo Admin of reference, ${p.id}, was deleted`, now)
  }
  const assignments = assignmentsOf(s, p.id, true)
  for (const a of assignments) delete s.assignments[a.id]
  for (const [id, invite] of Object.entries(s.invites)) if (invite.personId === p.id) delete s.invites[id]
  for (const [id, mail] of Object.entries(s.mail)) if (mail.personId === p.id) delete s.mail[id]
  delete s.persons[p.id]
  u.deletes.push(p.id)
  return {
    person: ref(p),
    assignments: assignments.length,
    note: !!p.notes,
    activity: history.length,
    invitesRevoked,
  } satisfies C.DeletedPerson
}

/** Why `persons.merge` refuses two records, or null. */
export function mergeProblem(keep: Person, remove: Person): Problem | null {
  if (keep.accountSub && remove.accountSub)
    return {
      reason: "records_both_linked",
      message: `${nameOf(keep)} (${keep.id}) and ${nameOf(remove)} (${remove.id}) are linked to different accounts. Merge the two accounts in PoliNetwork Auth first, then merge the records.`,
    }
  return null
}

const FIELD_LABELS = {
  contactEmail: "contact email",
  phone: "phone",
  courseCode: "course",
  campus: "campus",
  otherAssociations: "other associations",
  representativeRoles: "representative seats",
} satisfies Record<(typeof C.MERGE_FILLED_FIELDS)[number], string>

/**
 * Folds `remove` into `keep`, two records of the same person, at most one of them linked (see {@link mergeProblem}):
 *
 * - **Assignments** move. Where both have a current one for a concept, one stays: the one PoliNetwork Auth holds, or
 *   else `keep`'s. It keeps the earlier `since`, and the other's People data where it has none; the other is dropped.
 * - **The HR note** of `remove` is appended to `keep`'s, under a line naming `remove`.
 * - **Contact and profile fields** of `remove` fill only gaps in `keep`; other associations are added.
 * - **The link** of `remove`, if any, moves to `keep`, whose open invites then close.
 * - **Invites, emails and role commands** move as history, `remove`'s open invites withdrawn first.
 * - **Activity** of `remove` moves too (the store does it), and `keep`'s history says the merge happened.
 *
 * The caller checks permissions, and sends `keep`'s pending roles to Auth if it ends up linked.
 */
export function mergeRecords(u: UnitOfWork, keep: Person, remove: Person, actor: string, at: Clock): C.MergeResult {
  const s = u.state
  const moves = !!remove.accountSub
  const linked = !!(keep.accountSub ?? remove.accountSub)
  const outcome = new Map<string, "kept" | "moved">(assignmentsOf(s, keep.id, true).map((a) => [a.id, "kept"]))
  const dropped: C.MergeResult["assignments"] = []
  /** Auth holds a current assignment of the linked record, unless it waits for the account or for approval. */
  const held = (p: Person, a: Assignment) => !!p.accountSub && a.status !== "pending" && a.status !== "needs_approval"

  for (const a of assignmentsOf(s, remove.id, true)) {
    const mine = a.endedOn ? null : current(s, keep.id, conceptOf(a))
    if (mine) {
      const [stays, goes] = held(remove, a) ? [a, mine] : [mine, a]
      if (goes.since < stays.since) stays.since = goes.since
      // The other's team fields fill the keys it lacks; where both set one, its own value stays.
      stays.fields = { ...goes.fields, ...stays.fields }
      stays.capoScope ??= goes.capoScope
      stays.capoOfReferenceId ??= goes.capoOfReferenceId
      dropped.push({ ...assignmentView(s, goes), from: goes.personId, outcome: "dropped" })
      outcome.delete(goes.id)
      delete s.assignments[goes.id]
    }
    if (s.assignments[a.id]) {
      a.personId = keep.id
      outcome.set(a.id, "moved")
    }
  }
  for (const a of Object.values(s.assignments)) {
    if (a.capoOfReferenceId === remove.id) a.capoOfReferenceId = keep.id
    // Nobody is their own Capo Admin of reference.
    if (a.personId === keep.id && a.capoOfReferenceId === keep.id) a.capoOfReferenceId = null
  }
  for (const c of Object.values(s.commands)) if (c.personId === remove.id) c.personId = keep.id

  let invitesClosed = 0
  for (const invite of Object.values(s.invites)) {
    const open = !invite.revokedAt && !invite.acceptedAt
    const closes = open && (invite.personId === remove.id || (invite.personId === keep.id && moves))
    if (closes) {
      if (invite.expiresAt > at.now.toISOString()) invitesClosed++
      closeInvite(s, invite, linked ? "linked" : "revoked", at.now)
    }
    if (invite.personId === remove.id) invite.personId = keep.id
  }
  for (const mail of Object.values(s.mail)) if (mail.personId === remove.id) mail.personId = keep.id

  const filled: C.MergeResult["filled"] = []
  for (const key of ["contactEmail", "phone", "courseCode", "campus"] as const)
    if (keep[key] === null && remove[key] !== null) {
      Object.assign(keep, { [key]: remove[key] })
      filled.push(key)
    }
  // Every name survives, `keep`'s first, even past what an update accepts: the next edit asks HR to trim them.
  const associations = [...keep.otherAssociations, ...remove.otherAssociations].filter(
    (name, i, all) => all.findIndex((other) => other.toLowerCase() === name.toLowerCase()) === i
  )
  if (associations.length > keep.otherAssociations.length) {
    keep.otherAssociations = associations
    filled.push("otherAssociations")
  }
  // A CCS or school seat needs a course: `remove` had one, so `keep` has its own or has just taken `remove`'s.
  if (!keep.representativeRoles.length && remove.representativeRoles.length) {
    keep.representativeRoles = remove.representativeRoles
    keep.representativeOther = remove.representativeOther
    filled.push("representativeRoles")
  }
  const noteAppended = !!remove.notes
  if (remove.notes)
    keep.notes = [keep.notes, `--- From ${remove.id} (${nameOf(remove)}) ---\n${remove.notes}`]
      .filter(Boolean)
      .join("\n\n")

  // `remove` was flagged for HR, e.g. to be merged with a third record: the flag stays, unless it named `keep`.
  if (remove.needsAttention && !keep.needsAttention && !remove.needsAttention.includes(keep.id))
    keep.needsAttention = remove.needsAttention
  if (moves)
    Object.assign(keep, {
      accountSub: remove.accountSub,
      linkedAt: remove.linkedAt,
      linkedBy: remove.linkedBy,
      linkMethod: remove.linkMethod,
      needsAttention: null,
    })
  delete s.persons[remove.id]
  u.merges.push({ from: remove.id, into: keep.id })
  touch(keep, actor, at.now)

  const moved = [...outcome.values()].filter((o) => o === "moved").length
  const parts = [
    `${moved} assignment${moved === 1 ? "" : "s"} moved`,
    ...(dropped.length
      ? [
          `${dropped.length} held by both kept once, from the earlier start date (${dropped.map(conceptOfView).join(", ")})`,
        ]
      : []),
    ...(filled.length ? [`filled ${filled.map((key) => FIELD_LABELS[key]).join(", ")}`] : []),
    ...(noteAppended ? ["HR note appended"] : []),
    ...(moves ? [`account ${keep.accountSub} moved here`] : []),
    ...(invitesClosed ? [`${invitesClosed} open invite${invitesClosed === 1 ? "" : "s"} closed`] : []),
  ]
  log(u, keep.id, actor, `Merged ${remove.id} (${nameOf(remove)}) into this record: ${parts.join("; ")}`, at.now)

  return {
    keep: ref(keep),
    remove: ref(remove),
    // Without retired teams, as every view: they still move, as history.
    assignments: [
      ...assignmentsOf(s, keep.id).map((a) => {
        const result = outcome.get(a.id) ?? "kept"
        return { ...assignmentView(s, a), from: result === "moved" ? remove.id : keep.id, outcome: result }
      }),
      ...dropped.filter((a) => a.kind !== "team" || C.teamIdSchema.safeParse(a.team).success),
    ],
    filled,
    noteAppended,
    link: moves ? "moved" : keep.accountSub ? "kept" : "none",
    invitesClosed,
  }
}

const conceptOfView = (a: C.Assignment) => (a.kind === "team" ? `team:${a.team}` : a.kind)
