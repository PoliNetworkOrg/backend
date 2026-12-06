import { absorb, assignmentsOf, automatic, type Clock, log, nameOf } from "./model"
import type { UnitOfWork } from "./types"

/** Who People's activity names for changes PoliNetwork Auth made. */
const SYSTEM = "system"
export const UNLINK_CANCELLED = "Not sent: the merge in PoliNetwork Auth already unlinked the record"

/** A merge Auth announced: user `from` became part of `into` and no longer exists. */
export type AccountMerge = { from: string; into: string }

/**
 * Follows an account merge in PoliNetwork Auth: user `from` became part of user `into` and no longer exists, and Auth
 * moved its roles to `into`. Returns the records it changed. Applying it again changes nothing.
 *
 * - Only `from` is linked: the record follows the account to `into`; the next directory read confirms its roles.
 * - Both are linked: an automatic record (made by People for a role given in Auth, untouched since) is folded into
 *   the other, which ends up linked to `into`. Two records made by people stay apart: `into`'s keeps the link, and
 *   `from`'s is unlinked, its roles back to pending, and flagged for HR to merge the two.
 *
 * Role changes still queued for `from` stay queued: Auth applies them to `into`, which holds its roles now. An unlink
 * still queued is cancelled, since the merge unlinked the record already.
 *
 * `bump` makes every directory read from before the merge stale, since it still lists `from` with the roles `into`
 * holds now. The account-merged event bumps always; a directory read that lists the merge itself needn't, unless the
 * merge changed something.
 */
export function applyAccountMerge(u: UnitOfWork, merge: AccountMerge, at: Clock, bump = true): string[] {
  const s = u.state
  foldChecklist(u, merge, at)
  const changed = repoint(u, merge, at)
  if (bump || changed.length) s.counters.roleRevision = (s.counters.roleRevision ?? 0) + 1
  return changed
}

/**
 * My area's checklist follows the account: what either account dismissed stays dismissed, and `into`'s first time done
 * wins, since `into` is the account that signs in from now on.
 */
function foldChecklist(u: UnitOfWork, merge: AccountMerge, at: Clock) {
  const checklists = u.state.checklists
  const from = checklists[merge.from]
  if (!from) return
  const into = checklists[merge.into]
  checklists[merge.into] = {
    id: merge.into,
    notSocio: from.notSocio || !!into?.notSocio,
    passkeyDismissed: from.passkeyDismissed || !!into?.passkeyDismissed,
    doneSince: into ? into.doneSince : from.doneSince,
    updatedAt: at.now.toISOString(),
  }
  delete checklists[merge.from]
  u.mergedAccounts.push(merge.from)
}

function repoint(u: UnitOfWork, merge: AccountMerge, at: Clock): string[] {
  const s = u.state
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

  const unlinks = new Set<string>()
  for (const c of Object.values(s.commands))
    if (c.personId === from.id && c.status === "queued" && c.purpose === "unlink") {
      Object.assign(c, { status: "refused", error: UNLINK_CANCELLED, answeredAt: at.now.toISOString() })
      unlinks.add(c.id)
    }
  if (unlinks.size) log(u, from.id, SYSTEM, `${UNLINK_CANCELLED}: the unlink was cancelled`, at.now)
  // Current assignments wait for the next link, except those a queued change is carrying to Auth: its answer settles
  // them (see `deliver`).
  for (const a of assignmentsOf(s, from.id, true))
    if (!a.endedOn && (!a.commandId || unlinks.has(a.commandId)))
      Object.assign(a, { status: "pending", change: "start", refusal: null, commandId: null })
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
