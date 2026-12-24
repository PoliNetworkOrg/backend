import { and, asc, eq, gt, gte, inArray, isNull, lte, or, type SQL, sql } from "drizzle-orm"
import type { DB } from "@/db"
import { associationMail as t } from "@/db/schema/web/association-portal"
import type { Claim, ClaimResult, Dispatch, RetryResult } from "./model"
import {
  DUPLICATE_WINDOW_HOURS,
  LEASE_SECONDS,
  MAX_ATTEMPTS,
  RETENTION_DAYS,
  retryDelaySeconds,
  UNKNOWN_EXPIRY_DAYS,
  UNKNOWN_RESEND_DAYS,
} from "./policy"

/**
 * The delivery's SQL, one statement or transaction per step and none held across the provider call. Every time is the
 * database's (`now()`), never the replica's. Leases are cut to milliseconds, so that the value read back into a `Date`
 * fences later writes exactly.
 */
export type Database = typeof DB

const seconds = (n: number) => sql`(${Math.trunc(n)}::integer * interval '1 second')`
const leaseFromNow = sql`date_trunc('milliseconds', now() + ${seconds(LEASE_SECONDS)})`
const daysAgo = (days: number) => sql`now() - ${seconds(days * 86_400)}`

/**
 * What a closed mail keeps, as `scrub` in `./policy.ts` computes it, from the row as it is now: a merge may have moved
 * its recipient since the claim.
 */
export const scrubbed = (
  text: string
) => sql`CASE WHEN 'object' IN (jsonb_typeof(${t.mail}->'event'), jsonb_typeof(${t.mail}->'promotion'), jsonb_typeof(${t.mail}->'credits'))
  THEN (${t.mail} - 'sealedAction' - 'action' - 'invitation' - 'eventInvite' - 'event' - 'promotion' - 'credits' - 'recipient')
    || jsonb_build_object('text', ${text}::text, 'subject', '')
  ELSE (${t.mail} - 'sealedAction' - 'action' - 'invitation' - 'eventInvite') || jsonb_build_object('text', ${text}::text)
  END`

/** What an unknown outcome keeps once it can no longer be sent again: its id, which names its Message-ID. */
export const reconciliationRecord = sql`jsonb_build_object('id', ${t.id}::text, 'to', '', 'subject', '', 'text', 'Unknown')`

/** Before the dispatch marker: this claim, still leased, its lease unchanged and unexpired. */
const claimFence = (c: Claim) =>
  and(
    eq(t.id, c.id),
    eq(t.attemptId, c.attemptId),
    eq(t.attempts, c.attempts),
    eq(t.state, "leased"),
    eq(t.nextAttempt, c.lease),
    gt(t.nextAttempt, sql`now()`)
  )

/**
 * After the marker: the attempt that dispatched, while it is still dispatching, or of unknown outcome and not yet
 * resolved by an operator (an answer that came after the timeout, or after the sweep).
 */
const dispatchFence = (d: Dispatch) =>
  and(
    eq(t.id, d.id),
    eq(t.attemptId, d.attemptId),
    eq(t.attempts, d.attempts),
    or(eq(t.state, "dispatching"), and(eq(t.state, "unknown"), isNull(t.resolution)))
  )

const close = (state: "delivered" | "canceled" | "undeliverable", text: string) => ({
  state,
  sentAt: sql`now()`,
  mail: scrubbed(text),
})

const changed = async (rows: Promise<unknown[]>) => (await rows).length > 0

/**
 * The next due row in claim order (`next_attempt`, then id), locked with `SKIP LOCKED` so that concurrent workers take
 * different rows. Only `pending` and `leased` rows: a `dispatching` or `unknown` one is never claimed again. The claim
 * counts the attempt and commits before anything is sent.
 */
export async function claimNext(db: Database, attemptId: string): Promise<ClaimResult> {
  return db.transaction(async (tx) => {
    const [due] = await tx
      .select({ id: t.id, attempts: t.attempts })
      .from(t)
      .where(and(isNull(t.sentAt), lte(t.nextAttempt, sql`now()`), inArray(t.state, ["pending", "leased"])))
      .orderBy(asc(t.nextAttempt), asc(t.id))
      .limit(1)
      .for("update", { skipLocked: true })
    if (!due) return { _tag: "Empty" } as const
    if (due.attempts >= MAX_ATTEMPTS) {
      await tx.update(t).set(close("undeliverable", "Undeliverable")).where(eq(t.id, due.id))
      return { _tag: "Exhausted", id: due.id } as const
    }
    const [claimed] = await tx
      .update(t)
      .set({
        state: "leased",
        attemptId,
        attempts: sql`${t.attempts} + 1`,
        nextAttempt: leaseFromNow,
        dispatchedAt: null,
      })
      .where(eq(t.id, due.id))
      .returning({ id: t.id, attempts: t.attempts, lease: t.nextAttempt, mail: t.mail })
    return { _tag: "Claimed", claim: { ...claimed, attemptId } } as const
  })
}

