import { readFileSync } from "node:fs"
import { afterAll, describe, expect, it } from "vitest"
import {
  observeCall,
  observeHttp,
  readiness,
  recordAuditWriteFailure,
  recordJobAge,
  shutdown,
  startTelemetry,
  telemetryRegistry,
} from "@/telemetry"
import {
  BURN_WINDOWS,
  firing,
  MIN_ELIGIBLE_PER_HOUR,
  renderRules,
  type Severity,
  threshold,
  WINDOW_MINUTES,
} from "@/telemetry/alerts"

/**
 * Promtool-free checks of the alert thresholds: a per-minute simulation of eligible calls and errors, evaluated with
 * the same windows and thresholds the generated rules use, after three clean days so every window starts full.
 */
type Minute = { eligible: number; errors: number; denials?: number }

function simulate(minutes: number, traffic: (minute: number) => Minute) {
  const warmup = WINDOW_MINUTES["3d"] as number
  const total = warmup + minutes
  const eligible = new Float64Array(total + 1)
  const errors = new Float64Array(total + 1)
  for (let i = 1; i <= total; i++) {
    // Three clean days at the scenario's own volume.
    const m = i <= warmup ? { eligible: traffic(0).eligible, errors: 0 } : traffic(i - warmup - 1)
    // Denials never enter the eligible count, as in the recording rules' outcome selector.
    eligible[i] = (eligible[i - 1] as number) + m.eligible
    errors[i] = (errors[i - 1] as number) + m.errors
  }
  const fired: Array<{ minute: number; severities: Severity[] }> = []
  for (let i = warmup + 1; i <= total; i++) {
    const ratios: Record<string, number> = {}
    for (const [window, length] of Object.entries(WINDOW_MINUTES)) {
      const e = (eligible[i] as number) - (eligible[i - length] as number)
      ratios[window] = ((errors[i] as number) - (errors[i - length] as number)) / e
    }
    const perHour = (eligible[i] as number) - (eligible[i - 60] as number)
    fired.push({ minute: i - warmup, severities: firing(ratios, perHour) })
  }
  const first = (severity: Severity) => fired.find((f) => f.severities.includes(severity))?.minute ?? null
  const last = (severity: Severity) => fired.findLast((f) => f.severities.includes(severity))?.minute ?? null
  return { first, last, fired }
}

const steady =
  (rate: number, perMinute = 10) =>
  () => ({ eligible: perMinute, errors: perMinute * rate })

describe("burn-rate thresholds", () => {
  it("match the plan: 1.44% over 5 min and 1 h, 0.6% over 30 min and 6 h", () => {
    expect(BURN_WINDOWS.filter((w) => w.severity === "critical").map((w) => [w.short, w.long, threshold(w)])).toEqual([
      ["5m", "1h", 0.0144],
      ["30m", "6h", 0.006],
    ])
  })

  it("page within two minutes of a total outage, and clear once the short windows pass after recovery", () => {
    const outage = simulate(180, (m) => ({ eligible: 10, errors: m < 30 ? 10 : 0 }))
    expect(outage.first("critical")).toBeLessThanOrEqual(2)
    // The 1 h / 5 min pair resets 5 minutes after recovery; the 6 h / 30 min pair (still burning) 30 minutes after.
    expect(outage.last("critical")).toBe(30 + 29)
    // Even a 3-minute total outage spends 7% of the month's budget: both pairs page, and the slow pair holds 30 min.
    const blip = simulate(180, (m) => ({ eligible: 10, errors: m < 3 ? 10 : 0 }))
    expect(blip.first("critical")).toBe(1)
    expect(blip.last("critical")).toBe(3 + 29)
  })

  it("page after about 44 minutes of 2% errors", () => {
    expect(simulate(24 * 60, steady(0.02)).first("critical")).toBe(44)
  })

  it("only open a ticket for 0.5% errors, after about 14.4 hours", () => {
    const run = simulate(3 * 24 * 60, steady(0.005))
    expect(run.first("critical")).toBeNull()
    expect(run.first("warning")).toBe(865)
  })

  it("stay quiet within budget", () => {
    const run = simulate(3 * 24 * 60, steady(0.0005))
    expect(run.first("critical")).toBeNull()
    expect(run.first("warning")).toBeNull()
  })

  it("are not moved by denials: a flood of refused calls neither hides nor raises an outage", () => {
    const plain = simulate(24 * 60, steady(0.02))
    const flooded = simulate(24 * 60, () => ({ eligible: 10, errors: 0.2, denials: 1000 }))
    expect(flooded.first("critical")).toBe(plain.first("critical"))
    expect(simulate(24 * 60, () => ({ eligible: 10, errors: 0, denials: 1000 })).first("critical")).toBeNull()
  })

  it("stay quiet below the minimum hourly volume, left to synthetic checks", () => {
    const quiet = (MIN_ELIGIBLE_PER_HOUR - 1) / 60
    expect(simulate(240, () => ({ eligible: quiet, errors: quiet })).first("critical")).toBeNull()
  })
})

