import type { QueuedMail } from "../mail-secret"
import type { Mail } from "../service"

/**
 * A row this worker claimed: `attemptId` is new at every claim, `lease` is the `next_attempt` the claim wrote. Every
 * write before the dispatch marker is fenced by all of them, the state `leased` and an unexpired lease: a merge that
 * moves `next_attempt`, or another worker's claim, makes the fence fail and this worker stop.
 */
export type Claim = {
  readonly id: string
  readonly attemptId: string
  readonly attempts: number
  readonly lease: Date
  readonly mail: QueuedMail
}

/**
 * A dispatched attempt. After the marker only the attempt that dispatched can say what the provider answered, so its
 * writes are fenced by the id, the attempt id and number, the state `dispatching` (or `unknown`, for an answer that came
 * late) and no operator resolution yet. Not by the lease: a merge may move it, but cannot undo a send.
 */
export type Dispatch = { readonly id: string; readonly attemptId: string; readonly attempts: number }

export type ClaimResult =
  | { readonly _tag: "Empty" }
  /** Out of attempts: closed as undeliverable in the claim's transaction, without sending. */
  | { readonly _tag: "Exhausted"; readonly id: string }
  | { readonly _tag: "Claimed"; readonly claim: Claim }

/** What the checks made just before dispatch decided. Skips and pauses are normal outcomes, not errors. */
export type RecipientDecision =
  | { readonly _tag: "Deliver"; readonly mail: Mail }
  /** No longer to be sent: an invitation revoked or expired, a recipient no longer representing, a duplicate... */
  | { readonly _tag: "Skip"; readonly reason: SkipReason }
  /** The association is suspended: tried again later without consuming the attempt. */
  | { readonly _tag: "Pause" }

export type SkipReason = "invitation" | "recipient" | "accessConfirmation" | "duplicate" | "eventInvite"

/**
 * What the provider answered, `reason` a short code (`graph:404`, `smtp:EENVELOPE`, `abort`), never a message.
 * - `Accepted`: it took the email.
 * - `Rejected`: it certainly did not take it (a 4xx answer, a connection never made): retrying cannot duplicate it.
 * - `Ambiguous`: anything else after the request may have left (a 5xx, a lost answer, an abort): the outcome is unknown.
 */
export type ProviderOutcome =
  | { readonly _tag: "Accepted" }
  | { readonly _tag: "Rejected"; readonly reason: string }
  | { readonly _tag: "Ambiguous"; readonly reason: string }

/** What a definite rejection did to the row. */
export type RetryResult = "retried" | "undeliverable" | "stale"

/**
 * What one drain did, as counts only: no ids, addresses or contents.
 * - `claimed`: rows claimed for an attempt (`undeliverable` ones closed at the claim are not).
 * - `delivered`: accepted by the provider and recorded.
 * - `retried`: back to `pending` after a definite failure (before the dispatch, or a rejection), with backoff.
 * - `undeliverable`: closed out of attempts.
 * - `unknown`: dispatched without a known outcome, set aside for an operator; never sent again automatically.
 * - `skipped`: closed as `canceled`: no longer to be sent.
 * - `paused`: deferred without consuming the attempt (suspended association).
 * - `stale`: the fence failed (another worker, a merge or an expired lease): this worker stopped and sent nothing.
 * - `recovered`: dispatches whose lease expired (a process that died) moved to `unknown` by the sweep.
 * - `expired`: unknown outcomes reduced to their reconciliation record, or deleted, at their fixed expiry.
 * - `errors`: database failures. A failed claim ends the drain; a failed row write leaves the row to its lease.
 */
export type DrainResult = {
  readonly claimed: number
  readonly delivered: number
  readonly retried: number
  readonly undeliverable: number
  readonly unknown: number
  readonly skipped: number
  readonly paused: number
  readonly stale: number
  readonly recovered: number
  readonly expired: number
  readonly errors: number
}

export const emptyDrainResult: DrainResult = {
  claimed: 0,
  delivered: 0,
  retried: 0,
  undeliverable: 0,
  unknown: 0,
  skipped: 0,
  paused: 0,
  stale: 0,
  recovered: 0,
  expired: 0,
  errors: 0,
}
