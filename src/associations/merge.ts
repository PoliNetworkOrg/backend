import { and, eq, isNotNull, isNull, sql } from "drizzle-orm"
import {
  associationCreditEntry,
  associationCreditPeriod,
  associationCreditRules,
  associationCreditSanction,
  associationEvent,
  associationMail,
  associationPromotion,
  associationPromotionTransition,
  associationRegistry,
} from "@/db/schema/web/association-portal"
import type { RegulationsTx } from "@/regulations/db"
import { settleHandover } from "./handover"
import { closePendingRepresentation, type Record } from "./service"

/**
 * Moves what a record keys on `from` to `into`, in place. A representation held by both becomes one: the stronger role,
 * and active only if no account had been removed, so a merge never undoes a revocation or a departure (they can ask
 * again). Requests, applications and command keys follow; events keep the names they were written with.
 * Returns whether anything changed.
 */
export function mergeAccountInto(r: Record, merge: { from: string; into: string }) {
  let changed = false
  const swap = <T extends string | null>(sub: T): T => {
    if (sub !== merge.from) return sub
    changed = true
    return merge.into as T
  }
  r.creator = swap(r.creator)
  const theirs = r.members.find((m) => m.sub === merge.from)
  const mine = r.members.find((m) => m.sub === merge.into)
  const ended = [theirs, mine].filter((m) => m?.active === false)
  const inactive = ended.length > 0
  // Requests sent after the representation ended ask for it anew, as they would have from that account alone: they
  // stay open. One ended before `endedAt` was recorded closes them all, as before.
  const endedAt = ended.every((m) => m?.endedAt)
    ? ended
        .map((m) => m?.endedAt ?? "")
        .sort()
        .at(-1)
    : undefined
  if (theirs) {
    changed = true
    if (!mine) theirs.sub = merge.into
    else {
      if (theirs.active && theirs.role === "responsible") mine.role = "responsible"
      // The merged representation ended when the later of the two did, unknown if either end was not recorded.
      if (inactive) {
        if (endedAt) mine.endedAt = endedAt
        else delete mine.endedAt
      }
      mine.active = mine.active && theirs.active
      r.members = r.members.filter((m) => m !== theirs)
    }
  }
  for (const q of r.requests) {
    q.by = swap(q.by)
    q.targetSub = swap(q.targetSub)
  }
  // A record saved before contacts existed has none.
  for (const profile of [r.profile, r.published, ...r.requests.map((q) => q.profile)])
    for (const contact of profile?.contacts ?? []) contact.linkedSub = swap(contact.linkedSub)
  for (const contact of r.contacts ?? []) contact.linkedSub = swap(contact.linkedSub)
  if (r.handover) r.handover.outgoingSub = swap(r.handover.outgoingSub)
  for (const accepted of r.acceptedInvitations ?? []) accepted.sub = swap(accepted.sub)
  const receipts = new Map<string, Record["commands"][number]>()
  for (const entry of r.commands) {
    const key = typeof entry === "string" ? entry : entry.key
    const separator = key.lastIndexOf(":")
    const moves = separator !== -1 && key.slice(0, separator) === merge.from
    const nextKey = moves ? `${merge.into}${key.slice(separator)}` : key
    const next = typeof entry === "string" ? nextKey : { ...entry, key: nextKey }
    const previous = receipts.get(nextKey)
    if (moves) changed = true
    if (previous !== undefined) {
      // Conflicting receipts must never acknowledge a command for the wrong merged identity.
      receipts.set(
        nextKey,
        typeof previous !== "string" &&
          typeof next !== "string" &&
          previous.fingerprint === next.fingerprint &&
          previous.id === next.id
          ? previous
          : nextKey
      )
    } else receipts.set(nextKey, next)
  }
  if (!changed) return false
  r.commands = [...receipts.values()]
  // A proposal the account sponsored for someone else closes whenever it was sent: an inactive sponsor cannot complete it.
  if (inactive)
    closePendingRepresentation(r, "Rappresentanza terminata prima dell’unione", (q) =>
      q.targetSub === merge.into
        ? endedAt === undefined || q.createdAt <= endedAt
        : q.kind === "membership" && q.by === merge.into && !q.staffProposal
    )
  else if (mine?.active || theirs?.active)
    closePendingRepresentation(
      r,
      "Referente già attivo dopo l’unione degli account",
      (q) => q.targetSub === merge.into && (q.kind === "access" || q.membershipSource === "invite")
    )
  // Prefer a pending removal over a role change. Within the same kind keep the oldest eligible request.
  const preferred = r.requests.find(
    (q) =>
      q.targetSub === merge.into &&
      q.kind === "membership" &&
      q.remove &&
      (q.status === "submitted" || q.status === "changes")
  )
  let kept = !!preferred
  closePendingRepresentation(r, "Richiesta duplicata dopo l’unione degli account", (q) => {
    if (q.targetSub !== merge.into || q === preferred) return false
    if (kept) return true
    kept = true
    return false
  })
  settleHandover(r, "PoliNetwork")
  return changed
}

