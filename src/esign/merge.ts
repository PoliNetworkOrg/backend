import { and, eq, inArray } from "drizzle-orm"
import { jobs, profiles, signers } from "@/db/schema/esign/esign"
import { logger } from "@/logger"
import type { RegulationsTx } from "@/regulations/db"

/**
 * Follows an account merge in PoliNetwork Auth: pending signatures and open signing jobs of `from` move to `into`.
 * `into` gets `from`'s profile, with the CIE identity bound to it, when it has none; when both have one, `into`'s
 * stays. `from`'s profile stays too, for the names of what it did. Signatures already made keep who made them.
 * Applying it again changes nothing: `identity` is false once `from` was merged before, so an identity a manager reset
 * since doesn't come back.
 */
export async function applyEsignMerge(
  tx: RegulationsTx,
  merge: { from: string; into: string },
  options: { identity: boolean } = { identity: true }
) {
  const [theirs] = options.identity
    ? await tx.select().from(profiles).where(eq(profiles.sub, merge.from)).for("update")
    : []
  const [mine] = await tx.select().from(profiles).where(eq(profiles.sub, merge.into)).for("update")
  let profile: "copied" | "kept" | "none" = "none"
  if (theirs && !mine) {
    const { sub: _, createdAt: __, updatedAt: ___, ...copy } = theirs
    await tx.insert(profiles).values({ ...copy, sub: merge.into })
    profile = "copied"
  } else if (theirs && mine) {
    profile = "kept"
    if (!mine.fiscalCode && theirs.fiscalCode)
      await tx
        .update(profiles)
        .set({ fiscalCode: theirs.fiscalCode, certificateSubject: theirs.certificateSubject })
        .where(eq(profiles.sub, merge.into))
    else if (mine.fiscalCode && theirs.fiscalCode && mine.fiscalCode !== theirs.fiscalCode)
      // A manager resets the identity if `into` needs to sign with the other card.
      logger.warn({ from: merge.from, into: merge.into }, "[ESIGN] merged accounts bound different CIE identities")
  }
  const movedSigners = await tx
    .update(signers)
    .set({ sub: merge.into })
    .where(and(eq(signers.sub, merge.from), eq(signers.status, "pending")))
    .returning({ id: signers.id })
  const movedJobs = await tx
    .update(jobs)
    .set({ sub: merge.into })
    .where(and(eq(jobs.sub, merge.from), inArray(jobs.status, ["pending", "prepared"])))
    .returning({ id: jobs.id })
  return { profile, signers: movedSigners.length, jobs: movedJobs.length }
}
