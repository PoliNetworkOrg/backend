import type { ObservedCall } from "@/telemetry"

/**
 * The integration point for call telemetry. The process acquires one {@link Telemetry} at startup (src/server.ts
 * starts the implementation in src/telemetry), registers it here for module-level callers, and calls its `shutdown`
 * once, after the runtime is disposed and before Redis and the database close. The tRPC middleware records calls
 * through src/telemetry directly; this interface is for process code that should not depend on it.
 */

/** One server attempt of a procedure. Finite values only; no identifiers (they belong in traces, not metric labels). */
export type CallObservation = Readonly<ObservedCall>

export type Telemetry = {
  readonly observeCall: (call: CallObservation) => void
  /** Flushes what is buffered, within the time the signal allows; must not throw. */
  readonly shutdown: (signal: AbortSignal) => Promise<void>
}

/** Records nothing: tests, and the process until an implementation is wired. */
export const noopTelemetry: Telemetry = {
  observeCall: () => {},
  shutdown: async () => {},
}

let current: Telemetry = noopTelemetry

/** The registered telemetry, or the no-op one. */
export function telemetry(): Telemetry {
  return current
}

/** Registers the process telemetry. Returns the function that unregisters it. */
export function registerTelemetry(value: Telemetry): () => void {
  current = value
  return () => {
    if (current === value) current = noopTelemetry
  }
}
