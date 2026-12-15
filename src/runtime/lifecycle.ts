import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import { type ErrorSummary, summarizeError } from "./failure"
import type { OpenWork } from "./work"

/** The part of the pino logger the process boundary uses; tests pass a recorder. */
export type ProcessLog = {
  info(details: object, message: string): void
  warn(details: object, message: string): void
  error(details: object, message: string): void
}

/** Exit status of the server process, for the deployment and the logs. */
export const ExitCode = {
  /** Stopped on request. Work aborted at the drain deadline is in the log. */
  Stopped: 0,
  /** Startup failed after releasing what it had acquired. Nothing was scheduled or served. */
  StartupFailed: 1,
  /** An uncaught error stopped the process after bounded cleanup. */
  Fatal: 70,
  /** Cleanup outlasted its budget: the process exits with the work it lists still open. */
  Forced: 124,
} as const

/** `starting` → `ready` → `stopping` → `stopped`, or `starting` → `failed`. Only `ready` passes the readiness check. */
export type Phase = "starting" | "ready" | "stopping" | "stopped" | "failed"

export type StopReason =
  | { readonly kind: "signal"; readonly signal: string }
  | {
      readonly kind: "fatal"
      readonly origin: "uncaughtException" | "unhandledRejection"
      readonly error: ErrorSummary
    }

/** A resource the process could not acquire. Only the sanitized summary of the cause is kept. */
export class StartupError extends Schema.TaggedError<StartupError>()("StartupError", {
  resource: Schema.String,
  errorClass: Schema.String,
  code: Schema.optional(Schema.String),
  message: Schema.optional(Schema.String),
}) {}

type Busy = { readonly stage: "acquiring" | "releasing"; readonly since: number }

/** Where resources report themselves: the process log, and what is being acquired or released right now. */
export class Resources extends Context.Service<
  Resources,
  { readonly log: ProcessLog; readonly busy: Map<string, Busy>; readonly now: () => number }
>()("backend/runtime/Resources") {
  static make(log: ProcessLog, now: () => number = Date.now) {
    return Resources.of({ log, busy: new Map(), now })
  }
}

export type ResourceSpec<A> = {
  readonly name: string
  /** Creates the resource. The signal aborts when a stop arrives first; what is already created is released. */
  readonly acquire: (signal: AbortSignal) => A | PromiseLike<A>
  /** Releases it once, when the process stops or a later resource fails to start. */
  readonly release?: (value: A, signal: AbortSignal) => unknown
  /** A release with its own steps and deadlines, in place of `release`. */
  readonly releaseEffect?: (value: A) => Effect.Effect<unknown>
  /** How long the process waits for `release` before it moves on, recording it as left open. */
  readonly releaseTimeout?: Duration.Input
}

const DEFAULT_RELEASE_TIMEOUT: Duration.Input = "5 seconds"

/**
 * Acquires a resource for the rest of the process, with its one finalizer. Resources are released in the reverse order
 * of acquisition; a release that fails or outlasts its timeout is logged and does not block the ones after it.
 */
export const resource = <A>(spec: ResourceSpec<A>): Effect.Effect<A, StartupError, Scope.Scope | Resources> =>
  Effect.gen(function* () {
    const { log, busy, now } = yield* Resources
    const value = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: (signal) => {
          busy.set(spec.name, { stage: "acquiring", since: now() })
          return Promise.resolve()
            .then(() => spec.acquire(signal))
            .finally(() => busy.delete(spec.name))
        },
        catch: (error) => {
          const { errorClass, code, message } = summarizeError(error, { message: true })
          return new StartupError({ resource: spec.name, errorClass, code, message })
        },
      }),
      (acquired) => release(spec, acquired),
      { interruptible: true }
    )
    log.info({ resource: spec.name }, "[PROCESS] started")
    return value
  })

const release = <A>(spec: ResourceSpec<A>, value: A) =>
  Effect.gen(function* () {
    const { log, busy, now } = yield* Resources
    const { release, releaseEffect } = spec
    const step = releaseEffect
      ? Effect.suspend(() => {
          busy.set(spec.name, { stage: "releasing", since: now() })
          return releaseEffect(value)
        }).pipe(Effect.ensuring(Effect.sync(() => busy.delete(spec.name))))
      : release
        ? // An abandoned promise keeps running: it stays listed as open until it settles.
          Effect.tryPromise({
            try: (signal) => {
              busy.set(spec.name, { stage: "releasing", since: now() })
              return Promise.resolve()
                .then(() => release(value, signal))
                .finally(() => busy.delete(spec.name))
            },
            catch: (error) => error,
          })
        : null
    if (!step) return
    yield* step.pipe(
      Effect.interruptible,
      Effect.timeoutOption(spec.releaseTimeout ?? DEFAULT_RELEASE_TIMEOUT),
      Effect.matchCause({
        onSuccess: (done) =>
          Option.isSome(done)
            ? log.info({ resource: spec.name }, "[PROCESS] released")
            : log.warn({ resource: spec.name }, "[PROCESS] release timed out: left open"),
        onFailure: (cause) =>
          log.error({ resource: spec.name, error: summarizeError(Cause.squash(cause)) }, "[PROCESS] release failed"),
      })
    )
  })

