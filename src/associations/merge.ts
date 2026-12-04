import { randomUUID } from "node:crypto"
import { eq, sql } from "drizzle-orm"
import { associationRegistry, associationRoleSync } from "@/db/schema/web/association-portal"
import type { RegulationsTx } from "@/regulations/db"
import { type Record, represents } from "./service"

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
 * the representative role changes still waiting for it or made by it, move to `into` (see `mergeRecords`). Returns how
 * many records changed; applying it again changes nothing.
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
  const { changed, drop } = mergeRecords(
    rows.map((row) => row.state),
    merge
  )
  for (const state of changed) {
    state.revision++
    await tx.update(associationRegistry).set({ state }).where(eq(associationRegistry.id, state.id))
  }
  for (const column of ["sub", "actor"] as const)
    await tx
      .update(associationRoleSync)
      .set({ [column]: merge.into })
      .where(sql`${associationRoleSync[column]} = ${merge.from} AND ${associationRoleSync.doneAt} IS NULL`)
  if (drop)
    // Giving up one's own role needs no approver: the merged account is the actor.
    await tx.insert(associationRoleSync).values({
      id: randomUUID(),
      sub: merge.into,
      actor: merge.into,
      intent: "drop",
      reason: "Account merge ended a representation",
    })
  return changed.length
}
