import type { Logger } from "pino"
import { safeCode, safeLabel, safeName } from "./labels"
import type { Outcome } from "./outcome"

/**
 * Unexpected errors as safe, groupable events: the error's class and code, the procedure, outcome, caller and
 * release, and stack frames (file, function, line). Never a message, a cause's text, an input or a header: database
 * and provider errors quote the values they choked on.
 *
 * Every event is logged as one structured line and counted. With `SENTRY_DSN` set the same event is also sent to
 * Sentry through a small envelope client (no SDK: nothing is captured automatically, there are no breadcrumbs and no
 * second trace pipeline), deduplicated per fingerprint and behind a bounded queue. The data destination needs the
 * team's approval before a DSN is configured in production.
 */

export type StackFrame = { filename: string; function: string; lineno?: number; colno?: number }

export type SafeError = {
  /** The root cause's class, e.g. `PostgresError`, `TypeError`, `TRPCError`. */
  errorClass: string
  /** A code the error carries: SQLSTATE, `ECONNREFUSED`, or the tRPC code. */
  code: string | null
  /** Innermost call first. */
  frames: StackFrame[]
}

export type ErrorEvent = SafeError & {
  procedure: string
  outcome: Outcome
  caller: string
  release: string
  requestId?: string
  traceId?: string
}

const MAX_FRAMES = 40
const SAFE_FILE = /^[\w./:@+-]{1,200}$/
const SAFE_FUNCTION = /^[\w$.<>[\] ]{1,100}$/
// V8 and Bun: "    at fn (file:1:2)" / "    at file:1:2"; JavaScriptCore: "fn@file:1:2".
const V8_FRAME = /^\s*at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?$/
const JSC_FRAME = /^(.*?)@(.+?):(\d+):(\d+)$/

