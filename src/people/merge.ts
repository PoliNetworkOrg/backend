import { absorb, assignmentsOf, automatic, type Clock, log, nameOf } from "./model"
import type { UnitOfWork } from "./types"

/** Who People's activity names for changes PoliNetwork Auth made. */
const SYSTEM = "system"
const CANCELLED = "Not sent: the account was merged into another in PoliNetwork Auth first"

/**
 * Follows an account merge in PoliNetwork Auth: user `from` became part of user `into` and no longer exists, and Auth
 * moved its roles to `into`. Returns the records it changed. Applying it again changes nothing.
 *
 * - Only `from` is linked: the record follows the account to `into`; the next directory read confirms its roles.
 * - Both are linked: an automatic record (made by People for a role given in Auth, untouched since) is folded into
 *   the other, which ends up linked to `into`. Two records made by people stay apart: `into`'s keeps the link, and
 *   `from`'s is unlinked, its roles back to pending, and flagged for HR to merge the two.
 */
export function applyAccountMerge(u: UnitOfWork, merge: { from: string; into: string }, at: Clock): string[] {
  const s = u.state
  // A directory read from before the merge still lists `from`, with the roles `into` holds now: never apply it.
  s.counters.roleRevision = (s.counters.roleRevision ?? 0) + 1
  const persons = Object.values(s.persons)
  const from = persons.find((p) => p.accountSub === merge.from)
  if (!from) return []
  const into = persons.find((p) => p.accountSub === merge.into)
  const note = `Account merged in PoliNetwork Auth: ${merge.from} became part of ${merge.into}`

  if (!into) {
    from.accountSub = merge.into
    log(u, from.id, SYSTEM, note, at.now)
    return [from.id]
  }

  if (automatic(u, from) || automatic(u, into)) {
    const [keep, fold] = automatic(u, from) ? [into, from] : [from, into]
    fold.accountSub = null
    absorb(u, keep, fold, SYSTEM, at)
    keep.accountSub = merge.into
    log(u, keep.id, SYSTEM, note, at.now)
    return [keep.id, fold.id]
  }

  // Changes still waiting to be sent for `from` were meant for the account it no longer has.
  const cancelled = new Set<string>()
  for (const c of Object.values(s.commands))
    if (c.personId === from.id && c.status === "queued") {
      Object.assign(c, { status: "refused", error: CANCELLED, answeredAt: at.now.toISOString() })
      cancelled.add(c.id)
    }
  for (const a of assignmentsOf(s, from.id, true)) {
    if (!a.endedOn) Object.assign(a, { status: "pending", change: "start", refusal: null, commandId: null })
    // An ending that was never sent: Auth moved the role to `into`, whose record shows it from the next read.
    else if (a.commandId && cancelled.has(a.commandId)) Object.assign(a, { status: "applied", commandId: null })
  }
  if (cancelled.size) log(u, from.id, SYSTEM, `${CANCELLED}: ${cancelled.size} change(s) cancelled`, at.now)
  Object.assign(from, {
    accountSub: null,
    linkedAt: null,
    linkedBy: null,
    linkMethod: null,
    needsAttention: `Its account was merged into the account of ${into.id} (${nameOf(into)}) in PoliNetwork Auth: merge the two records.`,
  })
  log(u, from.id, SYSTEM, `${note}, linked to ${into.id}. Unlinked: merge this record into ${into.id}`, at.now)
  log(u, into.id, SYSTEM, `${note}, which was linked to ${from.id}: merge that record into this one`, at.now)
  return [into.id, from.id]
}