export type LaunchOptions = {
  readonly log: ProcessLog
  /** The whole stop sequence must end within this; past it the process exits with {@link ExitCode.Forced}. */
  readonly stopTimeoutMs: number
  /** After an uncaught error the process may be in a bad state: a shorter budget. */
  readonly fatalStopTimeoutMs?: number
  /** Readiness is withdrawn this long before the first finalizer runs, so traffic moves elsewhere first. */
  readonly readinessDelayMs?: number
  /** Requests and jobs still running, for the report at a forced exit. */
  readonly openWork?: () => readonly OpenWork[]
  readonly now?: () => number
}

export type ProcessHandle = {
  readonly phase: () => Phase
  /** The readiness check: true only between a complete startup and the stop request. */
  readonly isReady: () => boolean
  /** True once ready; false when startup failed or a stop came first. */
  readonly started: Promise<boolean>
  /** Starts the stop sequence once. Later calls, from any source, return the same exit code. */
  readonly stop: (reason: StopReason) => Promise<number>
  /** The exit code, once stopped. */
  readonly exited: Promise<number>
  /** Resources being acquired or released and work still running. */
  readonly open: () => { resources: { name: string; stage: string; ageMs: number }[]; work: readonly OpenWork[] }
}

/**
 * Runs the process: `program` acquires its resources with {@link resource} in order, then the process is ready until a
 * stop, which releases them in reverse. A failure during startup releases what was acquired and ends with
 * {@link ExitCode.StartupFailed}; nothing acquired after the failing resource (the HTTP server, the jobs) ever starts.
 */
export function launch(
  program: Effect.Effect<void, StartupError, Scope.Scope | Resources>,
  options: LaunchOptions
): ProcessHandle {
  const { log } = options
  const now = options.now ?? Date.now
  const resources = Resources.make(log, now)
  let phase: Phase = "starting"
  let reason: StopReason | null = null
  let stopping: Promise<number> | null = null

  let resolveStarted: (ok: boolean) => void = () => {}
  const started = new Promise<boolean>((resolve) => {
    resolveStarted = resolve
  })
  let resolveExited: (code: number) => void = () => {}
  let exitCode: number | null = null
  const exited = new Promise<number>((resolve) => {
    resolveExited = resolve
  })
  const finish = (code: number) => {
    if (exitCode !== null) return
    exitCode = code
    resolveExited(code)
  }
  const codeFor = (stop: StopReason) => (stop.kind === "fatal" ? ExitCode.Fatal : ExitCode.Stopped)

  const open = () => ({
    resources: [...resources.busy].map(([name, busy]) => ({ name, stage: busy.stage, ageMs: now() - busy.since })),
    work: options.openWork?.() ?? [],
  })

  const stopRequested = Deferred.makeUnsafe<void>()
  const main = Effect.gen(function* () {
    yield* program
    phase = "ready"
    resolveStarted(true)
    log.info({}, "[PROCESS] ready")
    yield* Deferred.await(stopRequested)
  }).pipe(Effect.scoped, Effect.provideService(Resources, resources))

  const fiber = Effect.runFork(main)
  void Effect.runPromise(Fiber.await(fiber)).then((exit) => {
    resolveStarted(false)
    if (reason) {
      phase = "stopped"
      log.info({ open: open() }, "[PROCESS] stopped")
      finish(codeFor(reason))
    } else if (Exit.isFailure(exit)) {
      phase = "failed"
      const error = Cause.squash(exit.cause)
      log.error(
        {
          error:
            error instanceof StartupError
              ? { resource: error.resource, errorClass: error.errorClass, code: error.code, message: error.message }
              : summarizeError(error),
        },
        "[PROCESS] startup failed: released what was acquired"
      )
      finish(ExitCode.StartupFailed)
    } else {
      phase = "stopped"
      finish(ExitCode.Stopped)
    }
  })

  const stop = (stopReason: StopReason): Promise<number> => {
    if (stopping || phase === "failed" || phase === "stopped") {
      log.info({ reason: stopReason.kind, phase }, "[PROCESS] stop requested again: already stopping")
      return exited
    }
    reason = stopReason
    const wasStarting = phase === "starting"
    phase = "stopping"
    log.info(
      stopReason.kind === "signal" ? { signal: stopReason.signal } : { origin: stopReason.origin },
      "[PROCESS] stopping: readiness withdrawn"
    )
    const fatal = stopReason.kind === "fatal"
    const budget = fatal ? Math.min(options.stopTimeoutMs, options.fatalStopTimeoutMs ?? 10_000) : options.stopTimeoutMs
    const deadline = setTimeout(() => {
      log.error({ budgetMs: budget, open: open() }, "[PROCESS] stop timed out: exiting with work still open")
      finish(ExitCode.Forced)
    }, budget)
    void exited.then(() => clearTimeout(deadline))

    if (wasStarting) Effect.runFork(Fiber.interrupt(fiber))
    else {
      const delay = fatal ? 0 : (options.readinessDelayMs ?? 0)
      setTimeout(() => Effect.runFork(Deferred.succeed(stopRequested, undefined)), delay)
    }
    stopping = exited
    return exited
  }

  return { phase: () => phase, isReady: () => phase === "ready", started, stop, exited, open }
}
