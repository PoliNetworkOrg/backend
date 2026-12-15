import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import type { ProcessLog } from "./lifecycle"
import type { OpenWork, WorkTracker } from "./work"

const CLOSE_GRACE = "1 second"

/** Responses whose body is produced after the handler returns: tRPC's streamed batches and server-sent events. */
const STREAMED = /^(application\/jsonl|text\/event-stream)\b/i

/**
 * Bun's `fetch` handler, counting each request until its response is complete. The handler receives a signal that aborts
 * when the client disconnects or when shutdown stops waiting. `untracked` requests (the bot's socket, which shutdown
 * closes on its own) bypass the count.
 */
export function trackedFetch<R extends Response | undefined>(
  work: WorkTracker,
  handler: (req: Request, signal: AbortSignal) => R | Promise<R>,
  options: { readonly untracked: (req: Request) => boolean }
): (req: Request) => Promise<R | Response> {
  return async (req) => {
    if (options.untracked(req)) return handler(req, req.signal)
    const done = work.start("http", req.signal)
    let response: R
    try {
      response = await handler(req, done.signal)
    } catch (error) {
      done.finish()
      throw error
    }
    if (!response?.body || !STREAMED.test(response.headers.get("content-type") ?? "")) {
      done.finish()
      return response
    }
    return new Response(countedBody(response.body, done.finish), response)
  }
}

function countedBody(body: ReadableStream<Uint8Array>, finish: () => void) {
  const reader = body.getReader()
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await reader.read()
        if (chunk.done) {
          finish()
          controller.close()
        } else controller.enqueue(chunk.value)
      } catch (error) {
        finish()
        controller.error(error)
      }
    },
    async cancel(reason) {
      finish()
      await reader.cancel(reason)
    },
  })
}

export type DrainOutcome = {
  /** Work that finished on its own within the drain deadline. */
  readonly drained: boolean
  /** How many were still running at the deadline and had their signal aborted. */
  readonly aborted: number
  /** What was still running after the abort grace: the process stops waiting for it. */
  readonly left: readonly OpenWork[]
}

/**
 * Waits for the tracked work to finish within `drainMs`, then aborts the signals of what is still running and waits up
 * to `abortGraceMs` more. Committed work records its outcome on its own; aborting interrupts only what can still stop.
 */
export const drainWork = Effect.fn("Process.drainWork")(function* (
  work: WorkTracker,
  options: { readonly drainMs: number; readonly abortGraceMs: number; readonly log: ProcessLog }
) {
  const idle = Effect.promise(() => work.idle())
  if (work.size > 0) options.log.info({ open: work.open() }, "[PROCESS] draining work in progress")
  if (Option.isSome(yield* Effect.timeoutOption(idle, options.drainMs)))
    return { drained: true, aborted: 0, left: [] } satisfies DrainOutcome
  const open = work.open()
  const aborted = work.abortAll()
  options.log.warn({ aborted, open }, "[PROCESS] drain deadline passed: aborting work in progress")
  yield* Effect.timeoutOption(idle, options.abortGraceMs)
  const left = work.open()
  if (left.length) options.log.error({ left }, "[PROCESS] work still running after abort: no longer waiting")
  return { drained: false, aborted, left } satisfies DrainOutcome
})

/**
 * The HTTP server's release: stop accepting connections, drain requests and the scheduled jobs already running (cron
 * stopped scheduling before this), abort what is left, then close the remaining connections.
 */
export const stopServing = Effect.fn("Process.stopServing")(function* (
  server: { stop(closeActiveConnections?: boolean): Promise<void> },
  work: WorkTracker,
  options: { readonly drainMs: number; readonly abortGraceMs: number; readonly log: ProcessLog }
) {
  // Resolves once every connection has closed; requests in progress go on meanwhile.
  const closed = server.stop(false).catch(() => {})
  const outcome = yield* drainWork(work, options)
  // A handler that returned has not necessarily written its response yet: let the connections close on their own.
  yield* Effect.promise(() => closed).pipe(Effect.timeoutOption(CLOSE_GRACE))
  yield* Effect.promise(() => server.stop(true).catch(() => {})).pipe(Effect.timeoutOption(CLOSE_GRACE))
  return outcome
})
