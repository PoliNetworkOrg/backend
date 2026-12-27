import { logger } from "@/logger"
import { withinLimit } from "@/utils/wait"
import { sqlState } from "./prepared-search"

export type KeptOptions<T> = {
  load: (now: Date, signal: AbortSignal) => Promise<T>
  /** How long a value serves before it is read again, and how soon after a failure. */
  refreshMs: number
  retryMs: number
  /** A read that takes longer counts as failed, so no search waits more than this for the first one. */
  limitMs: number
  /** Logged when a read fails, with the SQLSTATE only. */
  warning: string
  now?: () => Date
}

/**
 * Something search reads now and then and keeps in memory. It never fails a search: when it can't be read the last value
 * stays, and without any the answer is null. Only the first caller waits for the read; later ones go on with what there is.
 */
export function kept<T>({ load, refreshMs, retryMs, limitMs, warning, now = () => new Date() }: KeptOptions<T>) {
  let value: T | null = null
  let refreshAt = 0
  let loading: Promise<void> | null = null
  const refresh = async () => {
    const at = now()
    try {
      value = await withinLimit((signal) => load(at, signal), limitMs)
      refreshAt = at.getTime() + refreshMs
    } catch (error) {
      refreshAt = at.getTime() + retryMs
      logger.warn({ code: sqlState(error) }, warning)
    }
  }
  return async (): Promise<T | null> => {
    if (now().getTime() >= refreshAt) {
      loading ??= refresh().finally(() => {
        loading = null
      })
      if (value === null) await loading
    }
    return value
  }
}
