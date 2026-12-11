import { createCipheriv, createDecipheriv, createHmac, hkdfSync, pbkdf2Sync, randomBytes } from "node:crypto"
import { env } from "@/env"

/**
 * Encryption of single database fields (Telegram names, usernames and messages).
 *
 * The current format is `v2.<kid>.<base64url(nonce ‖ tag ‖ ciphertext)>`: AES-256-GCM with a random 96-bit nonce,
 * a 128-bit tag and a key derived with HKDF from `ENCRYPTION_KEY` for each purpose and key generation (`kid`). Each
 * value is bound, as additional authenticated data, to the row and column it belongs to, so a ciphertext copied into
 * another row or column does not decrypt.
 *
 * The legacy format `<iv>:<ciphertext>:<tag>` (lowercase hex) is AES-256-GCM under a PBKDF2-derived key. Since
 * April 2026 it was written with a fixed all-zero IV, which reuses the keystream for every value (backend#136); before
 * that, with a random IV, so `tg_users` rows of users the bot hasn't seen since still carry one. Both are still read,
 * until `src/tg/reencrypt.ts` has converted every existing row; nothing writes it anymore. See
 * docs/telegram-encryption.md.
 */

const ALGORITHM = "aes-256-gcm"
const KEY_SIZE = 32
const NONCE_SIZE = 12
const TAG_SIZE = 16
const FORMAT = "v2"
const PREFIX = `${FORMAT}.`
const CURRENT_KID = "k1"
const KIDS = [CURRENT_KID] as const

const LEGACY_IV = Buffer.alloc(NONCE_SIZE, 0)
const LEGACY_PAYLOAD = /^([0-9a-f]{24}):((?:[0-9a-f]{2})+):([0-9a-f]{32})$/
const BASE64URL = /^[A-Za-z0-9_-]+$/

const MASTER_KEY = Buffer.from(env.ENCRYPTION_KEY, "hex")

export class DecryptError extends Error {}

/** Whether a stored value is in the v2 format, as opposed to the legacy one (including the legacy empty string). */
export function isSealed(payload: string): boolean {
  return payload.startsWith(PREFIX)
}

/** A `LIKE` pattern that matches the values {@link isSealed} accepts, to find the rows still in the legacy format. */
export const SEALED_LIKE_PATTERN = `${PREFIX}%`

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

/** A 256-bit key for one purpose, derived from `ENCRYPTION_KEY` with HKDF-SHA256. */
function subkey(label: string): Buffer {
  return Buffer.from(hkdfSync("sha256", MASTER_KEY, Buffer.alloc(0), label, KEY_SIZE))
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
  private readonly legacyKey: Buffer | null

  /**
   * @param purpose What the cipher protects, e.g. `tg.users`. Each purpose gets its own key.
   * @param options.legacySalt The PBKDF2 salt of the legacy zero-IV format, for reading rows written with it.
   */
  constructor(
    private readonly purpose: string,
    options: { legacySalt?: string } = {}
  ) {
    const keys = new Map<string, Buffer>()
    for (const kid of KIDS) {
      const label = keyLabel(purpose, ALGORITHM, kid)
      claim(label)
      keys.set(kid, subkey(label))
    }
    this.keys = keys

    if (options.legacySalt === undefined) {
      this.legacyKey = null
    } else {
      claim(`legacy-pbkdf2/${options.legacySalt}`)
      this.legacyKey = pbkdf2Sync(MASTER_KEY, options.legacySalt, 100_000, KEY_SIZE, "sha256")
    }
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

    const nonce = randomBytes(NONCE_SIZE)
    const cipher = createCipheriv(ALGORITHM, key, nonce, { authTagLength: TAG_SIZE })
    cipher.setAAD(additionalData(CURRENT_KID, this.purpose, context))
    const ciphertext = Buffer.concat([cipher.update(text, "utf8"), cipher.final()])
    const body = Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString("base64url")

    return `${FORMAT}.${CURRENT_KID}.${body}`
  }

  /**
   * Decrypts a field read from the database. `context` must name the row and column it was read from, taken from the
   * stored row rather than from the request.
   *
   * @throws DecryptError if the payload is malformed, was written for another row or column, or fails authentication.
   */
  decrypt(payload: string, context: CipherContext): string {
    // The legacy format stored the empty string as itself.
    if (payload === "") return ""
    if (isSealed(payload)) return this.open(payload, context)
    return this.legacyDecrypt(payload)
  }

  private open(payload: string, context: CipherContext): string {
    const parts = payload.split(".")
    if (parts.length !== 3) throw new DecryptError("Invalid encrypted payload format.")
    const [, kid, body] = parts

    const key = this.keys.get(kid)
    if (!key) throw new DecryptError("Unknown encryption key.")
    if (!BASE64URL.test(body)) throw new DecryptError("Invalid encrypted payload format.")

    const sealed = Buffer.from(body, "base64url")
    // Base64url decoding skips what it can't read: insist on the canonical encoding.
    if (sealed.toString("base64url") !== body || sealed.length < NONCE_SIZE + TAG_SIZE) {
      throw new DecryptError("Invalid encrypted payload format.")
    }

    try {
      const decipher = createDecipheriv(ALGORITHM, key, sealed.subarray(0, NONCE_SIZE), { authTagLength: TAG_SIZE })
      decipher.setAAD(additionalData(kid, this.purpose, context))
      decipher.setAuthTag(sealed.subarray(NONCE_SIZE, NONCE_SIZE + TAG_SIZE))
      return Buffer.concat([decipher.update(sealed.subarray(NONCE_SIZE + TAG_SIZE)), decipher.final()]).toString("utf8")
    } catch {
      throw new DecryptError("Unable to decrypt the payload.")
    }
  }

  /**
   * The legacy zero-IV encryption. Only for finding rows written with it (the transitional username lookup) and for
   * tests that seed such rows: it reuses the keystream, so never use it to store anything new.
   */
  legacyEncrypt(text: string): string {
    if (!this.legacyKey) throw new Error(`No legacy key for ${this.purpose}`)
    if (!text) return ""

    const cipher = createCipheriv(ALGORITHM, this.legacyKey, LEGACY_IV, { authTagLength: TAG_SIZE })
    const ciphertext = cipher.update(text, "utf8", "hex") + cipher.final("hex")
    return `${LEGACY_IV.toString("hex")}:${ciphertext}:${cipher.getAuthTag().toString("hex")}`
  }

  private legacyDecrypt(payload: string): string {
    const match = LEGACY_PAYLOAD.exec(payload)
    if (!match || !this.legacyKey) throw new DecryptError("Invalid encrypted payload format.")

    try {
      const iv = Buffer.from(match[1], "hex")
      const decipher = createDecipheriv(ALGORITHM, this.legacyKey, iv, { authTagLength: TAG_SIZE })
      decipher.setAuthTag(Buffer.from(match[3], "hex"))
      return decipher.update(match[2], "hex", "utf8") + decipher.final("utf8")
    } catch {
      throw new DecryptError("Unable to decrypt the payload.")
    }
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
