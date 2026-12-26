import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ClickData, DayClicks, GroupClicks } from "@/groups/clicks"
import type { GroupKey } from "@/groups/ranking"

vi.hoisted(() => {
  Object.assign(process.env, {
    NODE_ENV: "test",
    LOG_LEVEL: "silent",
    ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    DB_HOST: "localhost",
    DB_USER: "postgres",
    DB_PASS: "postgres",
  })
})
const log = vi.hoisted(() => ({ error: vi.fn(), warn: vi.fn(), debug: vi.fn(), info: vi.fn() }))
vi.mock("@/logger", () => ({ logger: log }))
const db = vi.hoisted(() => ({ $client: { begin: vi.fn() } }))
vi.mock("@/db", async () => ({
  DB: db,
  SCHEMA: {
    COMMON: (await import("@/db/schema/common")).schema,
    TG: (await import("@/db/schema/tg")).schema,
    WA: (await import("@/db/schema/wa")).schema,
  },
}))

const { CLICKS, clickActivity, clickFeatures, clickSnapshot, previousCohort, smoothedClicks } = await import(
  "@/groups/clicks"
)
const { createClickSignals, groupSignals } = await import("@/groups/signals")
const { noSignals } = await import("@/groups/ranking")
const { env } = await import("@/env")

const COURSE = "didattica.ing-ind-inf.lt.ingegneria-informatica"
/** The same clicks on each of the last `days` days. */
const steady = (clicks: number, days: number = CLICKS.windowDays): DayClicks[] =>
  Array.from({ length: days }, (_, age) => ({ age, clicks }))
const group = (extra: Partial<GroupClicks> = {}): GroupClicks => ({
  listedDays: 1000,
  cohorts: [],
  recent: [],
  lastYear: [],
  ...extra,
})
const features = (groups: Record<string, GroupClicks>, collectedDays = 1000) => {
  const keyed = new Map(Object.entries(groups) as [GroupKey, GroupClicks][])
  const found = clickFeatures(clickSnapshot({ groups: keyed, collectedDays }), [...keyed.keys()])
  return (key: GroupKey) => found.get(key)?.clicks ?? Number.NaN
}

beforeEach(() => {
  vi.clearAllMocks()
  Object.assign(env, { GROUPS_CLICK_SIGNALS: "off" })
})

describe("a group's clicks", () => {
  it("count half after each half-life", () => {
    const at = (age: number) => clickActivity([{ age, clicks: 4 }], 1000).decayed
    expect(at(0)).toBe(4)
    expect(at(CLICKS.halfLifeDays)).toBeCloseTo(2)
    expect(at(2 * CLICKS.halfLifeDays)).toBeCloseTo(1)
  })

  it("give the daily number back when they are steady", () => {
    const activity = clickActivity(steady(20), 1000)
    expect(activity.decayed / activity.days).toBeCloseTo(20)
    expect(activity.clicks).toBe(600)
  })

  it("cap a single day's spike, but not a steady high number", () => {
    expect(clickActivity([{ age: 3, clicks: 5000 }], 1000).clicks).toBe(CLICKS.spikeFloor)
    // Next to 10 on the other days, a day counts at most 30.
    const spiked = steady(10).map((day) => (day.age === 3 ? { ...day, clicks: 5000 } : day))
    expect(clickActivity(spiked, 1000).clicks).toBeCloseTo(29 * 10 + 30)
    // The first day of a new group has no other days to compare with.
    expect(clickActivity([{ age: 0, clicks: 300 }], 1).clicks).toBe(CLICKS.spikeFloor)
  })

  it("cap a spike that covers two days or more, on a group little used otherwise", () => {
    for (const clicks of [50, 150, 5000])
      for (const days of [2, 3, 7])
        expect(clickActivity(steady(clicks, days), 1000).clicks).toBe(days * CLICKS.spikeFloor)
    // Also in a group's first days, when there is little to compare with.
    for (const listed of [2, 3, 4]) expect(clickActivity(steady(5000, 2), listed).clicks).toBe(2 * CLICKS.spikeFloor)
    const spiked = steady(10).map((day) => (day.age < 2 ? { ...day, clicks: 5000 } : day))
    expect(clickActivity(spiked, 1000).clicks).toBe(28 * 10 + 2 * 30)
  })

  it("count a rise in full once it has lasted for more than half of the days", () => {
    expect(clickActivity(steady(50, 14), 1000).clicks).toBe(14 * CLICKS.spikeFloor)
    expect(clickActivity(steady(50, 17), 1000).clicks).toBe(17 * 50)
    expect(clickActivity(steady(50, 3), 3).clicks).toBe(3 * 50)
  })

  it("don't let a spike pass a group clicked every day", () => {
    const clicks = features({
      "tg:1": group({ recent: [{ age: 0, clicks: 5000 }] }),
      "tg:2": group({ recent: steady(2) }),
    })
    expect(clicks("tg:2")).toBeGreaterThan(clicks("tg:1"))
  })
})

