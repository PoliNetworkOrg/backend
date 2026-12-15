/**
 * The integration point for call telemetry (assignment A8 builds the implementation). The process acquires one
 * {@link Telemetry} at startup, registers it here for module-level callers such as tRPC middleware, and calls its
 * `shutdown` once, after the runtime is disposed and before Redis and the database close.
 */

/** One server attempt of a procedure. Finite values only; no identifiers (they belong in traces, not metric labels). */
export type CallObservation = {
  readonly procedure: string
  readonly caller: string
  readonly outcome: string
  readonly durationMs: number
  readonly variant?: string
}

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
