/**
 * The `GroupSignals` of group search: the score of the stored clicks (`./clicks.ts`), read again every few minutes.
 * README.md, "Click signals".
 */
import { env } from "@/env"
import { logger } from "@/logger"
import { type ClickData, type ClickSnapshot, clickFeatures, clickSnapshot } from "./clicks"
import { loadClickData } from "./clicks-store"
import { sqlState } from "./prepared-search"
import { type GroupSignals, noSignals } from "./ranking"

/** The totals change once a night, so a process reads them again only this often, and sooner after a failure. */
const REFRESH_MS = 10 * 60 * 1000
const RETRY_MS = 60 * 1000
/** A read that takes longer counts as failed, so no search waits more than this for the first one. */
const READ_LIMIT_MS = 2 * 1000

export type ClickSignalsOptions = {
  load?: (now: Date, signal: AbortSignal) => Promise<ClickData>
  now?: () => Date
  readLimitMs?: number
}

/** `load`'s answer, or an error after `ms`, also when it ignores the abort (e.g. while it waits for a connection). */
async function withinLimit<T>(load: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
  const limit = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`no answer in ${ms} ms`)
      reject(error)
      limit.abort(error)
    }, ms)
  })
  try {
    return await Promise.race([load(limit.signal), late])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Signals from the stored clicks, kept in memory between searches. They never fail a search: when the clicks can't be
 * read, the last ones stay, and without any every group is neutral.
 */
export function createClickSignals({
  load = loadClickData,
  now = () => new Date(),
  readLimitMs = READ_LIMIT_MS,
}: ClickSignalsOptions = {}): GroupSignals {
  let snapshot: ClickSnapshot | null = null
  let refreshAt = 0
  let loading: Promise<void> | null = null
  const refresh = async () => {
    const at = now()
    try {
      snapshot = clickSnapshot(await withinLimit((signal) => load(at, signal), readLimitMs))
      refreshAt = at.getTime() + REFRESH_MS
    } catch (error) {
      refreshAt = at.getTime() + RETRY_MS
      logger.warn({ code: sqlState(error) }, "[groups] could not read the click signals: ranking without new ones")
    }
  }
  return {
    async features(keys) {
      if (keys.length === 0) return new Map()
      if (now().getTime() >= refreshAt) {
        loading ??= refresh().finally(() => {
          loading = null
        })
        // Only the first search waits; later ones go on with the clicks they have.
        if (!snapshot) await loading
      }
      return snapshot ? clickFeatures(snapshot, keys) : new Map()
    },
  }
}

const clickSignals = createClickSignals()

/** The signals search ranks with: the clicks if `GROUPS_CLICK_SIGNALS` is on, otherwise none, whatever is stored. */
export const groupSignals = (): GroupSignals => (env.GROUPS_CLICK_SIGNALS === "on" ? clickSignals : noSignals)
