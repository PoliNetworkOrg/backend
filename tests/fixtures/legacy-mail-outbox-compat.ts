// The association outbox as the compatibility release shipped it (the scaling release with
// ASSOCIATION_DELIVERY_MODE=legacy, image sha256:6edca8b…): the legacy sender on the delivery-state columns. It is what
// a pod of that image still runs during the rolling update to the release that made the delivery-state worker the only
// sender. Frozen for the PostgreSQL suites that put the two side by side. Do not change it.
import { and, eq, gte, inArray, isNull, lte, sql } from "drizzle-orm"
import {
  DUPLICATE_WINDOW_HOURS,
  LEASE_SECONDS,
  MAX_ATTEMPTS,
  MAX_CLAIMS_PER_DRAIN,
  retryDelaySeconds,
  SEND_TIMEOUT_SECONDS,
  scrub,
} from "@/associations/delivery/policy"
import { housekeeping, sweepExpiredDispatches } from "@/associations/delivery/sql"
import type { EventInvite } from "@/associations/events"
import { represents } from "@/associations/events"
import { openMail } from "@/associations/mail-secret"
import { canConfirmAccess, type Mail, type Store } from "@/associations/service"
import type { DB } from "@/db"
import { associationMail } from "@/db/schema/web/association-portal"
import { logger } from "@/logger"

const LEASE_MS = LEASE_SECONDS * 1000
const SEND_TIMEOUT_MS = SEND_TIMEOUT_SECONDS * 1000
const DAY_MS = DUPLICATE_WINDOW_HOURS * 3_600_000

/**
 * The rows this outbox may claim: those the delivery-state worker (`./delivery`) is not dispatching and has not set aside
 * as of unknown outcome. Sending one of those again could deliver it twice; the database refuses that claim anyway.
 */
const LEGACY_STATES = ["pending", "leased"] as const

/**
 * Claims count as attempts, even if a process crashes before it can record the result. With `claims: false`
 * (`ASSOCIATION_DELIVERY_MODE` is `paused`, or another implementation sends), it only runs the retention: expired
 * closed and unknown mail, and dispatches whose lease expired (see `./delivery/sql.ts`).
 */
