import * as Cause from "effect/Cause"
import * as Exit from "effect/Exit"
import type * as ManagedRuntime from "effect/ManagedRuntime"
import type { AssociationDeliveryMode } from "@/associations/delivery/mode"
import type { DrainResult } from "@/associations/delivery/model"
import type { DeliveryQueue } from "@/associations/delivery/operator"
import { AssociationDelivery } from "@/associations/delivery/service"
import { recordDeliveryUnknownOutcomes, recordJobAge } from "@/telemetry"
import { summarizeError } from "./failure"
import type { ProcessLog } from "./lifecycle"

/**
 * The cron boundary of association mail delivery. The service itself, `AssociationDelivery`, is the one in
 * src/associations/delivery/service.ts; this module only runs it on the process runtime in the configured mode.
 */
export { ASSOCIATION_DELIVERY_MODES, type AssociationDeliveryMode } from "@/associations/delivery/mode"
export { AssociationDelivery, type DrainResult }

export type AssociationDeliveryRuntime = ManagedRuntime.ManagedRuntime<AssociationDelivery, unknown>

/**
 * One run of the `association-mail` cron job, in the mode `ASSOCIATION_DELIVERY_MODE` chose at startup. Never throws.
 * - `legacy`: the legacy outbox claims and sends.
 * - `paused`: the legacy outbox only runs the retention; nothing is claimed or sent.
 * The retention (`Sql.housekeeping` and `Sql.sweepExpiredDispatches`) runs in every mode, once a run: in the legacy
 * outbox for `legacy` and `paused`, in `drain()` for `effect`.
 * - `effect`: `AssociationDelivery.drain()` on the process runtime, and nothing else: the legacy outbox is not called.
 *   The signal (shutdown, after the drain deadline) interrupts the drain, which leaves every claimed row fenced.
 *
 * In every mode the run first reads the queue for the worker's gauges: `pn_job_oldest_age_seconds{queue=
 * "association_mail"}` and `pn_delivery_unknown_outcomes`. Counts and ages only.
 */
export function associationDeliveryJob(options: {
  readonly mode: AssociationDeliveryMode
  /** The legacy outbox, `deliverAssociationMail(mode)` in `@/associations`. */
  readonly legacy: (mode: "legacy" | "paused") => Promise<unknown>
  /** The process runtime; only `effect` mode reads it. */
  readonly runtime: () => AssociationDeliveryRuntime | null
  /** The queue's state, `associationDeliveryQueue` in `@/associations`. */
  readonly queue?: () => Promise<DeliveryQueue>
  readonly log: ProcessLog
}): (signal: AbortSignal) => Promise<void> {
  const { mode, log } = options
  return async (signal) => {
    if (options.queue)
      try {
        const queue = await options.queue()
        recordJobAge("association_mail", queue.oldestDueMs)
        recordDeliveryUnknownOutcomes(queue.unknown)
      } catch (error) {
        log.warn({ mode, error: summarizeError(error) }, "[CRON] association mail queue not measured")
      }
    if (mode !== "effect") {
      try {
        await options.legacy(mode)
      } catch (error) {
        log.error({ err: error, mode }, "[CRON] Association mail outbox")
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
      const counts = countsOf(exit.value)
      if (counts.errors > 0) log.warn({ mode, ...counts }, "[CRON] association mail drained with errors")
      else if (Object.values(counts).some((n) => n > 0))
        log.info({ mode, ...counts }, "[CRON] association mail drained")
      return
    }
    if (Cause.hasInterruptsOnly(exit.cause)) {
      log.warn({ mode }, "[CRON] association mail drain interrupted")
      return
    }
    // The drain counts its known failures: only a defect gets here.
    log.error({ mode, error: summarizeError(Cause.squash(exit.cause)) }, "[CRON] association mail drain defect")
  }
}

const COUNTS = [
  "claimed",
  "delivered",
  "retried",
  "undeliverable",
  "unknown",
  "skipped",
  "paused",
  "stale",
  "recovered",
  "expired",
  "errors",
] as const satisfies readonly (keyof DrainResult)[]

/** Only the known counters, as finite non-negative integers. */
function countsOf(result: DrainResult): DrainResult {
  const count = (n: unknown) => (typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : 0)
  return Object.fromEntries(COUNTS.map((key) => [key, count(result[key])])) as DrainResult
}