const rules = renderRules()

describe("the generated rules", () => {
  it("are the committed file", () => {
    expect(readFileSync("docs/operations/prometheus/backend-rules.yaml", "utf8")).toBe(rules)
  })

  it("use the tested thresholds and exclude denials from the denominator", () => {
    expect(rules).toContain(
      "pn:rpc_error_ratio:rate1h > 0.0144 and pn:rpc_error_ratio:rate5m > 0.0144 and pn:rpc_eligible:rate1h * 3600 >= 30"
    )
    expect(rules).toContain(
      "pn:rpc_error_ratio:rate6h > 0.006 and pn:rpc_error_ratio:rate30m > 0.006 and pn:rpc_eligible:rate1h * 3600 >= 30"
    )
    expect(rules).toContain('outcome!~"denied|cancelled|invalid"')
    expect(rules).toContain('outcome=~"error|timeout|unavailable"')
  })

  it("give every alert a severity, owner, runbook, dashboard and mitigation, and no identifiers", () => {
    const alerts = rules.split("      - alert: ").slice(1)
    expect(alerts.length).toBeGreaterThanOrEqual(12)
    for (const alert of alerts) {
      expect(alert).toMatch(/severity: "(critical|warning)"/)
      expect(alert).toContain('service: "polinetwork-backend"')
      expect(alert).toMatch(
        /runbook_url: "https:\/\/github\.com\/PoliNetworkOrg\/backend\/blob\/main\/docs\/operations\/incident-runbook\.md#[a-z-]+"/
      )
      expect(alert).toContain("dashboard_url:")
      expect(alert).toContain("owner:")
      expect(alert).toContain("mitigation:")
    }
    expect(rules).not.toMatch(/actor|sub=|user_id|telegram_id/)
  })

  it("link only runbook sections that exist", () => {
    const runbook = readFileSync("docs/operations/incident-runbook.md", "utf8")
    const anchors = new Set(
      [...runbook.matchAll(/^#+ (.+)$/gm)].map((m) =>
        (m[1] as string)
          .toLowerCase()
          .replace(/[^a-z0-9 -]/g, "")
          .trim()
          .replace(/ /g, "-")
      )
    )
    for (const [, anchor] of rules.matchAll(/incident-runbook\.md#([a-z-]+)/g)) expect(anchors).toContain(anchor)
  })
})

describe("metric names in rules and dashboard", () => {
  afterAll(() => shutdown())

  it("exist in what the process exports (except the delivery worker's, not wired yet)", async () => {
    await startTelemetry({
      config: {
        metrics: { enabled: true, token: "x".repeat(32) },
        traces: null,
        slowCallMs: 1000,
        release: "r",
        environment: "test",
      },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      spanExporter: { export: async () => {} },
    })
    // As src/server.ts registers it.
    telemetryRegistry().gaugeCallback("pn_auth_snapshot_age_seconds", "age", () => 1)
    observeCall({ procedure: "p", caller: "c", outcome: "ok", durationMs: 1 })
    observeHttp({ route: "/r", method: "GET", status: 200, durationMs: 1, bytes: 10 })
    recordAuditWriteFailure()
    // As the People outbox job records it (src/cron.ts).
    recordJobAge("people_mail", 1000)
    readiness.register("db", () => true)
    readiness.markStarted()
    await readiness.state()
    telemetryRegistry()
      .counter("pn_telemetry_dropped_total", "", ["pipeline", "reason"])
      .inc({ pipeline: "x", reason: "y" })
    await new Promise((resolve) => setTimeout(resolve, 600))
    const exported = new Set(
      [
        ...telemetryRegistry()
          .render()
          .matchAll(/^([a-z_:]+?)(?:_bucket|_sum|_count)?[{ ]/gm),
      ].map((m) => m[1])
    )
    exported.add("pn_telemetry_series_overflow_total")
    exported.add("pn_telemetry_export_failures_total")
    exported.add("pn_error_events_total")

    const dashboard = JSON.parse(readFileSync("docs/operations/grafana/backend-dashboard.json", "utf8"))
    expect(dashboard.uid).toBe("pn-backend")
    expect(rules).toContain('dashboard_url: "https://monitoring.polinetwork.org/d/pn-backend"')
    const sources = rules + JSON.stringify(dashboard)
    const referenced = new Set(
      [...sources.matchAll(/\b((?:pn|process)_[a-z_]+?)(?:_bucket)?\b(?=[{[ (),]|$)/g)].map((m) => m[1] as string)
    )
    // Exported by the association delivery worker (lane A2), not merged yet.
    const pending = ["pn_delivery_unknown_outcomes"]
    for (const name of referenced) if (!pending.includes(name)) expect(exported, name).toContain(name)
  })
})
