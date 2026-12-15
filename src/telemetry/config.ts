import { z } from "zod"

/**
 * Telemetry switches, read from the environment here rather than in `src/env.ts` so that a bad telemetry value turns
 * telemetry off with an error log instead of stopping the server. Every switch defaults to off.
 *
 * | Variable | Default | Meaning |
 * |---|---|---|
 * | `TELEMETRY_METRICS` | `off` | `on` records Prometheus metrics and serves them (see `METRICS_*`). |
 * | `METRICS_TOKEN` | unset | Bearer token `/internal/metrics` on the main port requires (≥ 32 characters). |
 * | `METRICS_PORT` | unset | A separate listener serving only `/metrics`, for a scrape-only NetworkPolicy. |
 * | `TELEMETRY_TRACES` | `off` | `otlp` exports spans to an OpenTelemetry collector. |
 * | `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | unset | Full `/v1/traces` URL; else `OTEL_EXPORTER_OTLP_ENDPOINT` + `/v1/traces`. |
 * | `OTEL_EXPORTER_OTLP_HEADERS` | unset | `key=value,…` headers for the collector (e.g. its own auth). |
 * | `TELEMETRY_TRACE_SAMPLE_RATIO` | `1` | Head sampling of new traces; an incoming `traceparent` decides for its trace. |
 * | `TELEMETRY_TRACE_QUEUE` | `2048` | Spans waiting for export; more are dropped and counted. |
 * | `TELEMETRY_SLOW_CALL_MS` | `1000` | Calls slower than this log one `slow_call` line with request and trace ids. |
 * | `TELEMETRY_RELEASE` | `unknown` | Release label on every metric and event (the image tag). |
 * | `TELEMETRY_ENVIRONMENT` | `NODE_ENV` | Environment name on error events and the trace resource. |
 * | `SENTRY_DSN` | unset | Also send unexpected-error events to Sentry. Needs team approval of the destination. |
 */
const onOff = z.enum(["on", "off"]).default("off")

const schema = z.object({
  TELEMETRY_METRICS: onOff,
  METRICS_TOKEN: z.string().min(32).optional(),
  METRICS_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  TELEMETRY_TRACES: z.enum(["off", "otlp"]).default("off"),
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: z.url().optional(),
  OTEL_EXPORTER_OTLP_ENDPOINT: z.url().optional(),
  OTEL_EXPORTER_OTLP_HEADERS: z.string().optional(),
  TELEMETRY_TRACE_SAMPLE_RATIO: z.coerce.number().min(0).max(1).default(1),
  TELEMETRY_TRACE_QUEUE: z.coerce.number().int().min(16).max(65_536).default(2048),
  TELEMETRY_SLOW_CALL_MS: z.coerce.number().int().min(1).default(1000),
  TELEMETRY_RELEASE: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/)
    .default("unknown"),
  TELEMETRY_ENVIRONMENT: z
    .string()
    .regex(/^[a-z0-9-]{1,40}$/)
    .optional(),
  SENTRY_DSN: z.url().optional(),
  NODE_ENV: z.string().default("development"),
})

export type TelemetryConfig = {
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
  slowCallMs: 1000,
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
  let traces: TelemetryConfig["traces"] = null
  if (v.TELEMETRY_TRACES === "otlp") {
    const url =
      v.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ??
      (v.OTEL_EXPORTER_OTLP_ENDPOINT ? `${v.OTEL_EXPORTER_OTLP_ENDPOINT.replace(/\/+$/, "")}/v1/traces` : undefined)
    if (!url) return { config: DISABLED, error: "TELEMETRY_TRACES=otlp needs an OTLP endpoint" }
    traces = {
      url,
      headers: parseHeaders(v.OTEL_EXPORTER_OTLP_HEADERS),
      sampleRatio: v.TELEMETRY_TRACE_SAMPLE_RATIO,
      maxQueue: v.TELEMETRY_TRACE_QUEUE,
    }
  }
  return {
    config: {
      metrics: { enabled: v.TELEMETRY_METRICS === "on", token: v.METRICS_TOKEN, port: v.METRICS_PORT },
      traces,
      sentryDsn: v.SENTRY_DSN,
      slowCallMs: v.TELEMETRY_SLOW_CALL_MS,
      release: v.TELEMETRY_RELEASE,
      environment: v.TELEMETRY_ENVIRONMENT ?? v.NODE_ENV,
    },
  }
}
