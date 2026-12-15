/**
 * A small Prometheus registry: counters, histograms and gauges rendered in the text exposition format (0.0.4).
 *
 * Written here rather than taken from prom-client so that it runs the same under Bun, Node and the production bundle,
 * and so that every metric has a hard cap on its label sets: past `maxSeries` a metric folds new label sets into one
 * `(overflow)` series and counts the overflow, instead of growing without bound.
 */

export type Labels = Readonly<Record<string, string>>

const OVERFLOW = "(overflow)"

type Kind = "counter" | "gauge" | "histogram"

type Series = { labels: string[]; value: number; buckets?: number[]; sum?: number }

const escapeLabel = (value: string) => value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")
const escapeHelp = (value: string) => value.replace(/\\/g, "\\\\").replace(/\n/g, "\\n")

function formatValue(value: number) {
  if (Number.isNaN(value)) return "NaN"
  if (value === Number.POSITIVE_INFINITY) return "+Inf"
  if (value === Number.NEGATIVE_INFINITY) return "-Inf"
  return String(value)
}

function formatLabels(names: readonly string[], values: readonly string[], extra?: [string, string]) {
  const pairs = names.map((name, i) => `${name}="${escapeLabel(values[i] ?? "")}"`)
  if (extra) pairs.push(`${extra[0]}="${escapeLabel(extra[1])}"`)
  return pairs.length ? `{${pairs.join(",")}}` : ""
}

abstract class Metric {
  protected readonly series = new Map<string, Series>()

  constructor(
    readonly registry: MetricsRegistry,
    readonly name: string,
    readonly help: string,
    readonly kind: Kind,
    readonly labelNames: readonly string[]
  ) {}

  protected seriesFor(labels: Labels | undefined): Series {
    const values = this.labelNames.map((name) => labels?.[name] ?? "")
    const key = values.join("\u0000")
    const found = this.series.get(key)
    if (found) return found
    if (this.series.size >= this.registry.maxSeries) {
      this.registry.overflowed(this.name)
      const overflowKey = this.labelNames.map(() => OVERFLOW).join("\u0000")
      const overflow = this.series.get(overflowKey)
      if (overflow) return overflow
      const created = this.create(this.labelNames.map(() => OVERFLOW))
      this.series.set(overflowKey, created)
      return created
    }
    const created = this.create(values)
    this.series.set(key, created)
    return created
  }

  protected create(labels: string[]): Series {
    return { labels, value: 0 }
  }

  /** Number of label sets held, for tests and the series cap. */
  get size() {
    return this.series.size
  }

  reset() {
    this.series.clear()
  }

  abstract render(constNames: readonly string[], constValues: readonly string[]): string[]
}

export class Counter extends Metric {
  inc(labels?: Labels, by = 1) {
    if (!Number.isFinite(by) || by < 0) return
    this.seriesFor(labels).value += by
  }

  /** The current value for a label set, for tests. */
  get(labels?: Labels) {
    const key = this.labelNames.map((name) => labels?.[name] ?? "").join("\u0000")
    return this.series.get(key)?.value ?? 0
  }

  render(constNames: readonly string[], constValues: readonly string[]) {
    const names = [...this.labelNames, ...constNames]
    return [...this.series.values()].map(
      (s) => `${this.name}${formatLabels(names, [...s.labels, ...constValues])} ${formatValue(s.value)}`
    )
  }
}

export class Gauge extends Metric {
  set(labels: Labels | undefined, value: number) {
    if (!Number.isFinite(value)) return
    this.seriesFor(labels).value = value
  }

  get(labels?: Labels) {
    const key = this.labelNames.map((name) => labels?.[name] ?? "").join("\u0000")
    return this.series.get(key)?.value
  }

  render(constNames: readonly string[], constValues: readonly string[]) {
    const names = [...this.labelNames, ...constNames]
    return [...this.series.values()].map(
      (s) => `${this.name}${formatLabels(names, [...s.labels, ...constValues])} ${formatValue(s.value)}`
    )
  }
}

export class Histogram extends Metric {
  constructor(
    registry: MetricsRegistry,
    name: string,
    help: string,
    labelNames: readonly string[],
    readonly bounds: readonly number[]
  ) {
    super(registry, name, help, "histogram", labelNames)
  }

  protected override create(labels: string[]): Series {
    return { labels, value: 0, sum: 0, buckets: this.bounds.map(() => 0) }
  }

  observe(labels: Labels | undefined, value: number) {
    if (!Number.isFinite(value) || value < 0) return
    const s = this.seriesFor(labels)
    s.value++
    s.sum = (s.sum ?? 0) + value
    const buckets = s.buckets as number[]
    for (let i = 0; i < this.bounds.length; i++) if (value <= (this.bounds[i] as number)) buckets[i]++
  }

  /** Count and sum for a label set, for tests. */
  get(labels?: Labels) {
    const key = this.labelNames.map((name) => labels?.[name] ?? "").join("\u0000")
    const s = this.series.get(key)
    return s ? { count: s.value, sum: s.sum ?? 0, buckets: [...(s.buckets ?? [])] } : undefined
  }

