/**
 * Statistics for trial records. Percentiles are computed on raw samples (nearest rank), never averaged across trials:
 * absolute figures pool every sample of an arm, and comparisons pair the two arms within each round and summarize the
 * per-round ratios.
 */

/** Nearest-rank percentile of ascending `sorted`, `q` in (0, 1]. */
export function percentile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return Number.NaN
  const rank = Math.max(1, Math.ceil(q * sorted.length))
  return sorted[Math.min(rank, sorted.length) - 1] as number
}

export type Summary = { n: number; p50: number; p95: number; p99: number; mean: number; max: number }

export function summarize(samples: readonly number[]): Summary {
  const sorted = samples.toSorted((a, b) => a - b)
  const mean = sorted.reduce((sum, value) => sum + value, 0) / (sorted.length || 1)
  return {
    n: sorted.length,
    p50: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
    p99: percentile(sorted, 0.99),
    mean: sorted.length ? mean : Number.NaN,
    max: sorted.length ? (sorted.at(-1) as number) : Number.NaN,
  }
}

// Two-sided 95% Student t quantiles by degrees of freedom; 1.96 beyond the table.
const T95 = [
  12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.16, 2.145, 2.131, 2.12, 2.11,
  2.101, 2.093, 2.086, 2.08, 2.074, 2.069, 2.064, 2.06, 2.056, 2.052, 2.048, 2.045, 2.042,
]
export const t95 = (df: number) => (df >= 1 ? (T95[df - 1] ?? 1.96) : Number.NaN)

export type RatioInterval = {
  /** Geometric mean of the per-round ratios B/A; below 1 means B is faster. */
  ratio: number
  /** 95% confidence interval of that geometric mean over rounds (t on log ratios); NaN with fewer than two rounds. */
  low: number
  high: number
  rounds: number
}

/** Summarizes per-round ratios (candidate / control) as a geometric mean with a 95% t-interval on their logs. */
export function ratioInterval(ratios: readonly number[]): RatioInterval {
  const logs = ratios.filter((r) => Number.isFinite(r) && r > 0).map(Math.log)
  const k = logs.length
  if (k === 0) return { ratio: Number.NaN, low: Number.NaN, high: Number.NaN, rounds: 0 }
  const mean = logs.reduce((s, v) => s + v, 0) / k
  if (k < 2) return { ratio: Math.exp(mean), low: Number.NaN, high: Number.NaN, rounds: k }
  const sd = Math.sqrt(logs.reduce((s, v) => s + (v - mean) ** 2, 0) / (k - 1))
  const half = t95(k - 1) * (sd / Math.sqrt(k))
  return { ratio: Math.exp(mean), low: Math.exp(mean - half), high: Math.exp(mean + half), rounds: k }
}

/** Paired per-round ratio of a percentile: `q` of B's samples over `q` of A's, for each round both arms ran. */
export function pairedRatios(
  rounds: ReadonlyArray<{ a: readonly number[]; b: readonly number[] }>,
  q: number
): number[] {
  return rounds
    .filter((round) => round.a.length > 0 && round.b.length > 0)
    .map(
      (round) =>
        percentile(
          round.b.toSorted((x, y) => x - y),
          q
        ) /
        percentile(
          round.a.toSorted((x, y) => x - y),
          q
        )
    )
}

/** Deterministic 32-bit PRNG (mulberry32), for synthetic data and call schedules. */
export function prng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Draws 1..n with probability proportional to 1/rank^s (rank 1 the most popular), from a uniform `random`. */
export function zipf(n: number, s: number, random: () => number): () => number {
  const weights = Array.from({ length: n }, (_, i) => 1 / (i + 1) ** s)
  const total = weights.reduce((sum, w) => sum + w, 0)
  const cumulative: number[] = []
  let acc = 0
  for (const w of weights) {
    acc += w / total
    cumulative.push(acc)
  }
  return () => {
    const u = random()
    let lo = 0
    let hi = n - 1
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if ((cumulative[mid] as number) < u) lo = mid + 1
      else hi = mid
    }
    return lo + 1
  }
}
