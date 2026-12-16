import { openBody, sealBody, subkey } from "@/utils/cipher"
import type { InviteMail, QueuedInviteMail } from "./mail"

/**
 * Seals an invitation's action (its link carries the invitation token) while the email waits in the outbox:
 * `base64url(nonce ‖ tag ‖ ciphertext)`, AES-256-GCM bound to the email's id, under the HKDF subkey `project-outbox`, as
 * the associations' outbox does with its own key.
 */
const key = subkey("project-outbox")

export function sealInviteMail(mail: InviteMail): QueuedInviteMail {
  const { action, ...rest } = mail
  return { ...rest, sealedAction: sealBody(key, JSON.stringify(action), Buffer.from(mail.id, "utf8")) }
}

/** @throws DecryptError if the sealed action is malformed, belongs to another email or fails authentication. */
export function openInviteMail(mail: QueuedInviteMail): InviteMail {
  const { sealedAction, ...rest } = mail
  return { ...rest, action: JSON.parse(openBody(key, sealedAction, Buffer.from(mail.id, "utf8"))) }
}
