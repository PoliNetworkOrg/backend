import { randomUUID } from "node:crypto"
import { and, eq, isNotNull, isNull, or, sql } from "drizzle-orm"
import { associationRegistry, associationRoleSync } from "@/db/schema/web/association-portal"
import type { RegulationsTx } from "@/regulations/db"
import { type Record, represents } from "./service"
import { queueRoleSync } from "./store-pg"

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
  if (theirs) {
    changed = true
    const mine = r.members.find((m) => m.sub === merge.into)
    if (!mine) theirs.sub = merge.into
    else {
      if (theirs.role === "responsible") mine.role = "responsible"
      mine.active = mine.active && theirs.active
      r.members = r.members.filter((m) => m !== theirs)
    }
  }
  for (const q of r.requests) {
    q.by = swap(q.by)
    q.targetSub = swap(q.targetSub)
  }
  // Requests are appended in creation order. Keep the oldest open access request after merging the applicants.
  const openAccess = r.requests.filter(
    (q) => q.kind === "access" && q.targetSub === merge.into && (q.status === "submitted" || q.status === "changes")
  )
  for (const duplicate of openAccess.slice(1)) {
    duplicate.status = "withdrawn"
    duplicate.response = "Richiesta duplicata dopo l’unione degli account"
    duplicate.updatedAt = new Date().toISOString()
    changed = true
  }
  const prefix = `${merge.from}:`
  r.commands = r.commands.map((key) => {
    if (!key.startsWith(prefix)) return key
    changed = true
    return `${merge.into}:${key.slice(prefix.length)}`
  })
  return changed
}

/**
 * Merges `from` into `into` across `records`, in place. Returns the records that changed, and whether the merge ended the
 * merged account's representation among them (one of the accounts had been removed), so that taking the role back is
 * queued: Auth moves the role with the account. Whether to send it is decided at delivery, against every record.
 */
export function mergeRecords(records: Record[], merge: { from: string; into: string }) {
  const represented = represents(records, merge.from) || represents(records, merge.into)
  const changed = records.filter((r) => mergeAccountInto(r, merge))
  return { changed, drop: represented && !represents(records, merge.into) }
}

/**
 * Follows an account merge in PoliNetwork Auth (see `applyAccountMerge`): every association record naming `from`, and
 * the representative role changes still waiting for it or made by it, move to `into` (see `mergeRecords`; a change
 * already attempted is replaced instead, see below). Returns how
 * many records changed; applying it again changes nothing.
 */
export async function applyAssociationMerge(tx: RegulationsTx, merge: { from: string; into: string }) {
  // Without the closing quote, so that command keys (`"<sub>:<commandId>"`) match too.
  const source = JSON.stringify(merge.from).slice(0, -1)
  const survivor = JSON.stringify(merge.into).slice(0, -1)
  const rows = await tx
    .select()
    .from(associationRegistry)
    .where(
      or(
        sql`strpos(${associationRegistry.state}::text, ${source}) > 0`,
        sql`strpos(${associationRegistry.state}::text, ${survivor}) > 0`
      )
    )
    .orderBy(associationRegistry.id)
    .for("update")
  const records = rows.map((row) => row.state)
  const { changed, drop } = mergeRecords(records, merge)
  const survivorRepresents = represents(records, merge.into)
  for (const state of changed) {
    state.revision++
    await tx.update(associationRegistry).set({ state }).where(eq(associationRegistry.id, state.id))
  }
  // A change never claimed was never sent: it follows the merge in place and keeps its place in the queue. One ever
  // claimed keeps its payload, since Auth may have recorded that command and refuses its ID with another one: it is
  // closed as `merged`, and a `sync` for the merged account takes its place, decided at delivery against the records
  // then, once the attempt that may still be in flight has lost its lease.
  const swap = (sub: string) => (sub === merge.from ? merge.into : sub)
  const pending = await tx
    .select()
    .from(associationRoleSync)
    .where(
      and(
        isNull(associationRoleSync.doneAt),
        or(
          eq(associationRoleSync.sub, merge.from),
          eq(associationRoleSync.actor, merge.from),
          and(eq(associationRoleSync.sub, merge.into), isNotNull(associationRoleSync.lease))
        )
      )
    )
    .orderBy(associationRoleSync.seq)
    .for("update")
  const now = new Date()
  const replacements: (typeof associationRoleSync.$inferInsert)[] = []
  for (const row of pending) {
    // An unchanged grant must replay its ID, so a recorded grant later taken back in Auth cannot apply again.
    if (row.sub === merge.into && row.actor !== merge.from && row.active === true && survivorRepresents) continue
    if (!row.lease) {
      await tx
        .update(associationRoleSync)
        .set({ sub: swap(row.sub), actor: swap(row.actor) })
        .where(eq(associationRoleSync.id, row.id))
      continue
    }
    await tx
      .update(associationRoleSync)
      .set({ doneAt: now, outcome: "merged" })
      .where(eq(associationRoleSync.id, row.id))
    replacements.push({
      id: randomUUID(),
      seq: row.seq,
      sub: swap(row.sub),
      actor: swap(row.actor),
      intent: row.sub === merge.into ? row.intent : "sync",
      reason: row.reason,
      attempts: row.attempts,
      lastError: row.lastError,
      retryRequested: row.retryRequested,
      nextAttempt: row.leasedUntil && row.leasedUntil > now ? row.leasedUntil : now,
    })
  }
  if (drop)
    // Giving up one's own role needs no approver: the merged account is the actor.
    replacements.push({
      id: randomUUID(),
      sub: merge.into,
      actor: merge.into,
      intent: "drop",
      reason: "Account merge ended a representation",
    })
  await queueRoleSync(tx, replacements)
  return changed.length
}
