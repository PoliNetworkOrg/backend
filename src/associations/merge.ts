import { eq, sql } from "drizzle-orm"
import { associationRegistry, associationRoleSync } from "@/db/schema/web/association-portal"
import type { RegulationsTx } from "@/regulations/db"
import type { Record } from "./service"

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
 * Follows an account merge in PoliNetwork Auth (see `applyAccountMerge`): every association record naming `from`, and
 * the representative role changes still waiting for it, move to `into`. Auth moves the role itself. Returns how many
 * records changed; applying it again changes nothing.
 */
export async function applyAssociationMerge(tx: RegulationsTx, merge: { from: string; into: string }) {
  const needle = JSON.stringify(merge.from)
  const rows = await tx
    .select()
    .from(associationRegistry)
    .where(sql`strpos(${associationRegistry.state}::text, ${needle}) > 0`)
    .orderBy(associationRegistry.id)
    .for("update")
  let records = 0
  for (const row of rows) {
    const state = row.state
    if (!mergeAccountInto(state, merge)) continue
    state.revision++
    await tx.update(associationRegistry).set({ state }).where(eq(associationRegistry.id, row.id))
    records++
  }
  await tx
    .update(associationRoleSync)
    .set({ sub: merge.into })
    .where(sql`${associationRoleSync.sub} = ${merge.from} AND ${associationRoleSync.doneAt} IS NULL`)
  return records
}
