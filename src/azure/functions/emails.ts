import { RetryHandlerOptions } from "@microsoft/microsoft-graph-client"
import MailComposer from "nodemailer/lib/mail-composer/index.js"
import type { JSX } from "react"
import { renderEmail } from "@/emails/render"
import { env } from "@/env"
import { logger } from "@/logger"
import { getAzureClient } from "../client"

export type EmailAttachment = { filename: string; content: Uint8Array; contentType: string }

/** Where replies go instead of the sender's mailbox. */
export type EmailOptions = {
  replyTo?: { name: string; address: string }
  /** Another mailbox than AZURE_EMAIL_SENDER; the app needs Mail.Send on it too. */
  from?: string
  /** Carbon copy, as the `Cc` header of the MIME message (Graph takes the recipients from it). */
  cc?: string[]
  throwOnError?: boolean
  messageId?: string
  /** Cancels the request, e.g. when the caller stops waiting for it. */
  signal?: AbortSignal
  /**
   * Turns off the Graph client's own retries of 429, 503 and 504, for a caller that retries on its own: otherwise a
   * request it gave up on could still be sent later.
   */
  noRetry?: boolean
  /** Sensitive messages can opt out of transport diagnostics. The caller logs the safe delivery ID. */
  logDelivery?: boolean
}

export async function sendEmail(
  to: string | string[],
  subject: string,
  component: JSX.Element,
  attachments: EmailAttachment[] = [],
  options: EmailOptions = {}
) {
  const { html, text, inlineImages } = await renderEmail(component)
  const senderAddress = options.from ?? env.AZURE_EMAIL_SENDER
  const sender = encodeURIComponent(senderAddress)

  // To send multipart emails (both HTML and plain text) with Microsoft Graph API,
  // we need to send raw MIME content.
  const mail = new MailComposer({
    from: { name: "PoliNetwork APS", address: senderAddress },
    to,
    cc: options.cc?.length ? options.cc : undefined,
    replyTo: options.replyTo,
    subject,
    text,
    html,
    messageId: options.messageId,
    attachments: [
      ...inlineImages,
      ...attachments.map((a) => ({
        filename: a.filename,
        content: Buffer.from(a.content),
        contentType: a.contentType,
      })),
    ],
  })
  const mimeMessage = await mail.compile().build()
  const base64Encoded = mimeMessage.toString("base64")

  try {
    const client = getAzureClient()
    const request = client.api(`/users/${sender}/sendMail`).header("Content-Type", "text/plain")
    if (options.noRetry) request.middlewareOptions([new RetryHandlerOptions(0, 0)])
    if (options.signal) request.option("signal", options.signal)
    options.signal?.throwIfAborted()
    await request.post(base64Encoded)
    if (options.logDelivery !== false) logger.info({ subject, to, cc: options.cc }, "[Azure Graph API] Email sent")

    return true
  } catch (error) {
    if (options.logDelivery !== false) logger.error({ error }, "[Azure Graph API] Could not send email")
    if (options.throwOnError) throw error
    return false
  }
}
