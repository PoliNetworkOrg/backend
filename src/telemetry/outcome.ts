import type { TRPCError } from "@trpc/server"
import { returnedError } from "@/audit"

/**
 * How one procedure call ended, as metrics, spans and alerts see it. HTTP 200 can carry a failed operation (a batch, a
 * handler returning `{ error }`), so the outcome is read from each procedure's own result.
 *
 * - `ok`: the call did what was asked.
 * - `rejected`: the handler refused as designed: returned `false`, `{ success: false }` or a domain `{ error }` code,
 *   or threw a client error such as `CONFLICT` or `TOO_MANY_REQUESTS`.
 * - `not_found`: an expected missing record (`NOT_FOUND` thrown, or `{ error: "…NOT_FOUND" }` returned).
 * - `invalid`: the input did not parse or validate.
 * - `denied`: no token, missing scope or missing permission. Never counted as available or unavailable.
 * - `cancelled`: the client went away before the call finished.
 * - `timeout`: the call or a dependency ran out of time.
 * - `unavailable`: a dependency the call needs is down (`SERVICE_UNAVAILABLE`, e.g. the IdP's keys).
 * - `error`: anything else: an unexpected throw, or a handler that caught one and returned
 *   `{ error: "INTERNAL_SERVER_ERROR" }` (how several routers report a database outage).
 */
export type Outcome =
  | "ok"
  | "rejected"
  | "not_found"
  | "invalid"
  | "denied"
  | "cancelled"
  | "timeout"
  | "unavailable"
  | "error"

export const OUTCOMES: readonly Outcome[] = [
  "ok",
  "rejected",
  "not_found",
  "invalid",
  "denied",
  "cancelled",
  "timeout",
  "unavailable",
  "error",
]

/** Outcomes that spend the error budget. */
export const UNEXPECTED_OUTCOMES: readonly Outcome[] = ["error", "timeout", "unavailable"]
/** Outcomes left out of the availability denominator: a denial or a hang-up neither proves nor disproves service. */
export const INELIGIBLE_OUTCOMES: readonly Outcome[] = ["denied", "cancelled", "invalid"]

export const isUnexpected = (outcome: Outcome) => UNEXPECTED_OUTCOMES.includes(outcome)

/** A procedure's own reading of a successful result, for handlers whose returned shapes the defaults misread. */
export type OutcomeRule = (data: unknown) => Outcome | undefined

const rules = new Map<string, OutcomeRule>()

/**
 * Declares how telemetry reads a procedure's successful results, next to the procedure, when the defaults misread
 * them (e.g. a returned `{ error }` code that means an outage). Keyed by procedure path rather than kept in the
 * procedure meta, so the published router types do not change. Return undefined to fall back to the defaults.
 */
export function classifyResults(procedure: string, rule: OutcomeRule) {
  rules.set(procedure, rule)
}

export const outcomeRuleFor = (procedure: string) => rules.get(procedure)

type Result = { ok: true; data: unknown } | { ok: false; error: TRPCError }

/** Returned error codes that mean the handler caught an unexpected failure rather than refusing by design. */
const RETURNED_UNEXPECTED = new Set(["INTERNAL_SERVER_ERROR", "DECRYPT_ERROR", "ENCRYPT_ERROR", "BOT_ERROR"])

const THROWN: Partial<Record<TRPCError["code"], Outcome>> = {
  UNAUTHORIZED: "denied",
  FORBIDDEN: "denied",
  NOT_FOUND: "not_found",
  BAD_REQUEST: "invalid",
  PARSE_ERROR: "invalid",
  PAYLOAD_TOO_LARGE: "invalid",
  UNSUPPORTED_MEDIA_TYPE: "invalid",
  UNPROCESSABLE_CONTENT: "invalid",
  METHOD_NOT_SUPPORTED: "invalid",
  NOT_IMPLEMENTED: "invalid",
  CONFLICT: "rejected",
  PRECONDITION_FAILED: "rejected",
  TOO_MANY_REQUESTS: "rejected",
  PAYMENT_REQUIRED: "rejected",
  CLIENT_CLOSED_REQUEST: "cancelled",
  TIMEOUT: "timeout",
  SERVICE_UNAVAILABLE: "unavailable",
  BAD_GATEWAY: "unavailable",
  GATEWAY_TIMEOUT: "timeout",
}

/** Whether an error, or one of its causes, is a deadline (`AbortSignal.timeout`, a driver's timeout error). */
function isTimeout(error: unknown): boolean {
  for (let cause = error, depth = 0; cause instanceof Error && depth < 8; cause = cause.cause, depth++) {
    if (cause.name === "TimeoutError") return true
    const code = (cause as { code?: unknown }).code
    if (code === "ETIMEDOUT" || code === "ERR_POSTGRES_QUERY_TIMEOUT" || code === "57014") return true
  }
  return false
}

/** The outcome of a value a handler returned, with the defaults the audit log uses to tell failures apart. */
function outcomeOfData(data: unknown): Outcome {
  const error = returnedError(data)
  if (error === null) return "ok"
  if (RETURNED_UNEXPECTED.has(error)) return "error"
  if (error.endsWith("NOT_FOUND")) return "not_found"
  return "rejected"
}

/**
 * Classifies one procedure result. `aborted` is the request signal's state when the call ended: a failure after the
 * client left is a cancellation, not an outage. `rule` (from the procedure's meta) reads successful results first.
 */
export function classifyOutcome(result: Result, options: { aborted?: boolean; rule?: OutcomeRule } = {}): Outcome {
  if (result.ok) {
    let custom: Outcome | undefined
    try {
      custom = options.rule?.(result.data)
    } catch {
      custom = undefined
    }
    return custom && OUTCOMES.includes(custom) ? custom : outcomeOfData(result.data)
  }
  const { error } = result
  if (options.aborted && error.code !== "UNAUTHORIZED" && error.code !== "FORBIDDEN") return "cancelled"
  const mapped = THROWN[error.code]
  if (mapped) return mapped
  return isTimeout(error) ? "timeout" : "error"
}
