import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import type { Mail } from "../service"
import type { ProviderOutcome } from "./model"

/** Sends one email; rejects when it was not accepted. `signal` aborts the request when the worker stops waiting. */
export type AssociationMailSender = (mail: Mail, signal: AbortSignal) => Promise<unknown>

/**
 * The email provider. `send` answers what the provider said; interrupting it (the send timeout, a shutdown) aborts the
 * signal handed to the sender, which `sendAssociationEmail` passes to the Graph request. A sender may ignore the abort
 * (SMTP does): whatever it answers later still completes `late`, so that the worker can match it to its attempt.
 */
export class AssociationMailProvider extends Context.Service<
  AssociationMailProvider,
  { readonly send: (mail: Mail, late: Deferred.Deferred<ProviderOutcome>) => Effect.Effect<ProviderOutcome> }
>()("associations/AssociationMailProvider") {
  static readonly layer = (sender: AssociationMailSender) =>
    Layer.succeed(AssociationMailProvider, { send: sendWith(sender) })
}

export const sendWith =
  (sender: AssociationMailSender) =>
  (mail: Mail, late: Deferred.Deferred<ProviderOutcome>): Effect.Effect<ProviderOutcome> =>
    Effect.callback<ProviderOutcome>((resume, signal) => {
      const settle = (outcome: ProviderOutcome) => {
        Deferred.doneUnsafe(late, Effect.succeed(outcome))
        // Ignored once the send was interrupted: then only `late` hears the answer.
        resume(Effect.succeed(outcome))
      }
      let request: Promise<unknown>
      try {
        request = Promise.resolve(sender(mail, signal))
      } catch (error) {
        request = Promise.reject(error)
      }
      request.then(
        () => settle({ _tag: "Accepted" }),
        (error: unknown) => settle(classifyProviderError(error))
      )
    })

/** Identity errors happen before Graph is called: the token could not be had. */
const GRAPH_BEFORE_REQUEST = new Set([
  "AuthenticationError",
  "AggregateAuthenticationError",
  "CredentialUnavailableError",
])
/**
 * Nodemailer's codes for failures before the message was handed over (no connection, refused login or envelope), or a
 * negative reply to it (`EMESSAGE`): the server did not take it.
 */
const SMTP_NOT_TAKEN = new Set([
  "ECONNECTION",
  "ECONNREFUSED",
  "EDNS",
  "ENOTFOUND",
  "EAUTH",
  "ENOAUTH",
  "EENVELOPE",
  "EMESSAGE",
])
const safe = (value: unknown) => (typeof value === "string" && /^[\w.:-]{1,32}$/.test(value) ? value : undefined)

/**
 * Whether a failed send certainly was not accepted. Graph's 4xx answers (408 aside) and throttling, and SMTP failures
 * before the message was taken, are definite. Anything else (a 5xx, a lost connection, an abort, an unknown error) may
 * have been accepted: the outcome is unknown. Graph does not deduplicate `sendMail`, so nothing else is retried.
 */
export function classifyProviderError(error: unknown): ProviderOutcome {
  const e = (error ?? {}) as { name?: unknown; statusCode?: unknown; code?: unknown }
  const code = safe(e.code)
  if (typeof e.statusCode === "number") {
    const status = e.statusCode
    if (status >= 400 && status < 500 && status !== 408) return { _tag: "Rejected", reason: `graph:${status}` }
    if (code && GRAPH_BEFORE_REQUEST.has(code)) return { _tag: "Rejected", reason: `graph:${code}` }
    return { _tag: "Ambiguous", reason: `graph:${Number.isInteger(status) ? status : "?"}` }
  }
  if (code && SMTP_NOT_TAKEN.has(code)) return { _tag: "Rejected", reason: `smtp:${code}` }
  if (e.name === "AbortError" || e.name === "TimeoutError") return { _tag: "Ambiguous", reason: "abort" }
  return { _tag: "Ambiguous", reason: code ? `error:${code}` : "error" }
}
