import { describe, expect, it, vi } from "vitest"
import { FAILURE_POLICY, GRACE_PERIOD_MS, STOP_BUDGET } from "@/runtime/stop-budget"
import { DISABLED, loadTelemetryConfig } from "@/telemetry/config"

// The scaling release's rollout switches, now fixed behaviour, and the settings that became switches in Admin. A
// deployment may still set them: they are ignored.
const RETIRED = {
  DB_MIGRATE_ON_START: "false",
  ASSOCIATION_DELIVERY_MODE: "efect",
  GROUP_SEARCH_MODE: "fast",
  GROUP_SEARCH_PERCENT: "101",
  GROUP_SEARCH_REFRESH: "yes",
  SHUTDOWN_READINESS_DELAY_MS: "-1",
  SHUTDOWN_DRAIN_MS: "soon",
  SHUTDOWN_TIMEOUT_MS: "0",
  UNCAUGHT_EXCEPTION_POLICY: "ignore",
  UNHANDLED_REJECTION_POLICY: "ignore",
  TELEMETRY_METRICS: "yes",
  TELEMETRY_TRACES: "jaeger",
  TELEMETRY_TRACE_SAMPLE_RATIO: "2",
  TELEMETRY_TRACE_QUEUE: "1",
  TELEMETRY_SLOW_CALL_MS: "0",
  TELEMETRY_RELEASE: "has spaces",
  TELEMETRY_ENVIRONMENT: "Has Capitals",
  TG_DASHBOARD_ACTIONS: "off",
  REGULATIONS_COMPILE_CLEANUP: "yes",
  TG_USERS_CLEANUP: "on",
  GROUPS_CLICK_SIGNALS: "",
}

describe("settings of earlier releases", () => {
  it("never fail the environment's validation, whatever their value", async () => {
    const saved = { ...process.env }
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      Object.assign(process.env, RETIRED, {
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
        ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        DB_HOST: "localhost",
        DB_USER: "postgres",
        DB_PASS: "postgres",
        DB_NAME: "test",
      })
      vi.resetModules()
      const { env } = await import("@/env")
      expect(env.DB_NAME).toBe("test")
      for (const name of Object.keys(RETIRED)) expect(name in env).toBe(false)
      expect(error).not.toHaveBeenCalled()
    } finally {
      process.env = saved
      error.mockRestore()
      vi.resetModules()
    }
  })

  it("never turn telemetry off, nor change it", () => {
    expect(loadTelemetryConfig(RETIRED)).toEqual(loadTelemetryConfig({}))
  })
})

describe("telemetry", () => {
  it("records metrics, serves none and exports no trace without configuration", () => {
    const { config, error } = loadTelemetryConfig({})
    expect(error).toBeUndefined()
    expect(config).toEqual({
      metrics: { enabled: true, token: undefined, port: undefined },
      traces: null,
      sentryDsn: undefined,
      slowCallMs: 1000,
      release: "unknown",
      environment: "development",
    })
    expect(DISABLED.metrics.enabled).toBe(false)
  })

  it("exports every trace to the OTLP endpoint when one is set, and takes the release from the image", () => {
    const { config } = loadTelemetryConfig({
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318/",
      BUILD_COMMIT: "f1d13aa",
      NODE_ENV: "production",
    })
    expect(config.traces).toEqual({
      url: "http://collector:4318/v1/traces",
      headers: {},
      sampleRatio: 1,
      maxQueue: 2048,
    })
    expect([config.release, config.environment]).toEqual(["f1d13aa", "production"])
  })
})

describe("the stop budget", () => {
  it("drains, aborts and releases within its timeout, and the timeout within Kubernetes' default grace period", () => {
    const { readinessDelayMs, drainMs, abortGraceMs, releaseReserveMs, timeoutMs } = STOP_BUDGET
    expect([readinessDelayMs, drainMs, timeoutMs]).toEqual([0, 15_000, 25_000])
    expect(readinessDelayMs + drainMs + abortGraceMs + releaseReserveMs).toBeLessThanOrEqual(timeoutMs)
    expect(timeoutMs).toBeLessThan(GRACE_PERIOD_MS)
  })

  it("stops on an uncaught exception and only logs an unhandled rejection", () => {
    expect(FAILURE_POLICY).toEqual({ uncaughtException: "exit", unhandledRejection: "log" })
  })
})
