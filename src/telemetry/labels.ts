/**
 * Label and attribute values that may leave the process. Everything that reaches a metric label, a span attribute or
 * an error event goes through one of these: identifiers of people never do (see `docs/operations/telemetry.md`).
 */

/** Procedure paths, client ids, outcome and variant names: short words from code or from the IdP's client registry. */
const SAFE_LABEL = /^[A-Za-z0-9/][A-Za-z0-9._:/{}-]{0,79}$/

/** A label value, or `fallback` when the value is not a short code-like word (it could carry anything). */
export function safeLabel(value: unknown, fallback = "invalid"): string {
  return typeof value === "string" && SAFE_LABEL.test(value) ? value : fallback
}

/** A class or code name taken from an error object: identifier characters only. */
const SAFE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
/** Codes errors carry (`ECONNREFUSED`, `ERR_POSTGRES_CONNECTION_CLOSED`, SQLSTATE `23505`). */
const SAFE_CODE = /^[A-Z0-9][A-Z0-9_]{1,63}$/

export function safeName(value: unknown): string | null {
  return typeof value === "string" && SAFE_NAME.test(value) ? value : null
}

export function safeCode(value: unknown): string | null {
  return typeof value === "string" && SAFE_CODE.test(value) ? value : null
}

/** A finite, non-negative number, or null. */
export function finiteNonNegative(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value + 0 : null
}
