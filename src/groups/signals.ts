/**
 * The `GroupSignals` of group search: the score of the stored clicks (`./clicks.ts`), read again every few minutes.
 * README.md, "Click signals".
 */
import { switches } from "@/switches"
import { type ClickData, clickFeatures, clickSnapshot } from "./clicks"
import { loadClickData } from "./clicks-store"
import { kept } from "./kept"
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

/**
 * Signals from the stored clicks, kept in memory between searches. They never fail a search: when the clicks can't be
 * read, the last ones stay, and without any every group is neutral.
 */
export function createClickSignals({
  load = loadClickData,
  now,
  readLimitMs = READ_LIMIT_MS,
}: ClickSignalsOptions = {}): GroupSignals {
  const snapshot = kept({
    load: async (at, signal) => clickSnapshot(await load(at, signal)),
    refreshMs: REFRESH_MS,
    retryMs: RETRY_MS,
    limitMs: readLimitMs,
    warning: "[groups] could not read the click signals: ranking without new ones",
    now,
  })
  return {
    async features(keys) {
      if (keys.length === 0) return new Map()
      const clicks = await snapshot()
      return clicks ? clickFeatures(clicks, keys) : new Map()
    },
  }
}

const clickSignals = createClickSignals()

/** The signals search ranks with: the clicks if the switch `groups-click-signals` is on, otherwise none, whatever is stored. */
export const groupSignals = (): GroupSignals => (switches.isOn("groups-click-signals") ? clickSignals : noSignals)
