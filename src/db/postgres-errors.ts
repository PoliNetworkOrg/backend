/** SQLSTATEs after which a rolled-back attempt may simply run again. */
const RETRYABLE = new Set(["55P03" /* lock_not_available */, "40P01" /* deadlock */, "40001" /* serialization */])

/** The SQLSTATE of a PostgreSQL error raised by Bun's client. */
export function sqlState(error: unknown): string | undefined {
  const errno = (error as { errno?: unknown } | null)?.errno
  return typeof errno === "string" ? errno : undefined
}

/** Whether `error` is a lock timeout, deadlock or serialization failure: the attempt rolled back and may run again. */
export function isRetryable(error: unknown) {
  return RETRYABLE.has(sqlState(error) ?? "")
}
