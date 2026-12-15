import { INELIGIBLE_OUTCOMES, UNEXPECTED_OUTCOMES } from "./outcome"

/**
 * Prometheus recording and alerting rules for the backend, generated from the constants below so that the tested
 * thresholds and the deployed file cannot drift: `tests/telemetry-alerts.test.ts` checks the committed
 * `docs/operations/prometheus/backend-rules.yaml` against `renderRules()`.
 *
 * Regenerate with `bun src/telemetry/alerts.ts > docs/operations/prometheus/backend-rules.yaml`.
 *
 * The objective is a proposal: 99.9% of eligible calls succeed over 30 days. Denials, cancellations and invalid input
 * are not eligible (a burst of denials must not make the service look healthier); errors, timeouts and unavailable
 * dependencies spend the budget. Multi-window burn-rate alerts follow the SRE workbook: page when both windows of a
 * pair burn faster than `factor` × the budget (critical for the two fast pairs, as the plan pages on them).
 */

export const SLO_TARGET = 0.999
export const ERROR_BUDGET = 1 - SLO_TARGET
export const JOB = "polinetwork-backend"
/** Eligible calls an hour below which burn-rate alerts stay quiet; quiet paths are covered by synthetic reads. */
export const MIN_ELIGIBLE_PER_HOUR = 30

/** The cluster's Alertmanager convention: `critical` notifies with a 1 h repeat and mutes the same `warning`. */
export type Severity = "critical" | "warning"
export type BurnWindow = { severity: Severity; long: string; short: string; factor: number }

export const BURN_WINDOWS: readonly BurnWindow[] = [
  { severity: "critical", long: "1h", short: "5m", factor: 14.4 },
  { severity: "critical", long: "6h", short: "30m", factor: 6 },
  { severity: "warning", long: "1d", short: "2h", factor: 3 },
  { severity: "warning", long: "3d", short: "6h", factor: 1 },
]

export const WINDOW_MINUTES: Record<string, number> = {
  "5m": 5,
  "30m": 30,
  "1h": 60,
  "2h": 120,
  "6h": 360,
  "1d": 1440,
  "3d": 4320,
}

/** Burn-rate threshold of a window pair, as an error fraction (14.4 × 0.1% = 1.44%). */
export const threshold = (window: BurnWindow) => Number((window.factor * ERROR_BUDGET).toFixed(6))

/**
 * Which severities fire for the given error fractions per window and eligible volume, exactly as the rules decide.
 * Used by the threshold tests; a window without traffic has a NaN fraction, which never fires (as in PromQL).
 */
export function firing(ratios: Readonly<Record<string, number>>, eligiblePerHour: number): Severity[] {
  if (eligiblePerHour < MIN_ELIGIBLE_PER_HOUR) return []
  const fired = BURN_WINDOWS.filter((w) => {
    const long = ratios[w.long] ?? Number.NaN
    const short = ratios[w.short] ?? Number.NaN
    return long > threshold(w) && short > threshold(w)
  }).map((w) => w.severity)
  return [...new Set(fired)]
}

const REPO = "https://github.com/PoliNetworkOrg/backend/blob/main/docs/operations"
const RUNBOOK = `${REPO}/incident-runbook.md`

const eligibleSelector = `job="${JOB}",outcome!~"${INELIGIBLE_OUTCOMES.join("|")}"`
const errorSelector = `job="${JOB}",outcome=~"${UNEXPECTED_OUTCOMES.join("|")}"`

type Rule =
  | { record: string; expr: string }
  | {
      alert: string
      expr: string
      for?: string
      labels: Record<string, string>
      annotations: Record<string, string>
    }

function quote(value: string) {
  return JSON.stringify(value)
}

function renderRule(rule: Rule): string {
  if ("record" in rule) return `      - record: ${rule.record}\n        expr: ${rule.expr}\n`
  const lines = [`      - alert: ${rule.alert}`, `        expr: ${rule.expr}`]
  if (rule.for) lines.push(`        for: ${rule.for}`)
  lines.push("        labels:")
  for (const [key, value] of Object.entries(rule.labels)) lines.push(`          ${key}: ${quote(value)}`)
  lines.push("        annotations:")
  for (const [key, value] of Object.entries(rule.annotations)) lines.push(`          ${key}: ${quote(value)}`)
  return `${lines.join("\n")}\n`
}

