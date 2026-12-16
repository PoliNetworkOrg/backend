import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { parseTrialRecords, TRIAL_RECORD_FIXTURE, type TrialRecord, trialRecordSchema } from "../scripts/bench/record"
import { compareRecords, formatReport } from "../scripts/bench/report"
import { sanitizePlan } from "../scripts/bench/sanitize"
import { datasetShape, SCENARIO_NAMES, scenario } from "../scripts/bench/scenarios"
import { pairedRatios, percentile, prng, ratioInterval, summarize, zipf } from "../scripts/bench/stats"

const fixture = JSON.parse(readFileSync(TRIAL_RECORD_FIXTURE, "utf8"))

const record = (
  variant: string,
  round: number,
  durationsMs: number[],
  extra: Partial<TrialRecord> = {}
): TrialRecord => ({
  ...trialRecordSchema.parse(fixture),
  variant,
  durationsMs,
  callCount: durationsMs.length,
  bytes: durationsMs.map(() => 100),
  queryCount: durationsMs.length,
  meta: { round, outputs: { list: "aa" } },
  ...extra,
})

describe("trial record", () => {
  it("accepts the checked-in fixture with every frozen field", () => {
    const parsed = trialRecordSchema.parse(fixture)
    for (const key of [
      "scenario",
      "revision",
      "seed",
      "variant",
      "concurrency",
      "callCount",
      "errors",
      "durationsMs",
      "bytes",
      "queryCount",
      "peakRssBytes",
    ])
      expect(parsed).toHaveProperty(key)
  })

  it("names the line of an invalid record in JSON Lines", () => {
    const { durationsMs: _, ...missing } = fixture
    const text = `${JSON.stringify(fixture)}\n\n${JSON.stringify(missing)}\n`
    expect(() => parseTrialRecords(text)).toThrow(/line 3/)
    expect(parseTrialRecords(JSON.stringify(fixture))).toHaveLength(1)
    expect(trialRecordSchema.safeParse({ ...fixture, durationsMs: [-1] }).success).toBe(false)
  })
})

describe("statistics", () => {
  it("uses nearest-rank percentiles", () => {
    const sorted = Array.from({ length: 60 }, (_, i) => i + 1)
    expect(percentile(sorted, 0.5)).toBe(30)
    expect(percentile(sorted, 0.95)).toBe(57)
    expect(percentile(sorted, 0.99)).toBe(60)
    expect(summarize([3, 1, 2])).toMatchObject({ n: 3, p50: 2, max: 3 })
  })

  it("pairs arms per round and gives an interval over rounds", () => {
    const rounds = [
      { a: [10, 10, 10], b: [5, 5, 5] },
      { a: [20, 20, 20], b: [10, 10, 10] },
    ]
    expect(pairedRatios(rounds, 0.95)).toEqual([0.5, 0.5])
    const constant = ratioInterval([0.5, 0.5])
    expect(constant.ratio).toBeCloseTo(0.5)
    expect(constant.low).toBeCloseTo(0.5)
    const spread = ratioInterval([0.4, 0.6, 0.5])
    expect(spread.low).toBeLessThan(spread.ratio)
    expect(spread.high).toBeGreaterThan(spread.ratio)
    expect(Number.isNaN(ratioInterval([0.5]).low)).toBe(true)
  })

  it("draws deterministic schedules", () => {
    expect(Array.from({ length: 3 }, prng(7))).toEqual(Array.from({ length: 3 }, prng(7)))
    const draw = zipf(100, 1.1, prng(1))
    const draws = Array.from({ length: 2000 }, draw)
    expect(Math.min(...draws)).toBeGreaterThanOrEqual(1)
    expect(Math.max(...draws)).toBeLessThanOrEqual(100)
    expect(draws.filter((d) => d === 1).length).toBeGreaterThan(draws.filter((d) => d === 50).length)
  })
})

describe("scenarios", () => {
  it("send the same call sequence for a seed", () => {
    for (const name of SCENARIO_NAMES) {
      const s = scenario(name)
      const context = { seed: 3, shape: datasetShape("smoke"), has: () => false, options: { skew: true } }
      const first = s.plan(context)
      const second = s.plan(context)
      expect(Array.from({ length: 20 }, (_, i) => first(i))).toEqual(Array.from({ length: 20 }, (_, i) => second(i)))
    }
  })

  it("use the Admin totals only when the revision has all four", () => {
    const overview = scenario("admin.overview")
    const shape = datasetShape("smoke")
    const lists = overview.plan({ seed: 1, shape, has: (p) => p === "tg.groups.count", options: {} })(0)
    expect(lists.procedures.map((p) => p.path)).toContain("tg.users.getAll")
    const counts = overview.plan({ seed: 1, shape, has: () => true, options: {} })(0)
    expect(counts.procedures.map((p) => p.path)).toEqual([
      "tg.groups.count",
      "tg.users.storedCount",
      "web.reports.pendingCount",
      "tg.grants.activeCount",
    ])
  })

  it("scale every data size but the label set", () => {
    expect(datasetShape("full", 10)).toMatchObject({ messages: 5_000_000, users: 100_000, labels: 100 })
  })
})

describe("comparison", () => {
  it("reports pooled percentiles, paired ratios and output parity", () => {
    const records = [
      record("A", 0, [10, 11, 12]),
      record("B", 0, [5, 6, 6]),
      record("B", 1, [6, 6, 7], { meta: { round: 1, outputs: { list: "bb" } } }),
      record("A", 1, [12, 12, 13]),
    ]
    const [group] = compareRecords(records)
    expect(group?.arms.map((a) => [a.variant, a.latency.n, a.latency.p95])).toEqual([
      ["A", 6, 13],
      ["B", 6, 7],
    ])
    expect(group?.ratios?.p95.rounds).toBe(2)
    expect(group?.ratios?.p95.ratio).toBeLessThan(1)
    // B answered differently across rounds: not comparable.
    expect(group?.parity).toBeNull()
    expect(formatReport(compareRecords(records))).toContain("| people.courses | 4 | burst | A |")
  })

  it("flags answers that differ between arms", () => {
    const [group] = compareRecords([
      record("A", 0, [1]),
      record("B", 0, [1], { meta: { round: 0, outputs: { list: "bb" } } }),
    ])
    expect(group?.parity).toEqual({ compared: 1, differing: ["list"] })
  })
})

describe("plan sanitizing", () => {
  it("drops literals and keeps the plan", () => {
    const plan = [{ Plan: { "Node Type": "Seq Scan", Filter: "(title = 'Mario Rossi'::text)", "Actual Rows": 3 } }]
    expect(sanitizePlan(plan)).toEqual([
      { Plan: { "Node Type": "Seq Scan", Filter: "(title = '?'::text)", "Actual Rows": 3 } },
    ])
  })
})