export async function drainAssociationMail(
  db: typeof DB,
  store: Pick<Store, "byInvitation" | "get">,
  send: (mail: Mail, signal: AbortSignal) => Promise<unknown>,
  resolveEventInvite?: (invitation: EventInvite) => Promise<string | null | { paused: true }>,
  { claims = true }: { claims?: boolean } = {}
) {
  // Retention and recovery hold in every mode, not only while `AssociationDelivery` drains: after a rollback to `paused`
  // or `legacy`, a dispatch left by a dead worker still becomes `unknown`, and unknown mail is still reduced, then
  // deleted. Both are fenced by an expired lease or the dispatch's age, so they are safe beside a live worker.
  await sweepExpiredDispatches(db)
  await housekeeping(db)
  if (!claims) return
  for (let n = 0; n < MAX_CLAIMS_PER_DRAIN; n++) {
    const row = await db.transaction(async (tx) => {
      const now = new Date()
      const [claimed] = await tx
        .select()
        .from(associationMail)
        .where(
          and(
            isNull(associationMail.sentAt),
            lte(associationMail.nextAttempt, now),
            inArray(associationMail.state, LEGACY_STATES)
          )
        )
        .orderBy(associationMail.nextAttempt, associationMail.id)
        .limit(1)
        .for("update", { skipLocked: true })
      if (!claimed) return null
      if (claimed.attempts >= MAX_ATTEMPTS) {
        await tx
          .update(associationMail)
          .set({ sentAt: now, mail: scrub(claimed.mail, "Undeliverable") })
          .where(eq(associationMail.id, claimed.id))
        return "closed" as const
      }
      const lease = new Date(now.getTime() + LEASE_MS)
      const attempts = claimed.attempts + 1
      await tx.update(associationMail).set({ nextAttempt: lease, attempts }).where(eq(associationMail.id, claimed.id))
      return { ...claimed, lease, attempts }
    })
    if (!row) break
    if (row === "closed") continue
    // Both the attempt number and lease must still match. A previous replica must not finish a newer claim.
    const currentLease = and(
      eq(associationMail.id, row.id),
      eq(associationMail.attempts, row.attempts),
      eq(associationMail.nextAttempt, row.lease),
      isNull(associationMail.sentAt),
      inArray(associationMail.state, LEGACY_STATES)
    )
    const close = async (result: string) => {
      await db
        .update(associationMail)
        .set({ sentAt: new Date(), mail: scrub(row.mail, result) })
        .where(currentLease)
    }
    try {
      if (row.mail.invitation) {
        const { hash, associationId, requestId } = row.mail.invitation
        const r = await store.byInvitation(hash)
        const live =
          r?.id === associationId &&
          r.invitations.some(
            (invite) =>
              invite.requestId === requestId && invite.hash === hash && invite.expiresAt > new Date().toISOString()
          )
        if (!live || r.status === "archived") {
          await close("Canceled")
          continue
        }
        if (r.status === "suspended") {
          // Pause without consuming an attempt. The lease still defers the next check.
          await db
            .update(associationMail)
            .set({ attempts: row.attempts - 1 })
            .where(currentLease)
          continue
        }
      }
      // A calendar event's notice goes only to someone who still represents the association, as when it was queued.
      if (row.mail.recipient) {
        const { associationId, sub } = row.mail.recipient
        const r = await store.get(associationId)
        if (!r || !represents(r, sub)) {
          await close("Canceled")
          continue
        }
      }
      if (row.mail.accessConfirmation) {
        const { associationId, requestId, sub } = row.mail.accessConfirmation
        const r = await store.get(associationId)
        const request = r?.requests.find((q) => q.id === requestId)
        if (!r || !request || !canConfirmAccess(r, request, sub)) {
          await close("Canceled")
          continue
        }
        // Once a day per applicant: a responsible who received one about this applicant's earlier request in the last day
        // (withdrawn and sent again) finds the new one in the portal.
        const earlier = r.requests.flatMap((q) =>
          q.id !== requestId && q.kind === "access" && q.by === request.by && q.verification?.method === "responsible"
            ? [q.id]
            : []
        )
        const field = (name: string) => sql`${associationMail.mail} #>> ${`{accessConfirmation,${name}}`}::text[]`
        const [notified] = earlier.length
          ? await db
              .select({ id: associationMail.id })
              .from(associationMail)
              .where(
                and(
                  gte(associationMail.sentAt, new Date(Date.now() - DAY_MS)),
                  sql`${associationMail.mail}->>'text' = 'Delivered'`,
                  sql`${field("associationId")} = ${associationId}`,
                  sql`${field("sub")} = ${sub}`,
                  inArray(field("requestId"), earlier)
                )
              )
              .limit(1)
          : []
        if (notified) {
          await close("Canceled")
          continue
        }
      }
      const mail = openMail(row.mail)
      const to = mail.eventInvite ? await resolveEventInvite?.(mail.eventInvite) : mail.to
      if (typeof to === "object" && to !== null) {
        // The invited association is suspended: pause without consuming an attempt, as for its own invitations.
        await db
          .update(associationMail)
          .set({ attempts: row.attempts - 1 })
          .where(currentLease)
        continue
      }
      if (to == null) {
        await close("Canceled")
        continue
      }
      const controller = new AbortController()
      let timeout: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          send({ ...mail, to }, controller.signal),
          new Promise<never>((_, reject) => {
            timeout = setTimeout(() => {
              controller.abort()
              reject(new Error("Association email timed out"))
            }, SEND_TIMEOUT_MS)
          }),
        ])
      } finally {
        clearTimeout(timeout)
      }
      await close("Delivered")
    } catch {
      logger.error({ mailId: row.id }, "Association notification delivery failed")
      if (row.attempts >= MAX_ATTEMPTS) await close("Undeliverable")
      else
        await db
          .update(associationMail)
          .set({ nextAttempt: new Date(Date.now() + retryDelaySeconds(row.attempts) * 1000) })
          .where(currentLease)
    }
  }
}
