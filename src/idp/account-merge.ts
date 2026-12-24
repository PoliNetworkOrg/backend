import type { AccountMerge } from "@polinetwork/auth-kit"
import { eq, sql } from "drizzle-orm"
import { applyAssociationMerge } from "@/associations/merge"
import { DB, SCHEMA } from "@/db"
import type { AccountMergeSummary } from "@/db/schema/common/account-merges"
import { AUDIT_ACTOR_KIND, AUDIT_OUTCOME } from "@/db/schema/common/audit-events"
import { applyEsignMerge } from "@/esign/merge"
import { applyFavoritesMerge } from "@/favorites/merge"
import { logger } from "@/logger"
import { applyAccountMerge as applyPeopleMerge } from "@/people/merge"
import { today } from "@/people/model"
import { createPeoplePgStore } from "@/people/store-pg"
import { applyProjectMerge } from "@/projects/merge"
import type { RegulationsDb } from "@/regulations/db"
import { applyRegulationsMerge } from "@/regulations/merge"
import { lockAccountMerge } from "./account-merge-lock"
import { invalidateMergedSubjects } from "./merged-subjects"

const MERGES = SCHEMA.COMMON.accountMerges
const ALIASES = SCHEMA.COMMON.mergedSubjects
/** Who the audit log names for changes PoliNetwork Auth announced. */
export const AUTH_CLIENT = "polinetwork-auth"

/**
 * Applies an account merge announced by PoliNetwork Auth (auth-kit `docs/contract.md` §3.2): IdP user `from` became
 * part of `into`. In one transaction, once per `jti`:
 * - `from` becomes an alias of `into` in `common_merged_subjects`, so names and rights recorded under it resolve;
 * - People, Regolamenti, eSign, the association portal, the Progetti portal and the dashboard's favorites repoint what
 *   they key on `from` (see each `apply*Merge`);
 * - the event is kept in `common_account_merges` with what changed, and in the audit log.
 *
 * Retries of the same event wait for an attempt still running, then find it applied. Applying the same `{ from, into }`
 * under another `jti` changes nothing more, even after `into` was merged into another user: that user stays the one
 * `from` resolves to.
 */
export async function applyAccountMerge(
  merge: AccountMerge,
  options: { db?: RegulationsDb; now?: () => Date } = {}
): Promise<AccountMergeSummary | null> {
  const db = options.db ?? DB
  const summary = await db.transaction(async (tx) => {
    // A retry waits for an attempt still running, but not past the IdP's delivery timeout: it fails and comes again,
    // rather than holding a pooled connection for as long as that attempt hangs.
    await tx.execute(sql`set local lock_timeout = '5s'`)
    await lockAccountMerge(tx)
    const [done] = await tx.select({ jti: MERGES.jti }).from(MERGES).where(eq(MERGES.jti, merge.jti))
    if (done) return null
    const at = options.now?.() ?? new Date()
    // `from` was merged before, under another event: what it held moved then, the CIE identity included.
    const [earlier] = await tx.select({ sub: ALIASES.sub }).from(ALIASES).where(eq(ALIASES.sub, merge.from))
    // A replayed merge into a user merged since lands on the user that one became.
    const [later] = await tx.select({ intoSub: ALIASES.intoSub }).from(ALIASES).where(eq(ALIASES.sub, merge.into))
    const target = { from: merge.from, into: later?.intoSub ?? merge.into }

    // A chain of merges points at the last user: what pointed at `from` now points at `into`.
    await tx
      .insert(ALIASES)
      .values({ sub: target.from, intoSub: target.into, mergedAt: at })
      .onConflictDoUpdate({ target: ALIASES.sub, set: { intoSub: target.into, mergedAt: at } })
    await tx.update(ALIASES).set({ intoSub: target.into }).where(eq(ALIASES.intoSub, target.from))

    const people = await createPeoplePgStore(tx).transaction(async (u) =>
      applyPeopleMerge(u, target, { date: today(at), now: at })
    )
    const summary: AccountMergeSummary = {
      people,
      regulations: await applyRegulationsMerge(tx, target, at),
      esign: await applyEsignMerge(tx, target, { identity: !earlier }),
      associations: await applyAssociationMerge(tx, target),
      projects: await applyProjectMerge(tx, target),
      favorites: await applyFavoritesMerge(tx, target),
    }
    await tx.insert(MERGES).values({ jti: merge.jti, fromSub: merge.from, intoSub: merge.into, appliedAt: at, summary })
    await tx.insert(SCHEMA.COMMON.auditEvents).values({
      action: "people.accountMerged",
      actorKind: AUDIT_ACTOR_KIND.SERVICE,
      actorClient: AUTH_CLIENT,
      targetType: "idp.user",
      targetId: target.from,
      targetLabel: `Merged into ${target.into}`,
      reason: "Account merged in PoliNetwork Auth",
      outcome: AUDIT_OUTCOME.SUCCESS,
      before: { sub: target.from },
      after: { sub: target.into, ...summary },
    })
    return summary
  })
  invalidateMergedSubjects()
  if (summary) logger.info({ ...merge, summary }, "[IDP] applied an account merge")
  else logger.info({ jti: merge.jti }, "[IDP] account merge already applied")
  return summary
}
