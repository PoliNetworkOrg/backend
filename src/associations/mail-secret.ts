import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto"
import { env } from "@/env"
import type { Mail } from "./service"

const key = Buffer.from(hkdfSync("sha256", Buffer.from(env.ENCRYPTION_KEY, "hex"), "", "association-outbox", 32))

export type QueuedMail = Mail & { sealedAction?: string }

export function sealInvitation(mail: Mail): QueuedMail {
  if (!mail.invitation || !mail.action) return mail
  const nonce = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", key, nonce).setAAD(Buffer.from(mail.id))
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(mail.action)), cipher.final()])
  return {
    ...mail,
    action: undefined,
    sealedAction: Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString("base64url"),
  }
}

export function openMail(mail: QueuedMail): Mail {
  if (!mail.sealedAction) return mail
  const sealed = Buffer.from(mail.sealedAction, "base64url")
  const cipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, 12))
    .setAAD(Buffer.from(mail.id))
    .setAuthTag(sealed.subarray(12, 28))
  const action = JSON.parse(Buffer.concat([cipher.update(sealed.subarray(28)), cipher.final()]).toString("utf8"))
  const { sealedAction: _, ...message } = mail
  return { ...message, action }
}