export function renderRules(options: { grafanaUrl?: string } = {}): string {
  const dashboard = options.grafanaUrl ?? "https://monitoring.polinetwork.org/d/pn-backend"
  const common = (severity: Severity, anchor: string, mitigation: string) => ({
    labels: { severity, service: JOB, team: "backend" },
    annotations: {
      runbook_url: `${RUNBOOK}#${anchor}`,
      dashboard_url: dashboard,
      owner: "backend on-call; fallback contacts in the runbook",
      mitigation,
    },
  })

  const windows = [...new Set(BURN_WINDOWS.flatMap((w) => [w.short, w.long]))]
  const recording: Rule[] = windows.flatMap((window) => [
    {
      record: `pn:rpc_eligible:rate${window}`,
      expr: `sum by (caller, release) (rate(pn_rpc_calls_total{${eligibleSelector}}[${window}]))`,
    },
    {
      record: `pn:rpc_errors:rate${window}`,
      expr: `sum by (caller, release) (rate(pn_rpc_calls_total{${errorSelector}}[${window}]))`,
    },
    { record: `pn:rpc_error_ratio:rate${window}`, expr: `pn:rpc_errors:rate${window} / pn:rpc_eligible:rate${window}` },
  ])
  recording.push(
    {
      record: "pn:rpc_latency_seconds:p95_5m",
      expr: `histogram_quantile(0.95, sum by (le, procedure, caller) (rate(pn_rpc_call_duration_seconds_bucket{job="${JOB}"}[5m])))`,
    },
    {
      record: "pn:rpc_latency_seconds:p99_5m",
      expr: `histogram_quantile(0.99, sum by (le, procedure, caller) (rate(pn_rpc_call_duration_seconds_bucket{job="${JOB}"}[5m])))`,
    }
  )

  const burn: Rule[] = BURN_WINDOWS.map((w) => {
    const limit = threshold(w)
    const base = common(
      w.severity,
      "error-budget-burn",
      "Find the procedure and release on the dashboard; roll back a new release or switch the feature off."
    )
    return {
      alert: w.severity === "critical" ? "BackendErrorBudgetBurn" : "BackendErrorBudgetSlowBurn",
      expr: `pn:rpc_error_ratio:rate${w.long} > ${limit} and pn:rpc_error_ratio:rate${w.short} > ${limit} and pn:rpc_eligible:rate1h * 3600 >= ${MIN_ELIGIBLE_PER_HOUR}`,
      labels: { ...base.labels, window: `${w.long}/${w.short}` },
      annotations: {
        summary: `{{ $labels.caller }} calls failing at {{ $value | humanizePercentage }} (${w.factor}x budget over ${w.long} and ${w.short})`,
        description: `Unexpected errors, timeouts and unavailable dependencies over eligible calls for caller {{ $labels.caller }} on release {{ $labels.release }}. Denials are not counted.`,
        ...base.annotations,
      },
    }
  })

  const operational: Rule[] = [
    {
      alert: "BackendDown",
      expr: `up{job="${JOB}"} == 0 or absent(up{job="${JOB}"})`,
      for: "2m",
      ...withSummary(
        common(
          "critical",
          "backend-down",
          "Check the pod, its events and the last deploy; roll back if a new image fails."
        ),
        "The backend is not being scraped"
      ),
    },
    {
      alert: "BackendNotReady",
      expr: `pn_ready{job="${JOB}"} == 0 and pn_draining{job="${JOB}"} == 0`,
      for: "5m",
      ...withSummary(
        common("critical", "not-ready", "Check /readyz: a failing database check means the database, not the pod."),
        "The backend has not been ready for 5 minutes"
      ),
    },
    {
      alert: "BackendAuthSnapshotStale",
      expr: `pn_auth_snapshot_age_seconds{job="${JOB}"} > 2700`,
      for: "5m",
      ...withSummary(
        common(
          "warning",
          "auth-snapshot-stale",
          "Check the IdP and the backend's snapshot pull before the one-hour cutoff denies every permission check."
        ),
        "The access snapshot is {{ $value | humanizeDuration }} old; permission checks deny past one hour"
      ),
    },
    {
      alert: "BackendAuthSnapshotExpired",
      expr: `pn_auth_snapshot_age_seconds{job="${JOB}"} > 3600`,
      ...withSummary(
        common("critical", "auth-snapshot-stale", "Restore the IdP snapshot pull; every permission check is denying."),
        "The access snapshot is past the one-hour cutoff"
      ),
    },
    {
      alert: "BackendAuditWriteFailures",
      expr: `increase(pn_audit_write_failures_total{job="${JOB}"}[10m]) > 0`,
      ...withSummary(
        common("critical", "audit-write-failures", "Check the database and common_audit_events; calls still succeed."),
        "Audit events are failing to write"
      ),
    },
    {
      alert: "BackendTelemetryDropping",
      expr: `increase(pn_telemetry_dropped_total{job="${JOB}"}[15m]) > 0 or increase(pn_telemetry_series_overflow_total{job="${JOB}"}[15m]) > 0`,
      ...withSummary(
        common("warning", "telemetry-dropping", "Check the collector; requests are unaffected."),
        "Telemetry is being dropped ({{ $labels.pipeline }} {{ $labels.reason }}{{ $labels.metric }})"
      ),
    },
    {
      alert: "BackendEventLoopLag",
      expr: `histogram_quantile(0.99, sum by (le) (rate(pn_event_loop_lag_seconds_bucket{job="${JOB}"}[5m]))) > 0.5`,
      for: "10m",
      ...withSummary(
        common("warning", "event-loop-lag", "Look for a synchronous hot path in the slow-call log and traces."),
        "The event loop is blocked for more than 500 ms at p99"
      ),
    },
    {
      alert: "BackendMemoryNearLimit",
      expr: `process_resident_memory_bytes{job="${JOB}"} > 0.85 * 512 * 1024 * 1024`,
      for: "10m",
      ...withSummary(
        common("warning", "memory", "Compare with the last release; the pod limit is 512 MiB."),
        "Resident memory above 85% of the 512 MiB limit"
      ),
    },
    {
      alert: "BackendDeliveryUnknownOutcomes",
      expr: `pn_delivery_unknown_outcomes{job="${JOB}"} > 0`,
      ...withSummary(
        common(
          "critical",
          "delivery-unknown",
          "Do not resend. Reconcile each unknown delivery as the delivery runbook says."
        ),
        "Association deliveries with an unknown outcome need reconciliation"
      ),
    },
    {
      alert: "BackendJobAgeGrowing",
      expr: `pn_job_oldest_age_seconds{job="${JOB}"} > 1800 and deriv(pn_job_oldest_age_seconds{job="${JOB}"}[15m]) > 0`,
      for: "15m",
      ...withSummary(
        common(
          "warning",
          "job-age",
          "Check the worker's claims and the provider; pause claims if they fail repeatedly."
        ),
        "The oldest {{ $labels.queue }} job is {{ $value | humanizeDuration }} old and growing"
      ),
    },
  ]

  const group = (name: string, rules: Rule[]) => `  - name: ${name}\n    rules:\n${rules.map(renderRule).join("")}`
  return [
    "# Generated by src/telemetry/alerts.ts: edit the generator, then run",
    "#   bun src/telemetry/alerts.ts > docs/operations/prometheus/backend-rules.yaml",
    `# Objective (proposed): ${SLO_TARGET * 100}% of eligible calls over 30 days. Thresholds are tested in`,
    "# tests/telemetry-alerts.test.ts. pn_delivery_* and pn_job_* come from the delivery worker (A2) once wired.",
    "groups:",
    group("polinetwork-backend-recording", recording),
    group("polinetwork-backend-slo", burn),
    group("polinetwork-backend-operations", operational),
  ].join("\n")
}

function withSummary(base: { labels: Record<string, string>; annotations: Record<string, string> }, summary: string) {
  return { labels: base.labels, annotations: { summary, ...base.annotations } }
}

if (import.meta.main) {
  const at = process.argv.indexOf("--grafana")
  process.stdout.write(renderRules({ grafanaUrl: at > 0 ? process.argv[at + 1] : undefined }))
}
