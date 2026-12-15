import type { AccessSnapshotClient, Actor } from "@polinetwork/auth-kit"
import { initTRPC, TRPCError } from "@trpc/server"
import superjson from "superjson"
import { ZodError, z } from "zod/v4"
import { auditEntryEvent, auditEvent, auditRecorder, isDenied, noAudit } from "./audit"
import type { AuditOption } from "./audit/option"
import { env } from "./env"
import type { RequestAuth } from "./idp/auth"
import { logger } from "./logger"
import { recordAuditWriteFailure, withSpan } from "./telemetry"
import type { OutcomeRule } from "./telemetry/outcome"
import { observeProcedure } from "./telemetry/trpc"
import { ReasonError } from "./utils/reason"

export type Context = {
  /** Set by the HTTP adapter. Direct callers (tests, scripts) without it are refused. */
  auth?: RequestAuth
  /** Permission source for token callers; null denies every permission. */
  access?: Pick<AccessSnapshotClient, "has" | "current" | "subjectBySub" | "subjectByTelegramId" | "status"> | null
  /** Set by the HTTP adapter, one per request: the audit events of a batched request share it. */
  requestId?: string
}

/**
 * What one actor kind needs to call a procedure (RFC v3 §8): the client's scope (any of the
 * listed ones), and for people also a permission from the access snapshot.
 */
export type PolicyRule = { scope: string | readonly string[]; permission?: string }

/** Actor kinds a procedure accepts. A kind that is not listed is denied. */
export type Policy = { service?: PolicyRule; telegram?: PolicyRule; user?: PolicyRule }

type Meta = {
  policy?: Policy
  /** How a mutation is recorded in the audit log; see `audit` in `src/audit`. */
  audit?: AuditOption
  /**
   * How telemetry reads a successful result, when the defaults in `src/telemetry/outcome.ts` misread it (e.g. a
   * returned `{ error }` code that means an outage). Return undefined to fall back to the defaults.
   */
  outcome?: OutcomeRule
}

const t = initTRPC
  .context<Context>()
  .meta<Meta>()
  .create({
    transformer: superjson,
    errorFormatter({ shape, error }) {
      return {
        ...shape,
        data: {
          ...shape.data,
          zodError: error.cause instanceof ZodError ? z.treeifyError(error.cause) : null,
          /** Why it failed, for errors that say (see `ReasonError`): clients map it to their own copy. */
          reason: error.cause instanceof ReasonError ? error.cause.reason : null,
        },
      }
    },
  })

export const createTRPCRouter = t.router

/**
 * Middleware for timing procedure execution and adding an artificial delay in development.
 *
 * You can remove this if you don't like it, but it can help catch unwanted waterfalls by simulating
 * network latency that would occur in production but not in local development.
 */
const timingMiddleware = t.middleware(async ({ next, path }) => {
  const start = Date.now()

  // tRPC's isDev is true for any NODE_ENV but production, which would also slow down every test call.
  if (env.NODE_ENV === "development") {
    // artificial delay in dev
    const waitMs = Math.floor(Math.random() * 100) + 100
    await new Promise((resolve) => setTimeout(resolve, waitMs))
  }

  const result = await next()

  const end = Date.now()
  logger.debug(`[TRPC] ${path} took ${end - start}ms to execute`)

  return result
})

/**
 * Records every mutation in `common_audit_events` (see `src/audit`) as its `audit` meta option says: who called it,
 * on what, and whether it succeeded, failed or was denied, with the input and the states for `full`, and any entries
 * the handler added (`ctx.audit.add`, e.g. one per row of a bulk call). It runs before
 * the policy so that denied calls are kept too, without their input. Handlers add the target and the state before and
 * after through `ctx.audit`. A failed write is logged and does not fail the call, whose change has already happened.
 */