  render(constNames: readonly string[], constValues: readonly string[]) {
    const names = [...this.labelNames, ...constNames]
    const lines: string[] = []
    for (const s of this.series.values()) {
      const values = [...s.labels, ...constValues]
      this.bounds.forEach((bound, i) => {
        lines.push(`${this.name}_bucket${formatLabels(names, values, ["le", formatValue(bound)])} ${s.buckets?.[i]}`)
      })
      lines.push(`${this.name}_bucket${formatLabels(names, values, ["le", "+Inf"])} ${s.value}`)
      lines.push(`${this.name}_sum${formatLabels(names, values)} ${formatValue(s.sum ?? 0)}`)
      lines.push(`${this.name}_count${formatLabels(names, values)} ${s.value}`)
    }
    return lines
  }
}

type Collected = { labels?: Labels; value: number }

/** A gauge read when the registry renders, e.g. the age of the access snapshot. */
class CallbackGauge {
  constructor(
    readonly name: string,
    readonly help: string,
    readonly labelNames: readonly string[],
    readonly read: () => Collected[] | number | undefined
  ) {}

  render(constNames: readonly string[], constValues: readonly string[]): string[] {
    let collected: Collected[] | number | undefined
    try {
      collected = this.read()
    } catch {
      return []
    }
    if (collected === undefined) return []
    const rows = typeof collected === "number" ? [{ value: collected }] : collected
    const names = [...this.labelNames, ...constNames]
    return rows
      .filter((row) => Number.isFinite(row.value))
      .map((row) => {
        const values = [...this.labelNames.map((name) => row.labels?.[name] ?? ""), ...constValues]
        return `${this.name}${formatLabels(names, values)} ${formatValue(row.value)}`
      })
  }
}

const METRIC_NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/
const LABEL_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/

export class MetricsRegistry {
  private readonly metrics = new Map<string, Metric | CallbackGauge>()
  private readonly overflow: Counter
  readonly maxSeries: number
  private readonly constNames: string[]
  private readonly constValues: string[]

  /**
   * @param options.maxSeries label sets each metric may hold before new ones fold into `(overflow)`.
   * @param options.constLabels labels added to every series (`release`), not counted against the cap.
   */
  constructor(options: { maxSeries?: number; constLabels?: Labels } = {}) {
    this.maxSeries = options.maxSeries ?? 2000
    this.constNames = Object.keys(options.constLabels ?? {})
    this.constValues = Object.values(options.constLabels ?? {})
    this.overflow = this.counter(
      "pn_telemetry_series_overflow_total",
      "Observations folded into an (overflow) series because a metric reached its label-set cap.",
      ["metric"]
    )
  }

  private register<T extends Metric | CallbackGauge>(metric: T): T {
    if (!METRIC_NAME.test(metric.name)) throw new Error(`Invalid metric name ${metric.name}`)
    for (const label of metric.labelNames)
      if (!LABEL_NAME.test(label) || label === "le" || this.constNames.includes(label))
        throw new Error(`Invalid label ${label} on ${metric.name}`)
    const existing = this.metrics.get(metric.name)
    if (existing) {
      if (existing.constructor !== metric.constructor) throw new Error(`Metric ${metric.name} registered twice`)
      return existing as T
    }
    this.metrics.set(metric.name, metric)
    return metric
  }

  counter(name: string, help: string, labelNames: readonly string[] = []) {
    return this.register(new Counter(this, name, help, "counter", labelNames))
  }

  gauge(name: string, help: string, labelNames: readonly string[] = []) {
    return this.register(new Gauge(this, name, help, "gauge", labelNames))
  }

  histogram(name: string, help: string, labelNames: readonly string[], buckets: readonly number[]) {
    const sorted = [...buckets].sort((a, b) => a - b)
    return this.register(new Histogram(this, name, help, labelNames, sorted))
  }

  /** A gauge whose value is read at render time. A throwing reader leaves the gauge out of that scrape. */
  gaugeCallback(name: string, help: string, read: CallbackGauge["read"], labelNames: readonly string[] = []) {
    return this.register(new CallbackGauge(name, help, labelNames, read))
  }

  overflowed(metric: string) {
    if (metric !== this.overflow.name) this.overflow.inc({ metric })
  }

  /** The text exposition format, one block per metric with its HELP and TYPE. */
  render(): string {
    const out: string[] = []
    for (const metric of this.metrics.values()) {
      const kind = metric instanceof CallbackGauge ? "gauge" : metric.kind
      const lines = metric.render(this.constNames, this.constValues)
      if (!lines.length) continue
      out.push(`# HELP ${metric.name} ${escapeHelp(metric.help)}`, `# TYPE ${metric.name} ${kind}`, ...lines)
    }
    return `${out.join("\n")}\n`
  }

  /** Clears every value, keeping the registrations (tests). */
  reset() {
    for (const metric of this.metrics.values()) if (!(metric instanceof CallbackGauge)) metric.reset()
  }
}

/** Seconds; covers fast reads through the 255 s long-request ceiling. */
export const DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 255] as const
/** Bytes, 256 B to 16 MiB. */
export const BYTES_BUCKETS = [256, 1024, 4096, 16_384, 65_536, 262_144, 1_048_576, 4_194_304, 16_777_216] as const
