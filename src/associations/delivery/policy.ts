import type { QueuedMail } from "../mail-secret"

/**
 * The delivery policy of association mail, as the outbox has always applied it, from before the delivery states.
 */

/** Claims per drain, taken and sent one at a time. */
export const MAX_CLAIMS_PER_DRAIN = 20
/** How long a claim, then a dispatch, holds a row; compared with the database's clock only. */
export const LEASE_SECONDS = 5 * 60
/** How long the provider has to answer. A send still open then has an unknown outcome. */
export const SEND_TIMEOUT_SECONDS = 60
/** Every claim counts as an attempt; the twenty-first closes the row as undeliverable without sending. */
export const MAX_ATTEMPTS = 20
/** Closed mail is deleted this long after it closed. */
export const RETENTION_DAYS = 30
/** An access confirmation delivered in the last day spares the responsible another about the same applicant. */
export const DUPLICATE_WINDOW_HOURS = 24
/**
 * An unknown outcome keeps its mail this long after the dispatch, so that an operator who confirms it was not delivered
 * can send it again. Then only the reconciliation record is left: the mail's id (its Message-ID), the attempt id and
 * the times.
 */
export const UNKNOWN_RESEND_DAYS = 7
/** The reconciliation record of an unresolved unknown outcome is deleted this long after the dispatch. */
export const UNKNOWN_EXPIRY_DAYS = RETENTION_DAYS
/** How long an answer that arrives after the send timeout is still matched to its attempt. */
export const LATE_OUTCOME_SECONDS = LEASE_SECONDS
/** The most time a database write may take while the worker is interrupted; interruption waits for it no longer. */
export const FINALIZE_TIMEOUT_SECONDS = 5

/** Seconds before the next attempt after `attempts` failed ones: one minute, doubling, capped at an hour. */
export const retryDelaySeconds = (attempts: number) => Math.min(3600, 60 * 2 ** (Math.max(1, attempts) - 1))

/** What a closed mail keeps, with `text` saying how it closed (`Delivered`, `Canceled`, `Undeliverable`). */
export const scrub = (mail: QueuedMail, text: string): QueuedMail => ({
  ...mail,
  text,
  sealedAction: undefined,
  action: undefined,
  invitation: undefined,
  // The notice of an event, a promotion or a sanction carries the note, the title and the recipient's name; its subject,
  // the title too.
  ...((mail.event || mail.promotion || mail.credits) && {
    subject: "",
    event: undefined,
    promotion: undefined,
    credits: undefined,
    recipient: undefined,
  }),
  eventInvite: undefined,
  // Kept, ids only: a confirmation delivered in the last day spares the responsible (or the account they merge into)
  // another about the same applicant.
})
