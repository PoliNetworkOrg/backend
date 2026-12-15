/**
 * What a log may keep of an error that reached the process boundary: its class, a short code and the source locations
 * of its stack. Messages and causes can carry request data (a bound SQL value, an address), so they are left out unless
 * the caller asks for the message of an infrastructure failure (startup).
 */
export type ErrorSummary = {
  readonly errorClass: string
  readonly code?: string
  readonly message?: string
  readonly frames: readonly string[]
}

const MAX_FRAMES = 12
const MAX_MESSAGE = 300
const CODE = /^[A-Za-z0-9_.:-]{1,64}$/
// "    at fn (file:line:col)" or "    at file:line:col": keep the location only.
const FRAME = /^\s*at (?:.*?\()?((?:file:\/\/|\/|[A-Za-z]:\\|node:|bun:|native)[^\s()]*?)\)?\s*$/

export function summarizeError(error: unknown, options: { message?: boolean } = {}): ErrorSummary {
  if (!(error instanceof Error))
    return { errorClass: typeof error === "object" && error ? "Object" : typeof error, frames: [] }
  const code = (error as { code?: unknown }).code
  const frames = (error.stack ?? "")
    .split("\n")
    .map((line) => FRAME.exec(line)?.[1])
    .filter((frame): frame is string => frame !== undefined)
    .slice(0, MAX_FRAMES)
  return {
    errorClass: CODE.test(error.name) ? error.name : "Error",
    ...(typeof code === "string" && CODE.test(code) && { code }),
    ...(options.message && { message: redact(error.message).slice(0, MAX_MESSAGE) }),
    frames,
  }
}

/** Credentials in connection strings (`postgres://user:secret@host`) and bearer tokens. */
function redact(message: string) {
  return message.replace(/\/\/[^/\s:@]+:[^@\s]+@/g, "//(hidden)@").replace(/\bBearer\s+\S+/gi, "Bearer (hidden)")
}

/** How the process treats a rejected promise nobody handled. */
export type RejectionClass = "cancellation" | "unexpected"

/**
 * Cancellation is the expected end of work whose caller left or that shutdown aborted: a client disconnecting, a
 * deadline, an interrupted fiber. Anything else is unexpected and follows `UNHANDLED_REJECTION_POLICY`.
 */
export function classifyRejection(reason: unknown): RejectionClass {
  if (!(reason instanceof Error)) return "unexpected"
  if (reason.name === "AbortError" || reason.name === "ShutdownAbort" || reason.name === "TimeoutError")
    return "cancellation"
  return "unexpected"
}
