import { eq, sql } from "drizzle-orm"
import { associationRegistry } from "@/db/schema/web/association-portal"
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
  return changed.length
}