describe("shrinkage", () => {
  it("pulls towards the expected clicks, more with fewer days", () => {
    const pull = (days: number) => 10 - smoothedClicks(clickActivity(steady(10, days), days), 1)
    expect(pull(1)).toBeGreaterThan(pull(5))
    expect(pull(5)).toBeGreaterThan(pull(30))
    expect(pull(30)).toBeGreaterThan(0)
  })

  it("puts a group listed today at the average of those found with it, and keeps the order by clicks", () => {
    const clicks = features({
      "tg:1": group({ recent: steady(9) }),
      "tg:2": group({ recent: steady(3) }),
      "tg:3": group(),
      "wa:3": group({ listedDays: 0 }),
    })
    expect(clicks("wa:3")).toBeCloseTo(4)
    expect(clicks("tg:1")).toBeGreaterThan(clicks("wa:3"))
    expect(clicks("wa:3")).toBeGreaterThan(clicks("tg:2"))
    expect(clicks("tg:2")).toBeGreaterThan(clicks("tg:3"))
  })

  it("doesn't read the days before the first stored total as days without clicks", () => {
    const one = { "tg:1": group({ recent: steady(6, 3) }) }
    expect(features(one, 3)("tg:1")).toBeCloseTo(6)
    expect(features(one)("tg:1")).toBeLessThan(2)
  })

  it("is neutral for a group the snapshot doesn't know, and without any click", () => {
    expect([...clickFeatures(new Map(), ["tg:1"])]).toEqual([["tg:1", { clicks: 0, popular: false }]])
    expect(features({ "tg:1": group() })("tg:1")).toBe(0)
  })
})

describe("a new cohort", () => {
  const cohort = (years: string, extra: Partial<GroupClicks>) => group({ cohorts: [`${COURSE}.${years}`], ...extra })

  it("follows the label of the same course", () => {
    expect(previousCohort(`${COURSE}.27-28`)).toBe(`${COURSE}.26-27`)
    expect(previousCohort(`${COURSE}.00-01`)).toBe(`${COURSE}.99-00`)
    expect(previousCohort(COURSE)).toBeNull()
  })

  it("starts from what the previous one got a year earlier, on any platform", () => {
    const clicks = features({
      "wa:1": cohort("27-28", { listedDays: 0 }),
      "tg:2": cohort("26-27", { listedDays: 400, lastYear: steady(40) }),
      "tg:3": group({ recent: steady(1) }),
      "tg:4": group({ listedDays: 0, cohorts: ["didattica.design.lt.design.27-28"] }),
    })
    expect(clicks("wa:1")).toBeGreaterThan(20)
    expect(clicks("tg:4")).toBeLessThan(1)
    // Last year's clicks are a start for the new cohort, not for the group that got them.
    expect(clicks("tg:2")).toBeLessThan(1)
  })

  it("starts from its present clicks in the first year of counting", () => {
    const clicks = features({
      "tg:1": cohort("27-28", { listedDays: 0 }),
      "tg:2": cohort("26-27", { recent: steady(12) }),
      "tg:3": group(),
    })
    expect(clicks("tg:1")).toBeGreaterThan(9)
  })

  it("loses that start with time, and never falls below the average for it", () => {
    const startAfter = (listedDays: number, previous: DayClicks[]) =>
      features({
        "tg:1": cohort("27-28", { listedDays }),
        "tg:2": cohort("26-27", { lastYear: previous }),
        "tg:3": group({ recent: steady(2) }),
      })("tg:1")
    expect(startAfter(5, steady(40))).toBeLessThan(startAfter(0, steady(40)) / 2)
    expect(startAfter(200, steady(40))).toBeCloseTo(startAfter(200, []))
    expect(startAfter(0, [{ age: 0, clicks: 1 }])).toBeCloseTo(startAfter(0, []))
  })
})

