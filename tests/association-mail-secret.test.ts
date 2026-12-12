import { createCipheriv, createDecipheriv, hkdfSync } from "node:crypto"
import { beforeAll, describe, expect, it } from "vitest"

const ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
Object.assign(process.env, {
  NODE_ENV: "test",
  ENCRYPTION_KEY,
  DB_HOST: "localhost",
  DB_PORT: "5432",
  DB_USER: "postgres",
  DB_PASS: "postgres",
  DB_NAME: "mail_secret_test",
  AZURE_TENANT_ID: "tenant",
  AZURE_CLIENT_ID: "client",
  AZURE_CLIENT_SECRET: "secret",
  AZURE_EMAIL_SENDER: "noreply@example.com",
})

type MailSecret = typeof import("@/associations/mail-secret")
let sealInvitation: MailSecret["sealInvitation"]
let openMail: MailSecret["openMail"]
let DecryptError: typeof import("@/utils/cipher")["DecryptError"]

beforeAll(async () => {
  ;({ sealInvitation, openMail } = await import("@/associations/mail-secret"))
  ;({ DecryptError } = await import("@/utils/cipher"))
})

const action = { label: "Accept", url: "https://example.org/accept?token=synthetic-token-0001" }
const mail = {
  id: "invite:fixed-vector",
  to: "someone@example.org",
  subject: "Invitation",
  text: "You are invited",
  action,
  invitation: { associationId: "assoc-1", requestId: "req-1", hash: "hash-1" },
}
/** `action` sealed for `mail.id` by the outbox code before it moved onto the shared cipher helpers. */
const STORED =
  "DxXHvpcehUn5hIsNCJuNPfeJJces-8pKzpTLm3ux4E1QFCeWZ6Nda4coQCdRkdK6mSSqlyOBcJxoNcFBX5gfmuP08xxprMxnjin5FLMtxt1QQXafIbiwEFMvcdPghaALMrbTPTe98ENWNe54"

/** The outbox's original algorithm, written out: HKDF-SHA256 with info `association-outbox`, nonce ‖ tag ‖ ciphertext. */
const originalKey = () =>
  Buffer.from(hkdfSync("sha256", Buffer.from(ENCRYPTION_KEY, "hex"), "", "association-outbox", 32))

describe("association outbox secrets", () => {
  it("still opens actions sealed by the original code", () => {
    const { action: _, ...rest } = mail
    expect(openMail({ ...rest, sealedAction: STORED })).toEqual(mail)
  })

  it("seals in the original layout, under the original key", () => {
    const sealed = sealInvitation(mail)
    expect(sealed.action).toBeUndefined()
    const bytes = Buffer.from(sealed.sealedAction ?? "", "base64url")
    const decipher = createDecipheriv("aes-256-gcm", originalKey(), bytes.subarray(0, 12), { authTagLength: 16 })
      .setAAD(Buffer.from(mail.id))
      .setAuthTag(bytes.subarray(12, 28))
    const plain = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8")
    expect(JSON.parse(plain)).toEqual(action)
    expect(openMail(sealed)).toEqual(mail)
  })

  it("leaves mail without an invitation as it is", () => {
    const { invitation: _, ...plain } = mail
    expect(sealInvitation(plain)).toBe(plain)
    expect(openMail(plain)).toBe(plain)
  })

  it("rejects a sealed action moved to another mail, truncated, malformed or with a short tag", () => {
    const bytes = Buffer.from(STORED, "base64url")
    // A valid 4-byte tag over an empty plaintext: refused by the length check and the pinned tag length, whatever the
    // runtime does with short tags when no length is given (Node deprecated accepting them, DEP0182).
    const cipher = createCipheriv("aes-256-gcm", originalKey(), Buffer.alloc(12, 1), { authTagLength: 4 })
    cipher.setAAD(Buffer.from(mail.id)).final()
    const shortTag = Buffer.concat([Buffer.alloc(12, 1), cipher.getAuthTag()]).toString("base64url")

    const cases: [string, string][] = [
      [mail.id.replace("fixed", "other"), STORED],
      [mail.id, bytes.subarray(0, 27).toString("base64url")],
      [mail.id, bytes.subarray(0, bytes.length - 1).toString("base64url")],
      [mail.id, `${STORED}=`],
      [mail.id, `${STORED}A`],
      [mail.id, `${STORED.slice(0, 10)}!${STORED.slice(11)}`],
      [mail.id, shortTag],
    ]
    for (const [id, sealedAction] of cases) {
      expect(() => openMail({ ...mail, id, action: undefined, sealedAction }), sealedAction).toThrow(DecryptError)
    }
  })
})
