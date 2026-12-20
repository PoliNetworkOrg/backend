import { z } from "zod"

/**
 * Telemetry configuration, read from the environment here rather than in `src/env.ts` so that a bad value turns
 * telemetry off with an error log instead of stopping the server. Only deployment configuration is read; the behaviour
 * is fixed:
 * - metrics are always recorded; serving them needs `METRICS_PORT` or `METRICS_TOKEN`;
 * - traces are exported, every one of them, exactly when an OTLP endpoint is configured;
 * - calls slower than {@link SLOW_CALL_MS} log one `slow_call` line;
 * - the environment name is `NODE_ENV`, and the release is the commit the image was built from (`BUILD_COMMIT`, set by
 *   the Dockerfile).
 *
 * | Variable | Default | Meaning |
 * |---|---|---|
 * | `METRICS_TOKEN` | unset | Bearer token `/internal/metrics` on the main port requires (≥ 32 characters). |
 * | `METRICS_PORT` | unset | A separate listener serving only `/metrics`, for a scrape-only NetworkPolicy. |
 * | `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | unset | Full `/v1/traces` URL; else `OTEL_EXPORTER_OTLP_ENDPOINT` + `/v1/traces`. |
 * | `OTEL_EXPORTER_OTLP_ENDPOINT` | unset | Base URL of an OpenTelemetry collector: setting it exports traces. |
 * | `OTEL_EXPORTER_OTLP_HEADERS` | unset | `key=value,…` headers for the collector (e.g. its own auth). |
 * | `SENTRY_DSN` | unset | Also send unexpected-error events to Sentry. Needs team approval of the destination. |
 * | `BUILD_COMMIT` | `unknown` | Set by the image build, not by operators: the release label on every metric and event. |
 *
 * Unknown variables are ignored, including the switches of earlier releases (`TELEMETRY_METRICS`, `TELEMETRY_TRACES`...).
 */

/** Calls slower than this log one `slow_call` line with request and trace ids. */
export const SLOW_CALL_MS = 1000
/** Head sampling of new traces; an incoming `traceparent` decides for its own trace. */
export const TRACE_SAMPLE_RATIO = 1
/** Spans waiting for export; more are dropped and counted. */
export const TRACE_QUEUE = 2048

const schema = z.object({
  METRICS_TOKEN: z.string().min(32).optional(),
  METRICS_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: z.url().optional(),
  OTEL_EXPORTER_OTLP_ENDPOINT: z.url().optional(),
  OTEL_EXPORTER_OTLP_HEADERS: z.string().optional(),
  SENTRY_DSN: z.url().optional(),
  BUILD_COMMIT: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/)
    .default("unknown"),
  NODE_ENV: z.string().default("development"),
})

export type TelemetryConfig = {
  /** `enabled` is false only before telemetry starts, and in tests: a loaded configuration always records metrics. */
  metrics: { enabled: boolean; token?: string; port?: number }
  traces: { url: string; headers: Record<string, string>; sampleRatio: number; maxQueue: number } | null
  sentryDsn?: string
  slowCallMs: number
  release: string
  environment: string
}

export const DISABLED: TelemetryConfig = {
  metrics: { enabled: false },
  traces: null,
  slowCallMs: SLOW_CALL_MS,
  release: "unknown",
  environment: "development",
}

function parseHeaders(value: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {}
  for (const pair of value?.split(",") ?? []) {
    const at = pair.indexOf("=")
    if (at <= 0) continue
    try {
      headers[decodeURIComponent(pair.slice(0, at).trim())] = decodeURIComponent(pair.slice(at + 1).trim())
    } catch {
      // A malformed pair is skipped.
    }
  }
  return headers
}

/** The telemetry configuration, or the error that turned it off. Never throws. */
export function loadTelemetryConfig(source: Record<string, string | undefined> = process.env): {
  config: TelemetryConfig
  error?: string
} {
  const values = Object.fromEntries(Object.entries(source).map(([k, v]) => [k, v === "" ? undefined : v]))
  const parsed = schema.safeParse(values)
  if (!parsed.success)
    return { config: DISABLED, error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") }
  const v = parsed.data
  const url =
    v.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ??
    (v.OTEL_EXPORTER_OTLP_ENDPOINT ? `${v.OTEL_EXPORTER_OTLP_ENDPOINT.replace(/\/+$/, "")}/v1/traces` : undefined)
  const traces: TelemetryConfig["traces"] = url
    ? {
        url,
        headers: parseHeaders(v.OTEL_EXPORTER_OTLP_HEADERS),
        sampleRatio: TRACE_SAMPLE_RATIO,
        maxQueue: TRACE_QUEUE,
      }
    : null
  return {
    config: {
      metrics: { enabled: true, token: v.METRICS_TOKEN, port: v.METRICS_PORT },
      traces,
      sentryDsn: v.SENTRY_DSN,
      slowCallMs: SLOW_CALL_MS,
      release: v.BUILD_COMMIT,
      environment: v.NODE_ENV,
    },
  }
}
