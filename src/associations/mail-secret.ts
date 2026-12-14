import { openBody, sealBody, subkey } from "@/utils/cipher"
import type { Mail } from "./service"

/**
 * Seals an invitation's action (its link carries the invitation token) while the mail waits in the outbox:
 * `base64url(nonce ‖ tag ‖ ciphertext)`, AES-256-GCM bound to the mail's id, under the HKDF subkey `association-outbox`.
 * The layout and the key are those the outbox has always stored, so queued mail keeps opening.
 */
const key = subkey("association-outbox")

export type QueuedMail = Mail & { sealedAction?: string }

export function sealInvitation(mail: Mail): QueuedMail {
  if (!mail.invitation || !mail.action) return mail
  return {
    ...mail,
    action: undefined,
    sealedAction: sealBody(key, JSON.stringify(mail.action), Buffer.from(mail.id, "utf8")),
  }
}

/** @throws DecryptError if the sealed action is malformed, belongs to another mail or fails authentication. */
export function openMail(mail: QueuedMail): Mail {
  if (!mail.sealedAction) return mail
  const action = JSON.parse(openBody(key, mail.sealedAction, Buffer.from(mail.id, "utf8")))
  const { sealedAction: _, ...message } = mail
  return { ...message, action }
}
