/**
 * How popular each group is, from the daily clicks on its own short link: pure functions. Totals only, nothing about
 * people and nothing from Telegram (issue #205). README.md, "Click signals", describes the rules.
 */
import { type GroupFeatures, type GroupKey, labelAcademicYear } from "./ranking"

export const CLICKS = {
  /** The days that count, up to yesterday. */
  windowDays: 30,
  /** A click counts half after this many days. A new cohort's inherited popularity fades at the same pace. */
  halfLifeDays: 10,
  /** A day counts at most this many clicks, or `spikeFactor` times the group's median on the other days if that is more. */
  spikeFloor: 5,
  spikeFactor: 3,
  /** The expected clicks weigh as much as this many days of the group's own. */
  priorDays: 5,
  /** "The same days a year earlier": 52 weeks, so that weekdays match. */
  yearDays: 364,
  /** Clicks in the window, after the spike cap, for the `popular` badge. */
  popular: 10,
  /** …on at least this many different days, since the cap alone lets a two-day spike through. */
  popularDays: 5,
} as const

/** A day's clicks; `age` 0 is the window's last day. */
export type DayClicks = { age: number; clicks: number }

export type GroupClicks = {
  /** Days since the group was listed, up to the last complete one; 0 if it was added today. */
  listedDays: number
  /** Its cohort labels, `didattica.<school>.<level>.<course>.26-27`. */
  cohorts: readonly string[]
  /** The window's days with clicks, and those of the same window a year earlier. */
  recent: readonly DayClicks[]
  lastYear: readonly DayClicks[]
}

export type ClickData = {
  groups: ReadonlyMap<GroupKey, GroupClicks>
  /** Days since the first stored total: before it nothing was counted, which isn't the same as no clicks. */
  collectedDays: number
}

const decay = (days: number) => 2 ** (-days / CLICKS.halfLifeDays)

/**
 * `clicks`: the window's total, on `clickedDays` different days; `decayed`: the same total with older days counting less;
 * `days`: the days it covers, decayed alike.
 */
export type Activity = { clicks: number; clickedDays: number; decayed: number; days: number }

/**
 * The median of the other days for each of `days`' clicks, days without clicks included: unlike an average, a few busy
 * days don't raise it. The lower of the two middle days, and 0 with fewer than two other days, which show no habit yet.
 */
function usualClicks(clicks: readonly DayClicks[], days: number) {
  const sorted = [...Array<number>(Math.max(0, days - clicks.length)).fill(0), ...clicks.map((day) => day.clicks)].sort(
    (a, b) => a - b
  )
  const others = sorted.length - 1
  const middle = Math.floor((others - 1) / 2)
  // Skips one day with that many clicks: the day itself.
  return (day: DayClicks) => (others < 2 ? 0 : sorted[middle < sorted.indexOf(day.clicks) ? middle : middle + 1])
}

/** A window's clicks, with spikes capped. `days` is how many of its days the group could be clicked in. */
export function clickActivity(clicks: readonly DayClicks[], days: number): Activity {
  const covered = Math.min(CLICKS.windowDays, Math.max(days, 0, ...clicks.map(({ age }) => age + 1)))
  const usual = usualClicks(clicks, covered)
  const activity = { clicks: 0, clickedDays: clicks.filter((day) => day.clicks > 0).length, decayed: 0, days: 0 }
  for (const day of clicks) {
    const counted = Math.min(day.clicks, Math.max(CLICKS.spikeFloor, CLICKS.spikeFactor * usual(day)))
    activity.clicks += counted
    activity.decayed += counted * decay(day.age)
  }
  for (let age = 0; age < covered; age++) activity.days += decay(age)
  return activity
}

const isPopular = ({ clicks, clickedDays }: Activity) => clicks >= CLICKS.popular && clickedDays >= CLICKS.popularDays

/** Clicks a day, pulled towards `expected`: the fewer days the group has, the more. */
export const smoothedClicks = (activity: Activity, expected: number) =>
  (activity.decayed + CLICKS.priorDays * expected) / (activity.days + CLICKS.priorDays)

/** The same course's label a year earlier: `….27-28` gives `….26-27`. */
export function previousCohort(label: string): string | null {
  const year = labelAcademicYear(label)
  if (year === null) return null
  const short = (value: number) => String(value % 100).padStart(2, "0")
  return `${label.slice(0, -"27-28".length)}${short(year - 1)}-${short(year)}`
}

type Prepared = {
  recent: Activity
  listedDays: number
  /** The previous cohort's groups of the same course: their activity now, and in the same days a year earlier. */
  previous: Activity[]
}
export type ClickSnapshot = ReadonlyMap<GroupKey, Prepared>

/** What every search needs of the stored clicks, so that `clickFeatures` only does arithmetic. */
export function clickSnapshot({ groups, collectedDays }: ClickData): ClickSnapshot {
  const byCohort = new Map<string, Activity[]>()
  const recent = new Map<GroupKey, Activity>()
  for (const [key, group] of groups) {
    const days = Math.min(group.listedDays, collectedDays)
    const activity = clickActivity(group.recent, days)
    recent.set(key, activity)
    const activities = [activity]
    if (group.lastYear.length > 0) activities.push(clickActivity(group.lastYear, days - CLICKS.yearDays))
    for (const label of group.cohorts) byCohort.set(label, [...(byCohort.get(label) ?? []), ...activities])
  }
  return new Map(
    [...groups].map(([key, group]) => [
      key,
      {
        recent: recent.get(key) as Activity,
        listedDays: group.listedDays,
        previous: group.cohorts.flatMap((label) => byCohort.get(previousCohort(label) ?? "") ?? []),
      },
    ])
  )
}

/** A group added after the snapshot: nothing is known of it yet. */
const UNKNOWN: Prepared = { recent: { clicks: 0, clickedDays: 0, decayed: 0, days: 0 }, listedDays: 0, previous: [] }

/**
 * The features of the groups found together. What is expected of each is their mean, or for a new cohort's group what
 * the previous cohort's got, if more: that share halves every `halfLifeDays` from the day the group was listed.
 */
export function clickFeatures(snapshot: ClickSnapshot, keys: readonly GroupKey[]): Map<GroupKey, GroupFeatures> {
  const found = keys.map((key) => [key, snapshot.get(key) ?? UNKNOWN] as const)
  const days = found.reduce((sum, [, group]) => sum + group.recent.days, 0)
  const mean = days > 0 ? found.reduce((sum, [, group]) => sum + group.recent.decayed, 0) / days : 0
  return new Map(
    found.map(([key, group]) => {
      const inherited = Math.max(mean, ...group.previous.map((activity) => smoothedClicks(activity, mean)))
      const expected = mean + (inherited - mean) * decay(group.listedDays)
      return [key, { clicks: smoothedClicks(group.recent, expected), popular: isPopular(group.recent) }] as const
    })
  )
}
