import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { AssociationMailStaleClaim, AssociationMailStoreError } from "@/associations/delivery/errors"
import type { Claim, ClaimResult, Dispatch } from "@/associations/delivery/model"
import {
  DUPLICATE_WINDOW_HOURS,
  LEASE_SECONDS,
  MAX_ATTEMPTS,
  RETENTION_DAYS,
  retryDelaySeconds,
  scrub,
  UNKNOWN_EXPIRY_DAYS,
  UNKNOWN_RESEND_DAYS,
} from "@/associations/delivery/policy"
import { AssociationMailRepository, type AssociationMailRepositoryShape } from "@/associations/delivery/repository"
import type { QueuedMail } from "@/associations/mail-secret"
import type { AssociationMailResolution, AssociationMailState } from "@/db/schema/web/association-portal"

/**
 * The outbox table in memory, with the semantics of `src/associations/delivery/sql.ts`: the same fences, the database
 * clock replaced by Effect's `Clock` (a `TestClock` in tests). A JavaScript step never interleaves with another, so each
 * statement is atomic, as a row lock makes it in PostgreSQL. `before` runs ahead of each statement, for barriers and
 * failures.
 */
export type MemoryRow = {
  id: string
  mail: QueuedMail
  attempts: number
  nextAttempt: number
  sentAt: number | null
  state: AssociationMailState
  attemptId: string | null
  dispatchedAt: number | null
  resolution: AssociationMailResolution | null
  resolvedAt: number | null
}
type Operation = AssociationMailStoreError["operation"]

const DAY = 86_400_000
const reconciliation = (id: string): QueuedMail => ({ id, to: "", subject: "", text: "Unknown" })

