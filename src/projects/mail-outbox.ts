import { and, eq, gt, isNull, lte, sql } from "drizzle-orm"
import {
  LEASE_SECONDS,
  MAX_ATTEMPTS,
  MAX_CLAIMS_PER_DRAIN,
  RETENTION_DAYS,
  retryDelaySeconds,
  SEND_TIMEOUT_SECONDS,
} from "@/associations/delivery/policy"
import type { DB } from "@/db"
import { projectInvites, projectMail, projectOwners } from "@/db/schema/web/project-portal"
import { logger } from "@/logger"
import { closedMail, isOpenMail, type ProjectMail, type ProjectMailResult } from "./mail"
import { openInviteMail } from "./mail-secret"

const LEASE_MS = LEASE_SECONDS * 1000
const SEND_TIMEOUT_MS = SEND_TIMEOUT_SECONDS * 1000
/** How often, and how far apart, an accepted email's delivery is recorded again after the database refused it. */
const RECORD_TRIES = 3
const RECORD_RETRY_MS = 1000

/** An email ready for the provider: the queued one, its action opened, with the address it goes to. */
export type ProjectMailMessage = Omit<ProjectMail, "to"> & { to: string }

/**
 * Reads PoliNetwork Auth's directory once per drain, the first time an email needs an address: a lookup that answers an
 * account's address, null when it has none, or undefined when the directory doesn't list the account. It throws when the
 * directory cannot be read, and the email is retried.
 */
export type ProjectMailAddresses = () => Promise<(sub: string) => string | null | undefined>

/**
 * Sends the Progetti portal's queued emails, at most 20 a run, and deletes closed ones 30 days after they closed, with
 * the associations' delivery policy (`@/associations/delivery/policy`) but without their delivery states. Every claim
 * counts as an attempt, even if the process dies before recording the result; the claim's lease keeps other replicas off
 * the row meanwhile. As there, an email the provider accepted is not a failed one when only recording it fails: that is
 * tried again, never the send. Only one still unrecorded when its lease expires is sent twice.
 * Nothing it logs names a recipient: only the mail's id.
 */
export async function drainProjectMail(
  db: typeof DB,
  deps: {
    send: (mail: ProjectMailMessage, signal: AbortSignal) => Promise<unknown>
    addresses: ProjectMailAddresses
  }
) {
  await db
    .delete(projectMail)
    .where(lte(projectMail.sentAt, sql`now() - ${RETENTION_DAYS}::integer * interval '1 day'`))
  let lookup: ReturnType<ProjectMailAddresses> | undefined
  for (let n = 0; n < MAX_CLAIMS_PER_DRAIN; n++) {
    const row = await db.transaction(async (tx) => {
      const now = new Date()
      const [claimed] = await tx
        .select()
        .from(projectMail)
        .where(and(isNull(projectMail.sentAt), lte(projectMail.nextAttempt, now)))
        .orderBy(projectMail.nextAttempt, projectMail.id)
        .limit(1)
        .for("update", { skipLocked: true })
      if (!claimed) return null
      if (claimed.attempts >= MAX_ATTEMPTS || !isOpenMail(claimed.mail)) {
        await tx
          .update(projectMail)
          .set({ sentAt: now, mail: closedMail(claimed.mail, "Undeliverable") })
          .where(eq(projectMail.id, claimed.id))
        return "closed" as const
      }
      const lease = new Date(now.getTime() + LEASE_MS)
      const attempts = claimed.attempts + 1
      await tx.update(projectMail).set({ nextAttempt: lease, attempts }).where(eq(projectMail.id, claimed.id))
      return { id: claimed.id, mail: claimed.mail, lease, attempts }
    })
    if (!row) break
    if (row === "closed") continue
    // Both the attempt number and the lease must still match: a previous replica must not finish a newer claim.
    const currentLease = and(
      eq(projectMail.id, row.id),
      eq(projectMail.attempts, row.attempts),
      eq(projectMail.nextAttempt, row.lease),
      isNull(projectMail.sentAt)
    )
    const close = async (result: ProjectMailResult) => {
      await db
        .update(projectMail)
        .set({ sentAt: new Date(), mail: closedMail(row.mail, result) })
        .where(currentLease)
    }
    /**
     * Only for the recipient this attempt read: an account merge may have moved the email to another account since, and
     * the next attempt reads that one.
     */
    const cancel = async (sub: string) => {
      const [canceled] = await db
        .update(projectMail)
        .set({ sentAt: new Date(), mail: closedMail(row.mail, "Canceled") })
        .where(and(currentLease, sql`${projectMail.mail} #>> '{to,sub}' = ${sub}`))
        .returning({ id: projectMail.id })
      if (!canceled) throw new Error("The email changed recipient")
    }
    try {
      // An invitation goes only while it can still be accepted: not once it is accepted, revoked or expired.
      if (row.mail.kind === "invite") {
        const [open] = await db
          .select({ id: projectInvites.id })
          .from(projectInvites)
          .where(
            and(
              eq(projectInvites.id, row.mail.inviteId),
              isNull(projectInvites.acceptedAt),
              isNull(projectInvites.revokedAt),
              gt(projectInvites.expiresAt, new Date())
            )
          )
        if (!open) {
          await close("Canceled")
          continue
        }
      }
      const { to, ...message }: ProjectMail = row.mail.kind === "invite" ? openInviteMail(row.mail) : row.mail
      let address: string
      if ("email" in to) address = to.email
      else {
        // An owner's copy goes only to someone who still owns the project, as when it was queued.
        if (to.ownerOf !== undefined) {
          const [owner] = await db
            .select({ sub: projectOwners.ownerSub })
            .from(projectOwners)
            .where(and(eq(projectOwners.projectId, to.ownerOf), eq(projectOwners.ownerSub, to.sub)))
          if (!owner) {
            await cancel(to.sub)
            continue
          }
        }
        lookup ??= deps.addresses()
        // A failed read fails this attempt and the next ones in the run: the directory is read again next run.
        const known = (await lookup)(to.sub)
        // PoliNetwork Auth deletes a merged account before it says so here: until then the email waits for its new account.
        // One really deleted runs out of attempts.
        if (known === undefined) throw new Error("The directory does not list the account")
        if (!known) {
          await cancel(to.sub)
          continue
        }
        address = known
      }
      const controller = new AbortController()
      let timeout: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          deps.send({ ...message, to: address }, controller.signal),
          new Promise<never>((_, reject) => {
            timeout = setTimeout(() => {
              controller.abort()
              reject(new Error("Project email timed out"))
            }, SEND_TIMEOUT_MS)
          }),
        ])
      } finally {
        clearTimeout(timeout)
      }
    } catch {
      // Not the error: a provider's message may quote the address.
      logger.error({ mailId: row.id, attempts: row.attempts }, "Project notification delivery failed")
      if (row.attempts >= MAX_ATTEMPTS) await close("Undeliverable")
      else
        await db
          .update(projectMail)
          .set({ nextAttempt: new Date(Date.now() + retryDelaySeconds(row.attempts) * 1000) })
          .where(currentLease)
      continue
    }
    // Outside the send's `try`: a failure here must not schedule the email again.
    for (let attempt = 1; ; attempt++) {
      try {
        await close("Delivered")
        break
      } catch {
        if (attempt < RECORD_TRIES) await new Promise((resolve) => setTimeout(resolve, RECORD_RETRY_MS))
        else {
          logger.error({ mailId: row.id, attempts: row.attempts }, "Project notification sent but not recorded")
          break
        }
      }
    }
  }
}