/**
 * Follows an account merge in PoliNetwork Auth (see `applyAccountMerge`): every association record naming `from` moves
 * to `into` (see `mergeAccountInto`). Returns how many records changed; applying it again changes nothing.
 */
export async function applyAssociationMerge(tx: RegulationsTx, merge: { from: string; into: string }) {
  // Without the closing quote, so that command keys (`"<sub>:<commandId>"`) match too.
  const needle = JSON.stringify(merge.from).slice(0, -1)
  const rows = await tx
    .select()
    .from(associationRegistry)
    .where(sql`strpos(${associationRegistry.state}::text, ${needle}) > 0`)
    .orderBy(associationRegistry.id)
    .for("update")
  const changed = rows.map((row) => row.state).filter((state) => mergeAccountInto(state, merge))
  for (const state of changed) {
    state.revision++
    await tx.update(associationRegistry).set({ state }).where(eq(associationRegistry.id, state.id))
  }
  // Calendar events: the surviving account keeps authoring them and hears PoliNetwork's decisions.
  await tx.update(associationEvent).set({ createdBy: merge.into }).where(eq(associationEvent.createdBy, merge.from))
  await tx.update(associationEvent).set({ submittedBy: merge.into }).where(eq(associationEvent.submittedBy, merge.from))
  // Promotions likewise, with their history: what the account did there is the surviving account's.
  await tx
    .update(associationPromotion)
    .set({ authorSub: merge.into })
    .where(eq(associationPromotion.authorSub, merge.from))
  await tx
    .update(associationPromotion)
    .set({ submittedBySub: merge.into })
    .where(eq(associationPromotion.submittedBySub, merge.from))
  await tx
    .update(associationPromotionTransition)
    .set({ actorSub: merge.into })
    .where(eq(associationPromotionTransition.actorSub, merge.from))
  // The credits' movements, sanctions and rules, and who opened each semester.
  for (const table of [associationCreditEntry, associationCreditSanction, associationCreditRules])
    await tx.update(table).set({ actorSub: merge.into }).where(eq(table.actorSub, merge.from))
  await tx
    .update(associationCreditPeriod)
    .set({ openedBy: merge.into })
    .where(eq(associationCreditPeriod.openedBy, merge.from))
  // Unsent event, promotion and sanction mail and access confirmations name their recipient by account, checked (and, for an invitation,
  // resolved) when it is sent. Moving `next_attempt` also ends a claim taken before the merge: the worker holding it would
  // check the old account and cancel the mail, but can no longer close it, and the mail is claimed again for the
  // surviving account. Due by the database's clock and by this replica's, whichever outbox claims it. A mail already
  // being dispatched, or of unknown outcome, keeps its lease: the merge cannot undo the send, and the sweep must not set a
  // dispatch aside while its worker still waits for the provider. A resend after an unknown outcome is checked for the
  // surviving account.
  for (const path of ["{eventInvite,recipientSub}", "{recipient,sub}", "{accessConfirmation,sub}"])
    await tx
      .update(associationMail)
      .set({
        mail: sql`jsonb_set(${associationMail.mail}, ${path}::text[], to_jsonb(${merge.into}::text))`,
        nextAttempt: sql`CASE WHEN ${associationMail.state} IN ('dispatching', 'unknown') THEN ${associationMail.nextAttempt} ELSE least(now(), ${new Date()}::timestamptz) END`,
      })
      .where(and(isNull(associationMail.sentAt), sql`${associationMail.mail} #>> ${path}::text[] = ${merge.from}`))
  // A delivered confirmation still spares the surviving account another about the same applicant that day (see
  // `confirmationDeliveredRecently`). Only its subject moves: the mail stays closed.
  await tx
    .update(associationMail)
    .set({ mail: sql`jsonb_set(${associationMail.mail}, '{accessConfirmation,sub}', to_jsonb(${merge.into}::text))` })
    .where(
      and(
        isNotNull(associationMail.sentAt),
        sql`${associationMail.mail} #>> '{accessConfirmation,sub}' = ${merge.from}`
      )
    )
  return changed.length
}