export function memoryRepository() {
  const rows = new Map<string, MemoryRow>()
  let attemptIds = 0
  /** Runs before each statement: return an effect that fails to make the statement fail. */
  let before: (operation: Operation, id?: string) => Effect.Effect<void, AssociationMailStoreError> = () => Effect.void
  const statement = <A>(operation: Operation, id: string | undefined, body: (now: number) => A) =>
    Effect.gen(function* () {
      yield* before(operation, id)
      return body(yield* Clock.currentTimeMillis)
    })
  const stale = (mailId: string, step: AssociationMailStaleClaim["step"]) =>
    Effect.fail(new AssociationMailStaleClaim({ mailId, step }))
  const claimFence = (c: Claim, now: number) => {
    const r = rows.get(c.id)
    return r &&
      r.attemptId === c.attemptId &&
      r.attempts === c.attempts &&
      r.state === "leased" &&
      r.nextAttempt === c.lease.getTime() &&
      r.nextAttempt > now
      ? r
      : undefined
  }
  const dispatchFence = (d: Dispatch) => {
    const r = rows.get(d.id)
    return r &&
      r.attemptId === d.attemptId &&
      r.attempts === d.attempts &&
      (r.state === "dispatching" || (r.state === "unknown" && r.resolution === null))
      ? r
      : undefined
  }
  const close = (r: MemoryRow, state: "delivered" | "canceled" | "undeliverable", text: string, now: number) =>
    Object.assign(r, { state, sentAt: now, mail: scrub(r.mail, text) })
  const retry = (r: MemoryRow, attempts: number, now: number) => {
    if (attempts >= MAX_ATTEMPTS) {
      close(r, "undeliverable", "Undeliverable", now)
      return "undeliverable" as const
    }
    Object.assign(r, { state: "pending", nextAttempt: now + retryDelaySeconds(attempts) * 1000 })
    return "retried" as const
  }

  const shape: AssociationMailRepositoryShape = {
    claimNext: statement("claim", undefined, (now): ClaimResult => {
      const due = [...rows.values()]
        .filter((r) => r.sentAt === null && r.nextAttempt <= now && (r.state === "pending" || r.state === "leased"))
        .sort((a, b) => a.nextAttempt - b.nextAttempt || (a.id < b.id ? -1 : 1))[0]
      if (!due) return { _tag: "Empty" }
      if (due.attempts >= MAX_ATTEMPTS) {
        close(due, "undeliverable", "Undeliverable", now)
        return { _tag: "Exhausted", id: due.id }
      }
      const attemptId = `attempt-${++attemptIds}`
      Object.assign(due, {
        state: "leased",
        attemptId,
        attempts: due.attempts + 1,
        nextAttempt: now + LEASE_SECONDS * 1000,
        dispatchedAt: null,
      })
      return {
        _tag: "Claimed",
        claim: { id: due.id, attemptId, attempts: due.attempts, lease: new Date(due.nextAttempt), mail: due.mail },
      }
    }),
    skip: (c) =>
      statement("skip", c.id, (now) => {
        const r = claimFence(c, now)
        if (r) close(r, "canceled", "Canceled", now)
        return r
      }).pipe(Effect.flatMap((r) => (r ? Effect.void : stale(c.id, "skip")))),
    pause: (c) =>
      statement("pause", c.id, (now) => {
        const r = claimFence(c, now)
        if (r) Object.assign(r, { state: "pending", attempts: c.attempts - 1 })
        return r
      }).pipe(Effect.flatMap((r) => (r ? Effect.void : stale(c.id, "pause")))),
    retryClaim: (c) =>
      statement("retry", c.id, (now) => {
        const r = claimFence(c, now)
        return r ? retry(r, c.attempts, now) : undefined
      }).pipe(Effect.flatMap((result) => (result ? Effect.succeed(result) : stale(c.id, "retry")))),
    markDispatching: (c) =>
      statement("dispatch", c.id, (now) => {
        const r = claimFence(c, now)
        if (r) Object.assign(r, { state: "dispatching", dispatchedAt: now, nextAttempt: now + LEASE_SECONDS * 1000 })
        return r
      }).pipe(
        Effect.flatMap((r) =>
          r ? Effect.succeed({ id: c.id, attemptId: c.attemptId, attempts: c.attempts }) : stale(c.id, "dispatch")
        )
      ),
    recordAccepted: (d) =>
      statement("record", d.id, (now) => {
        const r = dispatchFence(d)
        if (r) close(r, "delivered", "Delivered", now)
        return r
      }).pipe(Effect.flatMap((r) => (r ? Effect.void : stale(d.id, "record")))),
    recordRejected: (d) =>
      statement("record", d.id, (now) => {
        const r = dispatchFence(d)
        return r ? retry(r, d.attempts, now) : undefined
      }).pipe(Effect.flatMap((result) => (result ? Effect.succeed(result) : stale(d.id, "record")))),
    recordUnknown: (d) =>
      statement("record", d.id, () => {
        const r = rows.get(d.id)
        if (!r || r.attemptId !== d.attemptId || r.attempts !== d.attempts || r.state !== "dispatching")
          return undefined
        return Object.assign(r, { state: "unknown", resolution: null, resolvedAt: null })
      }).pipe(Effect.flatMap((r) => (r ? Effect.void : stale(d.id, "record")))),
    sweepExpiredDispatches: statement("sweep", undefined, (now) => {
      let n = 0
      for (const r of rows.values())
        if (r.state === "dispatching" && r.nextAttempt <= now) {
          Object.assign(r, { state: "unknown", resolution: null, resolvedAt: null })
          n++
        }
      return n
    }),
    housekeeping: statement("housekeeping", undefined, (now) => {
      let expired = 0
      for (const r of [...rows.values()]) {
        if (r.sentAt !== null && r.sentAt <= now - RETENTION_DAYS * DAY) rows.delete(r.id)
        else if (
          r.state === "unknown" &&
          r.dispatchedAt !== null &&
          r.dispatchedAt <= now - UNKNOWN_EXPIRY_DAYS * DAY
        ) {
          rows.delete(r.id)
          expired++
        } else if (
          r.state === "unknown" &&
          r.dispatchedAt !== null &&
          r.dispatchedAt <= now - UNKNOWN_RESEND_DAYS * DAY &&
          JSON.stringify(r.mail) !== JSON.stringify(reconciliation(r.id))
        ) {
          r.mail = reconciliation(r.id)
          expired++
        }
      }
      return { expired }
    }),
    confirmationDeliveredRecently: (q) =>
      statement("duplicateCheck", undefined, (now) =>
        [...rows.values()].some(
          (r) =>
            r.sentAt !== null &&
            r.sentAt >= now - DUPLICATE_WINDOW_HOURS * 3_600_000 &&
            r.mail.text === "Delivered" &&
            r.mail.accessConfirmation?.associationId === q.associationId &&
            r.mail.accessConfirmation.sub === q.sub &&
            q.requestIds.includes(r.mail.accessConfirmation.requestId)
        )
      ),
  }

  return {
    rows,
    shape,
    layer: Layer.succeed(AssociationMailRepository, shape),
    /** Adds a pending row due now, or as given. */
    insert: (mail: QueuedMail, row: Partial<MemoryRow> = {}) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        rows.set(mail.id, {
          id: mail.id,
          mail,
          attempts: 0,
          nextAttempt: now,
          sentAt: null,
          state: "pending",
          attemptId: null,
          dispatchedAt: null,
          resolution: null,
          resolvedAt: null,
          ...row,
        })
      }),
    before: (hook: typeof before) => {
      before = hook
    },
  }
}

export const storeError = (operation: Operation) => new AssociationMailStoreError({ operation, code: "57P01" })
