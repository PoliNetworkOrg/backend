import * as Schema from "effect/Schema"

/**
 * The delivery's failures. Their fields are bounded on purpose: an id, a step and a short code, never a message, an
 * address or a mail, so that logging or returning one cannot leak what the mail carried.
 */
const Code = Schema.String.check(Schema.isMaxLength(64))
const MailId = Schema.String.check(Schema.isMaxLength(64))

/** A short, safe code for an error: a database or system error code, or the error's name. */
export function errorCode(error: unknown): string {
  for (let e: unknown = error, depth = 0; e && depth < 5; depth++) {
    const code = (e as { code?: unknown }).code
    if (typeof code === "string" && /^[\w.:-]{1,32}$/.test(code)) return code
    e = (e as { cause?: unknown }).cause
  }
  const name = (error as { name?: unknown } | null)?.name
  return typeof name === "string" && /^[\w.:-]{1,32}$/.test(name) ? name : "unknown"
}

/** The outbox table could not be read or written. */
export class AssociationMailStoreError extends Schema.TaggedError<AssociationMailStoreError>()(
  "AssociationMailStoreError",
  {
    operation: Schema.Literals([
      "claim",
      "skip",
      "pause",
      "retry",
      "dispatch",
      "record",
      "sweep",
      "housekeeping",
      "duplicateCheck",
    ]),
    code: Code,
  }
) {}

/**
 * A fenced write changed no row: another worker reclaimed the mail, a merge moved it, the lease expired or an operator
 * resolved it. The worker stops working on it at once; whoever holds it now finishes it.
 */
export class AssociationMailStaleClaim extends Schema.TaggedError<AssociationMailStaleClaim>()(
  "AssociationMailStaleClaim",
  {
    mailId: MailId,
    step: Schema.Literals(["skip", "pause", "retry", "dispatch", "record"]),
  }
) {}

/** A check made just before dispatch could not be completed. Nothing was sent: the attempt is retried later. */
export class AssociationRecipientCheckError extends Schema.TaggedError<AssociationRecipientCheckError>()(
  "AssociationRecipientCheckError",
  {
    mailId: MailId,
    check: Schema.Literals(["invitation", "recipient", "accessConfirmation", "duplicate", "open", "eventInvite"]),
    code: Code,
  }
) {}

export type AssociationDeliveryError =
  | AssociationMailStoreError
  | AssociationMailStaleClaim
  | AssociationRecipientCheckError
