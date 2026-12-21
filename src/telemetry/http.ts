import { context, propagation, ROOT_CONTEXT, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api"
import type { MiddlewareHandler } from "hono"
import { PUBLIC_INGRESS_HEADER } from "@/public/router"
import { observeHttp, telemetryConfig } from "./index"
import { tracer, tracingActive } from "./tracing"

const headerGetter = {
  get: (carrier: Headers, key: string) => carrier.get(key) ?? undefined,
  keys: (carrier: Headers) => [...carrier.keys()],
}

/**
 * One server span and one HTTP observation per request on `route`, a fixed template: the procedure spans of a batch
 * become its children. An incoming `traceparent` continues the caller's trace only for in-cluster callers: requests
 * that came through the public ingress start a new trace. No header, query string, body or address is read.
 */
export function traceHttp(route: string): MiddlewareHandler {
  return async (c, next) => {
    // Before telemetry starts (and in tests), without traces: nothing to record.
    if (!tracingActive() && !telemetryConfig().metrics.enabled) return next()
    const start = performance.now()
    const headers = c.req.raw.headers
    const parent = headers.has(PUBLIC_INGRESS_HEADER)
      ? ROOT_CONTEXT
      : propagation.extract(ROOT_CONTEXT, headers, headerGetter)
    const span = tracer().startSpan(
      `${c.req.method} ${route}`,
      { kind: SpanKind.SERVER, attributes: { "http.request.method": c.req.method, "http.route": route } },
      parent
    )
    try {
      await context.with(trace.setSpan(parent, span), next)
    } finally {
      const status = c.res?.status ?? 500
      // An absent header is an unknown size, not 0 bytes.
      const header = c.res?.headers.get("content-length")
      const declared = header == null || header.trim() === "" ? Number.NaN : Number(header)
      const bytes = Number.isFinite(declared) && declared >= 0 ? declared : null
      try {
        span.setAttribute("http.response.status_code", status)
        if (bytes !== null) span.setAttribute("http.response.body.size", bytes)
        if (status >= 500) span.setStatus({ code: SpanStatusCode.ERROR })
        observeHttp({ route, method: c.req.method, status, durationMs: performance.now() - start, bytes })
      } catch {
        // Telemetry never changes the response.
      }
      span.end()
    }
  }
}
