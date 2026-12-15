import { classifyRejection, summarizeError } from "./failure"
import type { ProcessHandle, ProcessLog } from "./lifecycle"

/** How the process answers errors nobody handled (`UNCAUGHT_EXCEPTION_POLICY`, `UNHANDLED_REJECTION_POLICY`). */
export type FailurePolicy = {
  /** `exit` (default): withdraw readiness, run the stop sequence within the fatal budget, exit 70. `log`: log only. */
  readonly uncaughtException: "exit" | "log"
  /** Applies to unexpected rejections; cancellations are always logged and survived. */
  readonly unhandledRejection: "exit" | "log"
}

type ProcessEvents = Pick<NodeJS.Process, "on" | "off">

/**
 * Connects the process to its lifecycle: SIGTERM and SIGINT stop it (repeats are harmless), errors nobody handled are
 * logged as sanitized events and handled per `policy`, and the exit code is passed to `exit` once stopped.
 * Returns the function that removes the handlers.
 */
export function installProcessHandlers(
  handle: ProcessHandle,
  options: {
    readonly log: ProcessLog
    readonly policy: FailurePolicy
    readonly exit: (code: number) => void
    readonly process?: ProcessEvents
  }
): () => void {
  const { log, policy } = options
  const target = options.process ?? process

  const onSignal = (signal: NodeJS.Signals) => {
    void handle.stop({ kind: "signal", signal })
  }
  const onUncaught = (error: unknown) => {
    const summary = summarizeError(error)
    log.error(
      { event: "process.uncaught_exception", policy: policy.uncaughtException, error: summary },
      "[PROCESS] uncaught exception"
    )
    if (policy.uncaughtException === "exit")
      void handle.stop({ kind: "fatal", origin: "uncaughtException", error: summary })
  }
  const onRejection = (reason: unknown) => {
    const summary = summarizeError(reason)
    const kind = classifyRejection(reason)
    if (kind === "cancellation") {
      log.warn({ event: "process.unhandled_rejection", kind, error: summary }, "[PROCESS] unhandled cancellation")
      return
    }
    log.error(
      { event: "process.unhandled_rejection", kind, policy: policy.unhandledRejection, error: summary },
      "[PROCESS] unhandled rejection"
    )
    if (policy.unhandledRejection === "exit")
      void handle.stop({ kind: "fatal", origin: "unhandledRejection", error: summary })
  }

  target.on("SIGTERM", onSignal)
  target.on("SIGINT", onSignal)
  target.on("uncaughtException", onUncaught)
  target.on("unhandledRejection", onRejection)
  void handle.exited.then(options.exit)

  return () => {
    target.off("SIGTERM", onSignal)
    target.off("SIGINT", onSignal)
    target.off("uncaughtException", onUncaught)
    target.off("unhandledRejection", onRejection)
  }
}
