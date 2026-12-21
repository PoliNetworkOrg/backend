import type { FailurePolicy } from "./process"

/**
 * The stop sequence's fixed budget (src/server.ts). It fits Kubernetes' default termination grace period of 30 s,
 * which the deployment keeps, with TCP probes: no readiness delay (a TCP probe does not see readiness), then requests
 * and running jobs drain for 15 s, what is still open is aborted, everything is released, and past 25 s the process exits
 * with code 124, before the kubelet's SIGKILL.
 */
export const STOP_BUDGET = {
  /** Readiness is withdrawn this long before the server stops accepting requests. */
  readinessDelayMs: 0,
  /** How long a stop waits for requests and running jobs before aborting them. */
  drainMs: 15_000,
  /** After the abort, how long the aborted work gets to settle. */
  abortGraceMs: 2_000,
  /** What the stop needs after draining: closing sockets, the runtime, telemetry, Redis and the database. */
  releaseReserveMs: 8_000,
  /** The whole stop sequence; past it the process exits with what is still open (exit code 124). */
  timeoutMs: 25_000,
} as const

/** Kubernetes' default `terminationGracePeriodSeconds`, in milliseconds: the deployment does not change it. */
export const GRACE_PERIOD_MS = 30_000

/**
 * Errors nobody handled: an uncaught exception stops the process after bounded cleanup (exit code 70) and Kubernetes
 * restarts it; an unexpected unhandled rejection is only logged (cancellations always are).
 */
export const FAILURE_POLICY: FailurePolicy = { uncaughtException: "exit", unhandledRejection: "log" }