const auditMiddleware = t.middleware(async ({ ctx, meta, path, type, getRawInput, next }) => {
  const option = meta?.audit
  if (type === "mutation" && !option) logger.error({ procedure: path }, "[AUDIT] mutation without an audit option")
  // Calls without a valid token are not recorded, so their bodies are never read for the log.
  if (type !== "mutation" || option?.capture === "none" || ctx.auth?.kind !== "token")
    return next({ ctx: { audit: noAudit } })

  const { recorder, note, entries, skipped } = auditRecorder()
  const result = await next({ ctx: { audit: recorder } })
  if (skipped()) return result

  try {
    // A denied call's body may never have been read, and the event keeps none of it.
    const rawInput = isDenied(result) ? undefined : await getRawInput().catch(() => undefined)
    const event = auditEvent({ path, option, auth: ctx.auth, requestId: ctx.requestId, rawInput, note, result })
    if (event) {
      // Imported here so that loading the router does not open the database.
      const { writeAuditEvent } = await import("./audit/store")
      // The entries a handler added describe what it did, so a failed call keeps only its own event.
      const added = result.ok ? entries.map((entry) => auditEntryEvent(event, entry)) : []
      await withSpan("audit.write", { "pn.rows": added.length + 1 }, () =>
        writeAuditEvent(added.length ? [event, ...added] : event)
      )
    }
  } catch (error) {
    recordAuditWriteFailure()
    logger.error({ err: error, procedure: path }, "[AUDIT] cannot record the event")
  }
  return result
})

/**
 * Times and classifies each procedure call (see `src/telemetry`): a span under the request's HTTP span, a metric with
 * the outcome read from the result (HTTP 200 can carry a failed operation) and an unexpected-error event. It runs
 * after the development delay and before the audit middleware, so it sees denials and audit time too, and it returns
 * the result unchanged.
 */
const observeMiddleware = t.middleware((opts) =>
  observeProcedure({
    ctx: opts.ctx,
    path: opts.path,
    type: opts.type,
    meta: opts.meta,
    signal: opts.signal,
    next: (next) => opts.next(next),
  })
)

/** What handlers see: the token's enforced actor. */
type ActorContext = { actor: Actor; can: (permission: string) => boolean }

const REJECTION_CODES = { 401: "UNAUTHORIZED", 403: "FORBIDDEN", 503: "SERVICE_UNAVAILABLE" } as const

function deny(path: string, actor: Actor, reason: string, permission?: string): never {
  logger.warn(
    { procedure: path, actorKind: actor.kind, client: actor.client, permission, reason },
    "[AUTH] authorization denied"
  )
  throw new TRPCError({ code: "FORBIDDEN", message: reason })
}

/**
 * Deny-by-default enforcement (RFC v3 §8). A procedure without a policy is refused at runtime,
 * and a test walks the router so it never ships. Every call needs an IdP access token, and the
 * actor comes only from the token.
 */
const enforcePolicy = t.middleware(async ({ ctx, meta, path, next }) => {
  const policy = meta?.policy
  if (!policy) {
    logger.error({ procedure: path }, "[AUTH] procedure without a policy")
    throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Procedure without a policy" })
  }
  const auth = ctx.auth ?? { kind: "rejected", status: 401, reason: "Missing bearer token" }

  if (auth.kind === "rejected") throw new TRPCError({ code: REJECTION_CODES[auth.status], message: auth.reason })

  const { actor, scopes } = auth
  const rule = policy[actor.kind]
  if (!rule) deny(path, actor, `Not available to ${actor.kind} callers`)
  const accepted = typeof rule.scope === "string" ? [rule.scope] : rule.scope
  if (!accepted.some((scope) => scopes.has(scope))) deny(path, actor, "Missing scope")
  const can = (permission: string) => ctx.access?.has(actor, permission) ?? false
  if (rule.permission && !can(rule.permission)) deny(path, actor, "Missing permission", rule.permission)

  const enforced: ActorContext = { actor, can }
  return next({ ctx: enforced })
})

const baseProcedure = t.procedure.use(timingMiddleware).use(observeMiddleware).use(auditMiddleware)

/** A procedure with its RFC v3 §8 policy. Every procedure must be built from this. */
export const policy = (rules: Policy) => baseProcedure.meta({ policy: rules }).use(enforcePolicy)