describe("popular", () => {
  const popular = (recent: DayClicks[]) =>
    clickFeatures(clickSnapshot({ groups: new Map([["tg:1", group({ recent })]]), collectedDays: 1000 }), ["tg:1"]).get(
      "tg:1"
    )?.popular

  it("needs 10 clicks in the window, on 5 different days", () => {
    expect(CLICKS.popular).toBe(10)
    expect(popular(steady(1, 9))).toBe(false)
    expect(popular(steady(1, 10))).toBe(true)
    expect(popular([{ age: 0, clicks: 5000 }])).toBe(false)
    for (const days of [2, 3, 4]) expect(popular(steady(5000, days))).toBe(false)
    expect(popular(steady(2, 5))).toBe(true)
    // A day stored without clicks isn't one of them.
    expect(popular([...steady(5000, 4), { age: 4, clicks: 0 }])).toBe(false)
    expect(popular([])).toBe(false)
  })
})

describe("the signals of a process", () => {
  const data = (clicks: number): ClickData => ({
    groups: new Map([["tg:1", group({ recent: steady(clicks) })]]),
    collectedDays: 1000,
  })

  it("are none when the switch is off, without reading what is stored", async () => {
    expect(env.GROUPS_CLICK_SIGNALS).toBe("off")
    expect(groupSignals()).toBe(noSignals)
    expect(await groupSignals().features(["tg:1"])).toEqual(new Map())
    expect(db.$client.begin).not.toHaveBeenCalled()
    Object.assign(env, { GROUPS_CLICK_SIGNALS: "on" })
    db.$client.begin.mockResolvedValue([])
    await groupSignals().features(["tg:1"])
    expect(db.$client.begin).toHaveBeenCalled()
  })

  it("read the clicks once for simultaneous searches, and again after 10 minutes without waiting", async () => {
    let now = 0
    const load = vi.fn(async () => data(1 + now))
    const signals = createClickSignals({ load, now: () => new Date(now) })
    const clicks = async () => (await signals.features(["tg:1"])).get("tg:1")?.clicks
    await Promise.all([clicks(), clicks(), clicks()])
    now = 9 * 60_000
    expect(await clicks()).toBeCloseTo(1)
    expect(load).toHaveBeenCalledTimes(1)
    now = 10 * 60_000
    expect(await clicks()).toBeCloseTo(1)
    await vi.waitFor(async () => expect(await clicks()).toBeCloseTo(1 + now))
    expect(load).toHaveBeenCalledTimes(2)
    await signals.features([])
    expect(load).toHaveBeenCalledTimes(2)
  })

  it("never fail a search: neutral at first, then the last ones read", async () => {
    let now = 0
    const load = vi.fn<() => Promise<ClickData>>().mockRejectedValue(new Error("down"))
    const signals = createClickSignals({ load, now: () => new Date(now) })
    expect(await signals.features(["tg:1"])).toEqual(new Map())
    await signals.features(["tg:1"])
    expect(load).toHaveBeenCalledTimes(1)
    expect(log.warn).toHaveBeenCalledTimes(1)
    now = 60_000
    load.mockResolvedValueOnce(data(3))
    expect((await signals.features(["tg:1"])).get("tg:1")?.clicks).toBeCloseTo(3)
    now += 10 * 60_000
    await signals.features(["tg:1"])
    await vi.waitFor(() => expect(log.warn).toHaveBeenCalledTimes(2))
    expect((await signals.features(["tg:1"])).get("tg:1")?.clicks).toBeCloseTo(3)
    expect(load).toHaveBeenCalledTimes(3)
  })

  it("don't hold a search when the read never ends, and read again later", async () => {
    let now = 0
    const signals: AbortSignal[] = []
    const load = vi.fn((_: Date, signal: AbortSignal) => {
      signals.push(signal)
      return new Promise<ClickData>(() => {})
    })
    const clicks = createClickSignals({ load, now: () => new Date(now), readLimitMs: 20 })
    expect(await Promise.all([clicks.features(["tg:1"]), clicks.features(["tg:1"])])).toEqual([new Map(), new Map()])
    expect(load).toHaveBeenCalledTimes(1)
    expect(signals[0].aborted).toBe(true)
    expect(log.warn).toHaveBeenCalledTimes(1)
    now = 60_000
    load.mockResolvedValueOnce(data(3))
    expect((await clicks.features(["tg:1"])).get("tg:1")?.clicks).toBeCloseTo(3)
  })
})