/** Stack frames from `error.stack`, skipping the first line (the message) and anything that is not a frame. */
export function parseFrames(stack: unknown): StackFrame[] {
  if (typeof stack !== "string") return []
  const frames: StackFrame[] = []
  for (const line of stack.split("\n").slice(1)) {
    const match = V8_FRAME.exec(line) ?? JSC_FRAME.exec(line.trim())
    if (!match) continue
    const [, fn, file, lineno, colno] = match
    const filename = file?.replace(/^file:\/\//, "").replace(/\?.*$/, "")
    if (!filename || !SAFE_FILE.test(filename)) continue
    frames.push({
      filename,
      function: fn && SAFE_FUNCTION.test(fn) ? fn : "?",
      lineno: Number(lineno),
      colno: Number(colno),
    })
    if (frames.length >= MAX_FRAMES) break
  }
  return frames
}

/** Class, code and frames of an error's root cause (tRPC wraps the thrown error as its `cause`). */
export function describeError(error: unknown): SafeError {
  let root: unknown = error
  let code: string | null = null
  for (let depth = 0; depth < 8; depth++) {
    const candidate = safeCode((root as { code?: unknown } | null)?.code)
    if (candidate) code = candidate
    const cause = (root as { cause?: unknown } | null)?.cause
    if (!(cause instanceof Error)) break
    root = cause
  }
  const ownCode = safeCode((root as { code?: unknown } | null)?.code)
  const errorClass =
    root instanceof Error
      ? (safeName(root.constructor?.name) ?? safeName(root.name) ?? "Error")
      : root === null || root === undefined
        ? "Unknown"
        : "NonError"
  return { errorClass, code: ownCode ?? code, frames: root instanceof Error ? parseFrames(root.stack) : [] }
}

export type SentryOptions = {
  dsn: string
  release: string
  environment: string
  fetch?: typeof fetch
  timeoutMs?: number
}

type ParsedDsn = { url: string; auth: string }

export function parseDsn(dsn: string): ParsedDsn {
  const url = new URL(dsn)
  const key = url.username
  const segments = url.pathname.split("/").filter(Boolean)
  const project = segments.pop()
  if (!key || !project || !/^\d+$/.test(project) || !/^https?:$/.test(url.protocol)) throw new Error("Invalid DSN")
  const prefix = segments.length ? `/${segments.join("/")}` : ""
  return {
    url: `${url.protocol}//${url.host}${prefix}/api/${project}/envelope/`,
    auth: `Sentry sentry_version=7, sentry_key=${key}, sentry_client=polinetwork-backend/1`,
  }
}

/** Debug ids that `sentry-cli sourcemaps inject` leaves in the bundle, by bundle file, so uploaded maps resolve. */
function debugImages(frames: StackFrame[]) {
  const ids = (globalThis as { _sentryDebugIds?: Record<string, string> })._sentryDebugIds
  if (!ids) return undefined
  const byFile = new Map<string, string>()
  for (const [stack, id] of Object.entries(ids)) {
    const file = parseFrames(`Error\n${stack}`)[0]?.filename
    if (file && /^[0-9a-f-]{32,36}$/i.test(id)) byFile.set(file, id)
  }
  const images = [...new Set(frames.map((f) => f.filename))]
    .filter((file) => byFile.has(file))
    .map((file) => ({ type: "sourcemap", code_file: file, debug_id: byFile.get(file) }))
  return images.length ? { images } : undefined
}

/** One Sentry envelope holding one event built only from the safe fields. */
export function sentryEnvelope(event: ErrorEvent, options: { release: string; environment: string }): string {
  const eventId = crypto.randomUUID().replace(/-/g, "")
  const payload = {
    event_id: eventId,
    timestamp: Date.now() / 1000,
    platform: "javascript",
    level: "error",
    logger: "polinetwork-backend",
    release: options.release,
    environment: options.environment,
    tags: { procedure: event.procedure, outcome: event.outcome, caller: event.caller, code: event.code ?? "none" },
    fingerprint: [event.errorClass, event.procedure, event.release],
    exception: {
      values: [
        {
          type: event.errorClass,
          value: event.code ?? event.outcome,
          mechanism: { type: "trpc", handled: true },
          stacktrace: event.frames.length
            ? {
                // Sentry lists the outermost frame first.
                frames: [...event.frames].reverse().map((f) => ({
                  filename: f.filename,
                  abs_path: f.filename,
                  function: f.function,
                  lineno: f.lineno,
                  colno: f.colno,
                  in_app: !f.filename.includes("node_modules"),
                })),
              }
            : undefined,
        },
      ],
    },
    contexts: event.traceId ? { trace: { trace_id: event.traceId } } : undefined,
    debug_meta: debugImages(event.frames),
  }
  return [
    JSON.stringify({ event_id: eventId, sent_at: new Date().toISOString() }),
    JSON.stringify({ type: "event" }),
    JSON.stringify(payload),
  ].join("\n")
}

export type ErrorReporting = {
  report: (event: ErrorEvent) => void
  /** Waits for queued Sentry sends, up to `timeoutMs`. Never rejects. */
  flush: (timeoutMs?: number) => Promise<void>
}

export type ErrorCounters = {
  /** One per event and where it went: `log`, `sentry`, `suppressed` (deduplicated), `dropped` (queue full). */
  event: (destination: string) => void
  exportFailed: () => void
}

/**
 * Logs and counts every event; with a DSN, also sends it to Sentry. A fingerprint sends at most `maxPerWindow` events
 * per `windowMs`, and at most `maxPending` sends wait at once: reporting never blocks or fails a request.
 */
export function createErrorReporting(options: {
  logger: Pick<Logger, "error">
  counters: ErrorCounters
  sentry?: SentryOptions
  windowMs?: number
  maxPerWindow?: number
  maxPending?: number
}): ErrorReporting {
  const { logger, counters } = options
  const windowMs = options.windowMs ?? 60_000
  const maxPerWindow = options.maxPerWindow ?? 5
  const maxPending = options.maxPending ?? 50
  const pending = new Set<Promise<void>>()
  const windows = new Map<string, { start: number; count: number }>()
  let dsn: ParsedDsn | undefined
  if (options.sentry) {
    try {
      dsn = parseDsn(options.sentry.dsn)
    } catch {
      logger.error({ event: "telemetry_config" }, "[TELEMETRY] SENTRY_DSN is not a valid DSN; Sentry stays off")
    }
  }

  function allowed(fingerprint: string, now: number) {
    const window = windows.get(fingerprint)
    if (!window || now - window.start >= windowMs) {
      windows.set(fingerprint, { start: now, count: 1 })
      if (windows.size > 1000) for (const [key, w] of windows) if (now - w.start >= windowMs) windows.delete(key)
      return true
    }
    window.count++
    return window.count <= maxPerWindow
  }

  function send(event: ErrorEvent) {
    const sentry = options.sentry
    if (!dsn || !sentry) return
    if (!allowed(`${event.errorClass}|${event.procedure}|${event.release}`, Date.now()))
      return counters.event("suppressed")
    if (pending.size >= maxPending) return counters.event("dropped")
    const target = dsn
    const body = sentryEnvelope(event, sentry)
    const sending = (async () => {
      try {
        const response = await (sentry.fetch ?? fetch)(target.url, {
          method: "POST",
          headers: { "content-type": "application/x-sentry-envelope", "x-sentry-auth": target.auth },
          body,
          signal: AbortSignal.timeout(sentry.timeoutMs ?? 5000),
        })
        await response.body?.cancel().catch(() => {})
        if (!response.ok) throw new Error(String(response.status))
        counters.event("sentry")
      } catch {
        counters.exportFailed()
      }
    })()
    pending.add(sending)
    void sending.finally(() => pending.delete(sending))
  }

  return {
    report(event) {
      try {
        logger.error(
          {
            event: "unexpected_error",
            errorClass: event.errorClass,
            code: event.code,
            procedure: safeLabel(event.procedure),
            outcome: event.outcome,
            caller: event.caller,
            release: event.release,
            requestId: event.requestId,
            traceId: event.traceId,
            frames: event.frames.slice(0, 8).map((f) => `${f.function} ${f.filename}:${f.lineno}:${f.colno}`),
          },
          "[TELEMETRY] unexpected error"
        )
        counters.event("log")
        send(event)
      } catch {
        // Reporting must never fail the call it describes.
      }
    },
    async flush(timeoutMs = 3000) {
      let timeout: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        Promise.allSettled([...pending]),
        new Promise<void>((resolve) => {
          timeout = setTimeout(resolve, timeoutMs)
        }),
      ])
      clearTimeout(timeout)
    },
  }
}
