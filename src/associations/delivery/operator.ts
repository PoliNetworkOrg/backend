import { and, asc, desc, eq, isNotNull, isNull, sql } from "drizzle-orm"
import { type AssociationMailResolution, associationMail as t } from "@/db/schema/web/association-portal"
import { MAX_ATTEMPTS, UNKNOWN_RESEND_DAYS } from "./policy"
import { type Database, reconciliationRecord, scrubbed } from "./sql"

/**
 * What an operator sees of the delivery and how they settle an unknown outcome. Never an address, a subject or a mail:
 * the mail's id names its Message-ID (`<association-{id}@polinetwork.org>`), which the provider's message trace finds.
 */
export type DeliveryOverview = {
  /** Open rows by state. */
  open: { pending: number; leased: number; dispatching: number; unknown: number }
  /** Seconds since the oldest unknown outcome was dispatched. */
  oldestUnknownSeconds: number | null
  /** Unknown outcomes, oldest first (at most 100). `resendable` while the mail is still kept for a resend. */
  unknown: {
    id: string
    attemptId: string | null
    attempts: number
    dispatchedAt: Date
    ageSeconds: number
    resendable: boolean
  }[]
  /** The latest operator decisions still on record (at most 100). */
  resolved: {
    id: string
    attemptId: string | null
    state: string
    resolution: AssociationMailResolution
    resolvedAt: Date
  }[]
}

export type ResolveInput = {
  id: string
  /** The attempt the operator checked, as the overview showed it: a later attempt is not theirs to settle. */
  attemptId: string
  resolution: AssociationMailResolution
  /** Send it again: only after confirming it was not delivered, while the mail is kept. */
  resend: boolean
  /** The operator's IdP subject. */
  by: string
}
type Snapshot = { state: string; attempts: number; resolution: AssociationMailResolution | null }
export type ResolveResult =
  | { ok: true; before: Snapshot; after: Snapshot }
  | { ok: false; reason: "not_found" | "stale" | "not_resendable" }

export type DeliveryOperator = {
  overview(): Promise<DeliveryOverview>
  resolve(input: ResolveInput): Promise<ResolveResult>
}

const resendable = sql<boolean>`(${t.mail} <> ${reconciliationRecord} AND ${t.dispatchedAt} > now() - ${`${UNKNOWN_RESEND_DAYS} days`}::interval)`

export function createDeliveryOperator(db: Database): DeliveryOperator {
  return {
    async overview() {
      const counts = await db
        .select({ state: t.state, n: sql<number>`count(*)::int` })
        .from(t)
        .where(isNull(t.sentAt))
        .groupBy(t.state)
      const open = { pending: 0, leased: 0, dispatching: 0, unknown: 0 }
      for (const { state, n } of counts) if (state in open) open[state as keyof typeof open] = n
      const unknown = await db
        .select({
          id: t.id,
          attemptId: t.attemptId,
          attempts: t.attempts,
          dispatchedAt: sql<Date>`${t.dispatchedAt}`.mapWith(t.dispatchedAt),
          ageSeconds: sql<number>`floor(extract(epoch FROM now() - ${t.dispatchedAt}))::int`,
          resendable,
        })
        .from(t)
        .where(eq(t.state, "unknown"))
        .orderBy(asc(t.dispatchedAt), asc(t.id))
        .limit(100)
      const resolved = await db
        .select({
          id: t.id,
          attemptId: t.attemptId,
          state: t.state,
          resolution: sql<AssociationMailResolution>`${t.resolution}`,
          resolvedAt: sql<Date>`${t.resolvedAt}`.mapWith(t.resolvedAt),
        })
        .from(t)
        .where(isNotNull(t.resolution))
        .orderBy(desc(t.resolvedAt), asc(t.id))
        .limit(100)
      return { open, oldestUnknownSeconds: unknown[0]?.ageSeconds ?? null, unknown, resolved }
    },

    /**
     * Settles one unknown outcome, under its row lock: `delivered` closes it as delivered; `not_delivered` closes it as
     * undeliverable or, with `resend`, makes it due again with at least one attempt left. The next claim checks the
     * invitation, the recipient and the association afresh before anything is sent.
     */
    resolve: (input) =>
      db.transaction(async (tx): Promise<ResolveResult> => {
        const [row] = await tx
          .select({
            state: t.state,
            attemptId: t.attemptId,
            attempts: t.attempts,
            resolution: t.resolution,
            resendable,
          })
          .from(t)
          .where(eq(t.id, input.id))
          .for("update")
        if (!row) return { ok: false, reason: "not_found" }
        if (row.state !== "unknown" || row.attemptId !== input.attemptId || row.resolution !== null)
          return { ok: false, reason: "stale" }
        if (input.resend && (input.resolution !== "not_delivered" || !row.resendable))
          return { ok: false, reason: "not_resendable" }
        const decision = { resolution: input.resolution, resolvedAt: sql`now()`, resolvedBySub: input.by }
        const next =
          input.resolution === "delivered"
            ? { state: "delivered" as const, sentAt: sql`now()`, mail: scrubbed("Delivered") }
            : input.resend
              ? {
                  state: "pending" as const,
                  nextAttempt: sql`now()`,
                  attempts: sql`least(${t.attempts}, ${MAX_ATTEMPTS - 1})`,
                }
              : { state: "undeliverable" as const, sentAt: sql`now()`, mail: scrubbed("Undeliverable") }
        const [after] = await tx
          .update(t)
          .set({ ...next, ...decision })
          .where(
            and(eq(t.id, input.id), eq(t.attemptId, input.attemptId), eq(t.state, "unknown"), isNull(t.resolution))
          )
          .returning({ state: t.state, attempts: t.attempts, resolution: t.resolution })
        if (!after) return { ok: false, reason: "stale" }
        return { ok: true, before: { state: row.state, attempts: row.attempts, resolution: null }, after }
      }),
  }
}

/**
 * The queue as the worker's gauges show it, counts and ages only: how long the oldest due mail has waited to be claimed
 * (`null`: none is due), and how many outcomes are unknown and wait for an operator. One statement over the open rows'
 * index.
 */
export type DeliveryQueue = { oldestDueMs: number | null; unknown: number }

export async function readDeliveryQueue(db: Database): Promise<DeliveryQueue> {
  const [row] = await db
    .select({
      oldestDueMs: sql<number | null>`(extract(epoch FROM now() - min(${t.nextAttempt}) FILTER (
        WHERE ${t.state} IN ('pending', 'leased') AND ${t.nextAttempt} <= now())) * 1000)::float8`,
      unknown: sql<number>`(count(*) FILTER (WHERE ${t.state} = 'unknown'))::int`,
    })
    .from(t)
    .where(isNull(t.sentAt))
  return { oldestDueMs: row?.oldestDueMs ?? null, unknown: row?.unknown ?? 0 }
}

/** Without a database (tests, previews): nothing to see, nothing to settle. */
export const emptyDeliveryOperator: DeliveryOperator = {
  overview: async () => ({
    open: { pending: 0, leased: 0, dispatching: 0, unknown: 0 },
    oldestUnknownSeconds: null,
    unknown: [],
    resolved: [],
  }),
  resolve: async () => ({ ok: false, reason: "not_found" }),
}
