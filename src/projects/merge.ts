import { and, arrayContains, eq, inArray, isNull, sql } from "drizzle-orm"
import { projectInvites, projectMail, projectOwners, projectRequests } from "@/db/schema/web/project-portal"
import type { RegulationsTx } from "@/regulations/db"

/**
 * Follows an account merge in PoliNetwork Auth (see `applyAccountMerge`): the projects `from` manages and the requests
 * it sent move to `into`. A project both manage keeps `into`'s row; a claim both have waiting on the same project keeps
 * `into`'s, and `from`'s closes; so does a claim on a project the other account managed. Who decided or added something
 * keeps the subject it was written with (the aliases resolve it), and unsent emails follow the account. Applying it
 * again changes nothing.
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
  // Whoever accepted an invitation reads its answer again by asking again (`invites.accept`).
  await tx
    .update(projectInvites)
    .set({ acceptedBy: merge.into, updatedAt: now })
    .where(eq(projectInvites.acceptedBy, merge.from))
  await tx
    .update(projectInvites)
    .set({ removedOwners: sql`array_replace(${projectInvites.removedOwners}, ${merge.from}, ${merge.into})` })
    .where(arrayContains(projectInvites.removedOwners, [merge.from]))
  // Unsent emails name their recipient by account, and an owner's copy is checked against the owners when it is sent:
  // they follow the projects. Their lease stays: an attempt already sending must not be sent again.
  await tx
    .update(projectMail)
    .set({ mail: sql`jsonb_set(${projectMail.mail}, '{to,sub}', to_jsonb(${merge.into}::text))` })
    .where(and(isNull(projectMail.sentAt), sql`${projectMail.mail} #>> '{to,sub}' = ${merge.from}`))
  return {
    owners: shared.length + moved.length,
    requests: requests.length,
    closedClaims: closedClaims.length + answeredClaims.length,
  }
}
