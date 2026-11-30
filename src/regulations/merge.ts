import { and, eq, inArray, isNull } from "drizzle-orm"
import { assignments, deleghe } from "@/db/schema/regulations"
import type { DraftRole, PersonRef } from "./contract"
import type { RegulationsTx } from "./db"

const RANK: Record<DraftRole, number> = { viewer: 0, commenter: 1, editor: 2 }
/** Who revokes a delega held twice once two accounts become one. */
export const MERGE_ACTOR: PersonRef = { id: "auth", name: "PoliNetwork Auth", email: null }

const active = (d: typeof deleghe.$inferSelect, now: Date) => !d.revokedAt && (!d.expiresAt || d.expiresAt > now)
/** Ranks a delega by how long it lasts: no expiry beats any date. */
const lasts = (d: typeof deleghe.$inferSelect) => d.expiresAt?.getTime() ?? Number.POSITIVE_INFINITY

/**
 * Follows an account merge in PoliNetwork Auth: draft memberships and deleghe held by `from` move to `into`. Where both
 * are members of a draft, `into` keeps the higher access; where both hold an active delega for the same document (or
 * for every document), the one that lasts longer stays and the other is revoked. Who assigned, granted or revoked
 * something stays as it was. Applying it again changes nothing.
 */
export async function applyRegulationsMerge(tx: RegulationsTx, merge: { from: string; into: string }, now: Date) {
  let memberships = 0
  let mergedMemberships = 0
  const theirs = await tx.select().from(assignments).where(eq(assignments.userSub, merge.from)).for("update")
  for (const row of theirs) {
    const of = (sub: string) => and(eq(assignments.draftId, row.draftId), eq(assignments.userSub, sub))
    const [mine] = await tx.select().from(assignments).where(of(merge.into)).for("update")
    if (mine) {
      if (RANK[row.role] > RANK[mine.role])
        await tx
          .update(assignments)
          .set({ role: row.role, assignedBy: row.assignedBy, assignedAt: row.assignedAt })
          .where(of(merge.into))
      await tx.delete(assignments).where(of(merge.from))
      mergedMemberships += 1
    } else {
      await tx
        .update(assignments)
        .set({ userSub: merge.into, user: { ...row.user, id: merge.into } })
        .where(of(merge.from))
      memberships += 1
    }
  }

  const moved = await tx.select().from(deleghe).where(eq(deleghe.granteeSub, merge.from)).for("update")
  for (const d of moved)
    await tx
      .update(deleghe)
      .set({ granteeSub: merge.into, grantee: { ...d.grantee, id: merge.into } })
      .where(eq(deleghe.id, d.id))
  const movedIds = new Set(moved.map((d) => d.id))
  const held = (await tx.select().from(deleghe).where(eq(deleghe.granteeSub, merge.into)).for("update")).filter((d) =>
    active(d, now)
  )
  const revoke: string[] = []
  for (const key of new Set(held.map((d) => d.documentKey))) {
    const same = held.filter((d) => d.documentKey === key)
    if (same.length < 2 || !same.some((d) => movedIds.has(d.id))) continue
    const [keep] = [...same].sort((a, b) => lasts(b) - lasts(a) || a.createdAt.getTime() - b.createdAt.getTime())
    revoke.push(...same.filter((d) => d.id !== keep?.id).map((d) => d.id))
  }
  if (revoke.length)
    await tx
      .update(deleghe)
      .set({ revokedAt: now, revokedBy: MERGE_ACTOR })
      .where(and(inArray(deleghe.id, revoke), isNull(deleghe.revokedAt)))

  return { memberships, mergedMemberships, deleghe: moved.length, revokedDeleghe: revoke.length }
}
