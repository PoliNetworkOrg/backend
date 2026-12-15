import { type Exception, type Span, SpanKind, SpanStatusCode } from "@opentelemetry/api"
import type { TRPCError } from "@trpc/server"
import { returnedError } from "@/audit"
import type { RequestAuth } from "@/idp/auth"
import { describeError } from "./errors"
import { observeCall, reportSlowCall, reportUnexpected } from "./index"
import { safeCode, safeLabel } from "./labels"
import { classifyOutcome, isUnexpected, type OutcomeRule } from "./outcome"
import { tracer, tracingActive } from "./tracing"

/** What handlers can add to their call's telemetry. */
export type CallObserver = {
  /** Names the implementation that served this call during a rollout (`live`, `prepared`): a short code word. */
  setVariant: (variant: string) => void
}

type Result = { ok: true; data: unknown } | { ok: false; error: TRPCError }

/** The calling client's id from a verified token; people are never named. */
export function callerOf(auth: RequestAuth | undefined): string {
  return auth?.kind === "token" ? safeLabel(auth.actor.client, "unknown-client") : "unauthenticated"
}

/**
 * The body of the tRPC observation middleware (see `src/trpc.ts`): one span per procedure under the request's HTTP
 * span, one observed call, an unexpected-error event and a slow-call line when they apply. It reads only the result:
 * the call's input, output and context values other than the request id and client id are never touched. Telemetry
 * failures never change the result.
 */
export async function observeProcedure<R extends Result>(opts: {
  ctx: { auth?: RequestAuth; requestId?: string }
  path: string
  type: string
  meta?: { outcome?: OutcomeRule }
  signal?: AbortSignal
  next: (opts: { ctx: { observe: CallObserver } }) => Promise<R>
}): Promise<R> {
  const { ctx, path, type, meta, signal, next } = opts
  const start = performance.now()
  const caller = callerOf(ctx.auth)
  let variant = "default"
  const observe: CallObserver = {
    setVariant: (value) => {
      variant = safeLabel(value)
    },
  }

  const finish = (result: R | undefined, thrown: unknown, span: Span | undefined) => {
    try {
      const durationMs = performance.now() - start
      const settled: Result = result ?? {
        ok: false,
        error: { code: "INTERNAL_SERVER_ERROR", cause: thrown } as TRPCError,
      }
      const outcome = classifyOutcome(settled, { aborted: signal?.aborted, rule: meta?.outcome })
      const traceId = span?.isRecording() ? span.spanContext().traceId : undefined
      if (span) {
        span.setAttribute("pn.outcome", outcome)
        span.setAttribute("pn.variant", variant)
        if (!settled.ok) span.recordException((settled.error.cause ?? settled.error) as Exception)
        if (isUnexpected(outcome)) span.setStatus({ code: SpanStatusCode.ERROR })
      }
      observeCall({ procedure: path, caller, outcome, durationMs, variant })
      if (isUnexpected(outcome)) {
        const described = settled.ok
          ? { errorClass: "ReturnedError", code: safeCode(returnedError(settled.data)), frames: [] }
          : describeError(settled.error)
        reportUnexpected({ ...described, procedure: path, outcome, caller, requestId: ctx.requestId, traceId })
      }
      reportSlowCall({ procedure: path, type, caller, outcome, durationMs, requestId: ctx.requestId, traceId })
    } catch {
      // Telemetry never changes the call's result.
    } finally {
      span?.end()
    }
  }

  // Without a registered trace pipeline (TELEMETRY_TRACES=off) no span is created at all.
  if (!tracingActive()) {
    let result: R | undefined
    let thrown: unknown
    try {
      result = await next({ ctx: { observe } })
      return result
    } catch (error) {
      thrown = error
      throw error
    } finally {
      finish(result, thrown, undefined)
    }
  }

  return tracer().startActiveSpan(
    path,
    {
      kind: SpanKind.INTERNAL,
      attributes: {
        "rpc.system": "trpc",
        "rpc.method": path,
        "rpc.type": type,
        "pn.caller": caller,
        ...(ctx.requestId ? { "pn.request_id": ctx.requestId } : {}),
      },
    },
    async (span): Promise<R> => {
      let result: R | undefined
      let thrown: unknown
      try {
        result = await next({ ctx: { observe } })
        return result
      } catch (error) {
        thrown = error
        throw error
      } finally {
        finish(result, thrown, span)
      }
    }
  )
}
