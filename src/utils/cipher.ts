import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto"
import { env } from "@/env"

/**
 * Encryption of single database fields (Telegram names, usernames and messages).
 *
 * The format is `v2.<kid>.<base64url(nonce ‖ tag ‖ ciphertext)>`: AES-256-GCM with a random 96-bit nonce,
 * a 128-bit tag and a key derived with HKDF from `ENCRYPTION_KEY` for each purpose and key generation (`kid`). Each
 * value is bound, as additional authenticated data, to the row and column it belongs to, so a ciphertext copied into
 * another row or column does not decrypt.
 *
 * It is the only format read. The legacy `<iv>:<ciphertext>:<tag>` format (backend#136: a fixed all-zero IV since
 * April 2026, a random one before) and its bare `""` are rejected like any other malformed payload: part 2's job
 * converted every existing row before this was removed. See docs/telegram-encryption.md.
 */

const ALGORITHM = "aes-256-gcm"
const KEY_SIZE = 32
const NONCE_SIZE = 12
const TAG_SIZE = 16
const FORMAT = "v2"
const CURRENT_KID = "k1"
const KIDS = [CURRENT_KID] as const

const BASE64URL = /^[A-Za-z0-9_-]+$/

const MASTER_KEY = Buffer.from(env.ENCRYPTION_KEY, "hex")

export class DecryptError extends Error {}

/**
 * The row and column a value belongs to: the table first, then the values that identify the row, then the column
 * where there is more than one encrypted column. Ids may be numbers, bigints or integer strings (Bun SQL returns
 * `int8` as a string): all three encode as the canonical decimal string.
 */
export type CipherContext = readonly [table: string, ...parts: (string | number | bigint)[]]

const claimedLabels = new Set<string>()

function claim(label: string) {
  if (claimedLabels.has(label)) throw new Error(`The key label "${label}" is already in use`)
  claimedLabels.add(label)
}

/** Test-only: forgets which key labels were claimed, so a test can construct the same cipher again. */
export function resetClaimedKeyLabels() {
  claimedLabels.clear()
}

/** A 256-bit key for one purpose, derived from `ENCRYPTION_KEY` with HKDF-SHA256 (empty salt, `label` as info). */
export function subkey(label: string): Buffer {
  return Buffer.from(hkdfSync("sha256", MASTER_KEY, Buffer.alloc(0), label, KEY_SIZE))
}

/**
 * AES-256-GCM under `key` with a random 96-bit nonce and a 128-bit tag, bound to `aad`: `base64url(nonce ‖ tag ‖
 * ciphertext)`, without padding. The body of a v2 payload, and the sealed form of other secrets.
 */
export function sealBody(key: Buffer, plaintext: string, aad: Buffer): string {
  const nonce = randomBytes(NONCE_SIZE)
  const cipher = createCipheriv(ALGORITHM, key, nonce, { authTagLength: TAG_SIZE })
  cipher.setAAD(aad)
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()])
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString("base64url")
}

/**
 * Opens what {@link sealBody} produced. Parsing is strict: canonical base64url, a full nonce and a full 128-bit tag.
 *
 * @throws DecryptError if the body is malformed, was sealed with other additional data, or fails authentication.
 */
export function openBody(key: Buffer, body: string, aad: Buffer): string {
  if (!BASE64URL.test(body)) throw new DecryptError("Invalid encrypted payload format.")
  const sealed = Buffer.from(body, "base64url")
  // Base64url decoding skips what it can't read: insist on the canonical encoding.
  if (sealed.toString("base64url") !== body || sealed.length < NONCE_SIZE + TAG_SIZE) {
    throw new DecryptError("Invalid encrypted payload format.")
  }

  try {
    const decipher = createDecipheriv(ALGORITHM, key, sealed.subarray(0, NONCE_SIZE), { authTagLength: TAG_SIZE })
    decipher.setAAD(aad)
    decipher.setAuthTag(sealed.subarray(NONCE_SIZE, NONCE_SIZE + TAG_SIZE))
    return Buffer.concat([decipher.update(sealed.subarray(NONCE_SIZE + TAG_SIZE)), decipher.final()]).toString("utf8")
  } catch {
    throw new DecryptError("Unable to decrypt the payload.")
  }
}

function keyLabel(purpose: string, algorithm: string, kid: string) {
  return `polinetwork-backend/${purpose}/${algorithm}/${kid}`
}

function encodePart(part: string | number | bigint): string {
  if (typeof part === "string") return /^-?\d+$/.test(part) ? BigInt(part).toString() : part
  if (typeof part === "bigint") return part.toString()
  if (Number.isSafeInteger(part)) return BigInt(part).toString()
  throw new Error(`Cipher context values must be integers or strings, got ${part}`)
}

function additionalData(kid: string, purpose: string, context: CipherContext): Buffer {
  return Buffer.from(JSON.stringify([FORMAT, kid, purpose, ...context.map(encodePart)]), "utf8")
}

export class FieldCipher {
  private readonly keys: ReadonlyMap<string, Buffer>

  /** @param purpose What the cipher protects, e.g. `tg.users`. Each purpose gets its own key. */
  constructor(private readonly purpose: string) {
    const keys = new Map<string, Buffer>()
    for (const kid of KIDS) {
      const label = keyLabel(purpose, ALGORITHM, kid)
      claim(label)
      keys.set(kid, subkey(label))
    }
    this.keys = keys
  }

  /**
   * Encrypts a field for storage, in the v2 format ({@link seal}). `context` names the row and column the value is
   * written to, built from the same ids its readers pass to {@link decrypt}.
   */
  encrypt(text: string, context: CipherContext): string {
    return this.seal(text, context)
  }

  /** Encrypts a field in the v2 format, bound to `context`. The empty string is sealed like any other value. */
  seal(text: string, context: CipherContext): string {
    const key = this.keys.get(CURRENT_KID)
    if (!key) throw new Error("The current key is missing")
    return `${FORMAT}.${CURRENT_KID}.${sealBody(key, text, additionalData(CURRENT_KID, this.purpose, context))}`
  }

  /**
   * Decrypts a field read from the database. `context` must name the row and column it was read from, taken from the
   * stored row rather than from the request.
   *
   * @throws DecryptError if the payload is not in the v2 format (a legacy payload, or `""`), is malformed, was written
   * for another row or column, or fails authentication.
   */
  decrypt(payload: string, context: CipherContext): string {
    const parts = payload.split(".")
    if (parts.length !== 3 || parts[0] !== FORMAT) throw new DecryptError("Invalid encrypted payload format.")
    const [, kid, body] = parts

    const key = this.keys.get(kid)
    if (!key) throw new DecryptError("Unknown encryption key.")
    return openBody(key, body, additionalData(kid, this.purpose, context))
  }
}

/**
 * A keyed hash for finding encrypted values by equality (a blind index): HMAC-SHA256 under a key derived from
 * `ENCRYPTION_KEY` for this purpose alone. It reveals which rows share a value, and nothing else without the key.
 */
export class BlindIndex {
  private readonly key: Buffer

  constructor(purpose: string) {
    const label = keyLabel(purpose, "hmac-sha256", CURRENT_KID)
    claim(label)
    this.key = subkey(label)
  }

  /** The index of a value, as 64 lowercase hex characters. Normalize the value first. */
  digest(value: string): string {
    return createHmac("sha256", this.key).update(value, "utf8").digest("hex")
  }
}
