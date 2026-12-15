import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import type * as ManagedRuntime from "effect/ManagedRuntime"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { summarizeError } from "./failure"
import type { ProcessLog } from "./lifecycle"
import type { AssociationDeliveryMode } from "./modes"

export { ASSOCIATION_DELIVERY_MODES, type AssociationDeliveryMode } from "./modes"

/** What one drain did, in counts only: no recipient, address, link or provider message. */
export type DrainResult = {
  /** Rows claimed (each claim counts as an attempt). */
  readonly claimed: number
  /** Confirmed by the provider. */
  readonly delivered: number
  /** Refused for certain by the provider, with a later attempt scheduled. */
  readonly retried: number
  /** Closed without a later attempt: undeliverable, out of attempts. */
  readonly failed: number
  /** Closed or postponed without sending, by design: a revoked invitation, a paused event, a merged account. */
  readonly skipped: number
  /** Sent or possibly sent without a recorded outcome: held for an operator, never sent again automatically. */
  readonly unknown: number
}

export const emptyDrain: DrainResult = { claimed: 0, delivered: 0, retried: 0, failed: 0, skipped: 0, unknown: 0 }

/** A drain that could not run. `code` is a fixed snake_case identifier: safe to log and to count. */
export class AssociationDeliveryError extends Schema.TaggedError<AssociationDeliveryError>()(
  "AssociationDeliveryError",
  { code: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_]{0,63}$/)) }
) {}

/**
 * Drains the association mail outbox once: at most a bounded number of claims, one at a time. Interruption (shutdown,
 * the cron deadline) must leave every claimed row fenced and recoverable; the implementation catches its known failures
 * and maps them to an {@link AssociationDeliveryError}, and lets defects through.
 */
export class AssociationDelivery extends Context.Service<
  AssociationDelivery,
  { readonly drain: () => Effect.Effect<DrainResult, AssociationDeliveryError> }
>()("backend/associations/AssociationDelivery") {
  /**
   * Fails the runtime's startup: `ASSOCIATION_DELIVERY_MODE=effect` before the live layer is wired keeps the process from
   * becoming ready, instead of quietly sending nothing.
   */
  static readonly layerUnavailable = Layer.effect(
    AssociationDelivery,
    Effect.fail(new AssociationDeliveryError({ code: "live_layer_missing" }))
  )

  /**
   * A stand-in for tests: drains `pending()` fake rows through `send`, one at a time. A send that never settles models a
   * provider that ignores the abort signal.
   */
  static layerFake(fake: {
    readonly pending: () => number
    readonly send: (row: number, signal: AbortSignal) => Promise<"delivered" | "retried" | "failed" | "skipped">
  }) {
    return Layer.succeed(
      AssociationDelivery,
      AssociationDelivery.of({
        drain: Effect.fn("AssociationDelivery.drain")(function* () {
          const counts = { ...emptyDrain }
          for (let row = 0, rows = fake.pending(); row < rows; row++) {
            counts.claimed++
            const outcome = yield* Effect.tryPromise({
              try: (signal) => fake.send(row, signal),
              catch: () => new AssociationDeliveryError({ code: "provider_unavailable" }),
            })
            counts[outcome]++
          }
          return counts
        }),
      })
    )
  }
}

export type AssociationDeliveryRuntime = ManagedRuntime.ManagedRuntime<AssociationDelivery, unknown>

/**
 * The cron boundary: runs one drain in the configured mode and logs its outcome. Never throws. In `effect` mode the
 * signal (shutdown, after the drain deadline) interrupts the drain.
 */
export function associationDeliveryJob(options: {
  readonly mode: AssociationDeliveryMode
  /** Today's path, `deliverAssociationMail()`. */
  readonly legacy: () => Promise<unknown>
  /** The process runtime; only `effect` mode reads it. */
  readonly runtime: () => AssociationDeliveryRuntime | null
  readonly log: ProcessLog
}): (signal: AbortSignal) => Promise<void> {
  const { mode, log } = options
  return async (signal) => {
    if (mode === "paused") return
    if (mode === "legacy") {
      try {
        await options.legacy()
      } catch (error) {
        log.error({ err: error }, "[CRON] Association mail outbox")
      }
      return
    }
    const runtime = options.runtime()
    if (!runtime) {
      log.error({ mode }, "[CRON] association mail: the runtime is not running")
      return
    }
    const exit = await runtime.runPromiseExit(
      AssociationDelivery.use((delivery) => delivery.drain()),
      { signal }
    )
    if (Exit.isSuccess(exit)) {
      if (exit.value.claimed > 0) log.info({ mode, ...countsOf(exit.value) }, "[CRON] association mail drained")
      return
    }
    if (Cause.hasInterruptsOnly(exit.cause)) {
      log.warn({ mode }, "[CRON] association mail drain interrupted")
      return
    }
    const failure = Cause.findErrorOption(exit.cause)
    if (Option.isSome(failure) && failure.value instanceof AssociationDeliveryError)
      log.error({ mode, code: failure.value.code }, "[CRON] association mail drain failed")
    else log.error({ mode, error: summarizeError(Cause.squash(exit.cause)) }, "[CRON] association mail drain defect")
  }
}

/** Only the known counters, as finite non-negative integers. */
function countsOf(result: DrainResult): DrainResult {
  const count = (n: unknown) => (typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : 0)
  return {
    claimed: count(result.claimed),
    delivered: count(result.delivered),
    retried: count(result.retried),
    failed: count(result.failed),
    skipped: count(result.skipped),
    unknown: count(result.unknown),
  }
}