/** Closes the claim as `canceled`: it is no longer to be sent. */
export const skip = (db: Database, c: Claim) =>
  changed(db.update(t).set(close("canceled", "Canceled")).where(claimFence(c)).returning({ id: t.id }))

/** Gives the attempt back: the row waits, `pending`, until the lease it had. */
export const pause = (db: Database, c: Claim) =>
  changed(
    db
      .update(t)
      .set({ state: "pending", attempts: c.attempts - 1 })
      .where(claimFence(c))
      .returning({ id: t.id })
  )

/** A definite failure: back to `pending` after the backoff, or closed as undeliverable on the last attempt. */
async function retryLater(db: Database, attempts: number, fence: SQL | undefined): Promise<RetryResult> {
  const last = attempts >= MAX_ATTEMPTS
  const rows = await db
    .update(t)
    .set(
      last
        ? close("undeliverable", "Undeliverable")
        : { state: "pending", nextAttempt: sql`now() + ${seconds(retryDelaySeconds(attempts))}` }
    )
    .where(fence)
    .returning({ id: t.id })
  return rows.length === 0 ? "stale" : last ? "undeliverable" : "retried"
}

/** A check before the dispatch failed: nothing was sent. */
export const retryClaim = (db: Database, c: Claim) => retryLater(db, c.attempts, claimFence(c))

/**
 * The dispatch marker, written before the provider is called: from here a crash leaves the outcome unknown, and the
 * sweep sets it aside instead of sending it again. It renews the lease for the dispatch. Null when the claim is stale.
 */
export async function markDispatching(db: Database, c: Claim): Promise<Dispatch | null> {
  const rows = await db
    .update(t)
    .set({ state: "dispatching", dispatchedAt: sql`now()`, nextAttempt: leaseFromNow })
    .where(claimFence(c))
    .returning({ id: t.id })
  return rows.length ? { id: c.id, attemptId: c.attemptId, attempts: c.attempts } : null
}

export const recordAccepted = (db: Database, d: Dispatch) =>
  changed(db.update(t).set(close("delivered", "Delivered")).where(dispatchFence(d)).returning({ id: t.id }))

/** The provider certainly did not take it: the current retry policy applies. */
export const recordRejected = (db: Database, d: Dispatch) => retryLater(db, d.attempts, dispatchFence(d))

/** The outcome of this dispatch is unknown: set aside, unresolved, for an operator. */
export const recordUnknown = (db: Database, d: Dispatch) =>
  changed(
    db
      .update(t)
      .set({ state: "unknown", resolution: null, resolvedAt: null, resolvedBySub: null })
      .where(and(eq(t.id, d.id), eq(t.attemptId, d.attemptId), eq(t.attempts, d.attempts), eq(t.state, "dispatching")))
      .returning({ id: t.id })
  )

/** Dispatches whose lease expired, left by a process that died between the marker and the outcome. */
export async function sweepExpiredDispatches(db: Database) {
  const rows = await db
    .update(t)
    .set({ state: "unknown", resolution: null, resolvedAt: null, resolvedBySub: null })
    .where(and(isNull(t.sentAt), eq(t.state, "dispatching"), lte(t.nextAttempt, sql`now()`)))
    .returning({ id: t.id })
  return rows.length
}

/**
 * Retention: closed mail goes 30 days after it closed. An unknown outcome keeps its mail for a resend for 7 days after
 * the dispatch, then only its reconciliation record, which goes after 30 days.
 */
export async function housekeeping(db: Database) {
  await db.delete(t).where(lte(t.sentAt, daysAgo(RETENTION_DAYS)))
  const deleted = await db
    .delete(t)
    .where(and(eq(t.state, "unknown"), lte(t.dispatchedAt, daysAgo(UNKNOWN_EXPIRY_DAYS))))
    .returning({ id: t.id })
  const reduced = await db
    .update(t)
    .set({ mail: reconciliationRecord })
    .where(
      and(
        eq(t.state, "unknown"),
        lte(t.dispatchedAt, daysAgo(UNKNOWN_RESEND_DAYS)),
        sql`${t.mail} <> ${reconciliationRecord}`
      )
    )
    .returning({ id: t.id })
  return { expired: deleted.length + reduced.length }
}

/** Whether a confirmation about one of `requestIds`, for the same responsible, was delivered in the last day. */
export async function confirmationDeliveredRecently(
  db: Database,
  q: { associationId: string; sub: string; requestIds: readonly string[] }
) {
  if (!q.requestIds.length) return false
  const field = (name: string) => sql`${t.mail} #>> ${`{accessConfirmation,${name}}`}::text[]`
  const [notified] = await db
    .select({ id: t.id })
    .from(t)
    .where(
      and(
        gte(t.sentAt, sql`now() - ${seconds(DUPLICATE_WINDOW_HOURS * 3600)}`),
        sql`${t.mail}->>'text' = 'Delivered'`,
        sql`${field("associationId")} = ${q.associationId}`,
        sql`${field("sub")} = ${q.sub}`,
        inArray(field("requestId"), [...q.requestIds])
      )
    )
    .limit(1)
  return !!notified
}
