import type { TrialRecord } from "./record"
import { pairedRatios, type RatioInterval, ratioInterval, type Summary, summarize } from "./stats"

/**
 * Compares trial records. Each group is one scenario at one concurrency and arrival mode. Absolute figures pool the raw
 * samples of each arm; ratios pair the arms round by round (B over A, below 1 means B is faster or smaller) and give
 * a 95% interval over rounds. Percentiles are never averaged.
 */
export type ArmReport = {
  variant: string
  revisions: string[]
  trials: number
  latency: Summary
  calls: number
  errors: number
  errorRate: number
  bytesMedian: number | null
  queriesPerCall: number | null
  peakRssBytes: number | null
  /** Highest RSS sampled during the measured calls (start-up excluded). */
  measuredRssBytes: number | null
  walBytesPerCall: number | null
  throughputPerSecond: number | null
  dropped: number
}

export type GroupReport = {
  scenario: string
  concurrency: number
  arrival: string
  arms: ArmReport[]
  /** Present when the group has exactly two arms. */
  ratios?: { p50: RatioInterval; p95: RatioInterval; p99: RatioInterval; queries: RatioInterval; bytes: RatioInterval }
  /** Output keys whose answers differ between the two arms (by hash). Null when not comparable. */
  parity?: { compared: number; differing: string[] } | null
}

const median = (values: number[]) => (values.length ? summarize(values).p50 : null)
const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null)

function arm(variant: string, records: TrialRecord[]): ArmReport {
  const durations = records.flatMap((r) => r.durationsMs)
  const calls = records.reduce((s, r) => s + r.callCount, 0)
  const errors = records.reduce((s, r) => s + r.errors, 0)
  const bytes = records.flatMap((r) => r.bytes.filter((b): b is number => b !== null))
  const queries = records.map((r) => r.queryCount).filter((q): q is number => q !== null)
  const wal = records.map((r) => num(r.meta.walBytes)).filter((w): w is number => w !== null)
  const rss = records.map((r) => r.peakRssBytes).filter((v): v is number => v !== null)
  const measuredRss = records.map((r) => num(r.meta.measuredPeakRssBytes)).filter((v): v is number => v !== null)
  const throughput = records.map((r) => num(r.meta.throughputPerSecond)).filter((v): v is number => v !== null)
  return {
    variant,
    revisions: [...new Set(records.map((r) => r.revision))],
    trials: records.length,
    latency: summarize(durations),
    calls,
    errors,
    errorRate: calls ? errors / calls : 0,
    bytesMedian: median(bytes),
    queriesPerCall: queries.length === records.length && calls ? queries.reduce((s, q) => s + q, 0) / calls : null,
    peakRssBytes: rss.length ? Math.max(...rss) : null,
    measuredRssBytes: measuredRss.length ? Math.max(...measuredRss) : null,
    walBytesPerCall: wal.length === records.length && calls ? wal.reduce((s, w) => s + w, 0) / calls : null,
    throughputPerSecond: median(throughput),
    dropped: records.reduce((s, r) => s + (num(r.meta.dropped) ?? 0), 0),
  }
}

const roundOf = (r: TrialRecord, fallback: number) => num(r.meta.round) ?? fallback

