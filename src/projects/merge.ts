import { and, eq, inArray, sql } from "drizzle-orm"
import { projectOwners, projectRequests } from "@/db/schema/web/project-portal"
import type { RegulationsTx } from "@/regulations/db"

/**
 * Follows an account merge in PoliNetwork Auth (see `applyAccountMerge`): the projects `from` manages and the requests
 * it sent move to `into`. A project both manage keeps `into`'s row; a claim both have waiting on the same project keeps
 * `into`'s, and `from`'s closes; so does a claim on a project the other account managed. Who decided or added something keeps the subject it was written with (the aliases
 * resolve it). Applying it again changes nothing.
 */
export async function applyProjectMerge(tx: RegulationsTx, merge: { from: string; into: string }) {
  const now = new Date()
  const intoClaims = tx
    .select({ projectId: projectRequests.projectId })
    .from(projectRequests)
    .where(
      and(
        eq(projectRequests.requesterSub, merge.into),
        eq(projectRequests.kind, "claim"),
        eq(projectRequests.status, "submitted")
      )
    )
  const closedClaims = await tx
    .update(projectRequests)
    .set({
      status: "closed",
      verification: null,
      decisionReason: "Richiesta duplicata dopo l’unione degli account.",
      decidedAt: now,
      updatedAt: now,
      revision: sql`${projectRequests.revision} + 1`,
    })
    .where(
      and(
        eq(projectRequests.requesterSub, merge.from),
        eq(projectRequests.kind, "claim"),
        eq(projectRequests.status, "submitted"),
        inArray(projectRequests.projectId, intoClaims)
      )
    )
    .returning({ id: projectRequests.id })
  const requests = await tx
    .update(projectRequests)
    .set({ requesterSub: merge.into, updatedAt: now, revision: sql`${projectRequests.revision} + 1` })
    .where(eq(projectRequests.requesterSub, merge.from))
    .returning({ id: projectRequests.id })

  const intoProjects = tx
    .select({ projectId: projectOwners.projectId })
    .from(projectOwners)
    .where(eq(projectOwners.ownerSub, merge.into))
  const shared = await tx
    .delete(projectOwners)
    .where(and(eq(projectOwners.ownerSub, merge.from), inArray(projectOwners.projectId, intoProjects)))
    .returning({ projectId: projectOwners.projectId })
  const moved = await tx
    .update(projectOwners)
    .set({ ownerSub: merge.into, updatedAt: now })
    .where(eq(projectOwners.ownerSub, merge.from))
    .returning({ projectId: projectOwners.projectId })
  // Whichever account managed the project and whichever asked to: nothing is left to ask.
  const answeredClaims = await tx
    .update(projectRequests)
    .set({
      status: "closed",
      verification: null,
      decisionReason: "Gestisci già il progetto dopo l’unione degli account.",
      decidedAt: now,
      updatedAt: now,
      revision: sql`${projectRequests.revision} + 1`,
    })
    .where(
      and(
        eq(projectRequests.requesterSub, merge.into),
        eq(projectRequests.kind, "claim"),
        eq(projectRequests.status, "submitted"),
        inArray(projectRequests.projectId, intoProjects)
      )
    )
    .returning({ id: projectRequests.id })
  return {
    owners: shared.length + moved.length,
    requests: requests.length,
    closedClaims: closedClaims.length + answeredClaims.length,
  }
}