export function compareRecords(records: TrialRecord[]): GroupReport[] {
  const groups = new Map<string, TrialRecord[]>()
  for (const record of records) {
    const key = JSON.stringify([record.scenario, record.concurrency, String(record.meta.arrival ?? "burst")])
    groups.set(key, [...(groups.get(key) ?? []), record])
  }
  const reports: GroupReport[] = []
  for (const [key, group] of groups) {
    const [scenario, concurrency, arrival] = JSON.parse(key) as [string, number, string]
    const variants = [...new Set(group.map((r) => r.variant))]
    const byVariant = variants.map((v) => group.filter((r) => r.variant === v))
    const report: GroupReport = {
      scenario,
      concurrency,
      arrival,
      arms: variants.map((v, i) => arm(v, byVariant[i] as TrialRecord[])),
    }
    if (variants.length === 2) {
      const [a, b] = byVariant as [TrialRecord[], TrialRecord[]]
      const rounds = [...new Set(a.map((r, i) => roundOf(r, i)))]
        .map((round) => ({
          a: a.filter((r, i) => roundOf(r, i) === round),
          b: b.filter((r, i) => roundOf(r, i) === round),
        }))
        .filter((round) => round.a.length && round.b.length)
      const samples = rounds.map((round) => ({
        a: round.a.flatMap((r) => r.durationsMs),
        b: round.b.flatMap((r) => r.durationsMs),
      }))
      const perCall = (rs: TrialRecord[], value: (r: TrialRecord) => number | null) => {
        const calls = rs.reduce((s, r) => s + r.callCount, 0)
        const values = rs.map(value)
        return values.every((v) => v !== null) && calls ? values.reduce((s, v) => s + (v as number), 0) / calls : null
      }
      const ratioOf = (value: (r: TrialRecord) => number | null) =>
        ratioInterval(
          rounds.map((round) => {
            const x = perCall(round.a, value)
            const y = perCall(round.b, value)
            return x && y !== null ? y / x : Number.NaN
          })
        )
      report.ratios = {
        p50: ratioInterval(pairedRatios(samples, 0.5)),
        p95: ratioInterval(pairedRatios(samples, 0.95)),
        p99: ratioInterval(pairedRatios(samples, 0.99)),
        queries: ratioOf((r) => r.queryCount),
        bytes: ratioOf((r) => r.bytes.reduce<number>((s, v) => s + (v ?? 0), 0)),
      }
      const outputs = (rs: TrialRecord[]) => {
        const merged: Record<string, string> = {}
        for (const r of rs)
          for (const [k, h] of Object.entries((r.meta.outputs ?? {}) as Record<string, string>))
            merged[k] = merged[k] === undefined || merged[k] === h ? h : "varies"
        return merged
      }
      const [oa, ob] = [outputs(a), outputs(b)]
      const shared = Object.keys(oa).filter((k) => k in ob && oa[k] !== "varies" && ob[k] !== "varies")
      report.parity = shared.length
        ? { compared: shared.length, differing: shared.filter((k) => oa[k] !== ob[k]) }
        : null
    }
    reports.push(report)
  }
  return reports
}

const ms = (value: number) => (Number.isFinite(value) ? value.toFixed(2) : "–")
const x = (r: RatioInterval) =>
  Number.isFinite(r.ratio)
    ? `${r.ratio.toFixed(3)}×${Number.isFinite(r.low) ? ` [${r.low.toFixed(3)}, ${r.high.toFixed(3)}]` : ""}`
    : "–"
const mib = (bytes: number | null) => (bytes === null ? "–" : (bytes / 1024 / 1024).toFixed(1))

/** A Markdown report of the groups, absolute figures first, then the paired ratios. */
export function formatReport(groups: GroupReport[]): string {
  const lines = [
    "| scenario | conc | arrival | arm | revision | calls | p50 ms | p95 ms | p99 ms | errors | bytes/call | queries/call | WAL B/call | RSS MiB (calls / process) |",
    "|---|--:|---|---|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|",
  ]
  for (const g of groups)
    for (const a of g.arms)
      lines.push(
        `| ${g.scenario} | ${g.concurrency} | ${g.arrival} | ${a.variant} | ${a.revisions.map((r) => r.slice(0, 7) + (r.endsWith("-dirty") ? "+" : "")).join(",")} | ${a.calls} | ${ms(a.latency.p50)} | ${ms(a.latency.p95)} | ${ms(a.latency.p99)} | ${a.errors}${a.dropped ? ` (+${a.dropped} dropped)` : ""} | ${a.bytesMedian ?? "–"} | ${a.queriesPerCall?.toFixed(2) ?? "–"} | ${a.walBytesPerCall?.toFixed(0) ?? "–"} | ${mib(a.measuredRssBytes)} / ${mib(a.peakRssBytes)} |`
      )
  const paired = groups.filter((g) => g.ratios)
  if (paired.length) {
    lines.push(
      "",
      "Paired ratios B/A over rounds: geometric mean [95% CI]. Below 1 means B is faster or smaller.",
      "",
      "| scenario | conc | arrival | rounds | p50 | p95 | p99 | queries | bytes | output parity |",
      "|---|--:|---|--:|---|---|---|---|---|---|"
    )
    for (const g of paired) {
      const r = g.ratios as NonNullable<GroupReport["ratios"]>
      const parity =
        g.parity === null || g.parity === undefined
          ? "not comparable"
          : g.parity.differing.length
            ? `${g.parity.differing.length}/${g.parity.compared} inputs differ`
            : `${g.parity.compared} inputs equal`
      lines.push(
        `| ${g.scenario} | ${g.concurrency} | ${g.arrival} | ${r.p95.rounds} | ${x(r.p50)} | ${x(r.p95)} | ${x(r.p99)} | ${x(r.queries)} | ${x(r.bytes)} | ${parity} |`
      )
    }
  }
  return lines.join("\n")
}
