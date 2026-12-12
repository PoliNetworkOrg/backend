import { PgVarchar } from "drizzle-orm/pg-core"
import { beforeAll, beforeEach, describe, expect, it } from "vitest"

type CipherModule = typeof import("@/utils/cipher")
let FieldCipher: CipherModule["FieldCipher"]
let BlindIndex: CipherModule["BlindIndex"]
let DecryptError: CipherModule["DecryptError"]
let resetClaimedKeyLabels: CipherModule["resetClaimedKeyLabels"]
let isSealed: CipherModule["isSealed"]

const TEST_ENV: Record<string, string> = {
  NODE_ENV: "test",
  ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  DB_HOST: "localhost",
  DB_PORT: "5432",
  DB_USER: "postgres",
  DB_PASS: "postgres",
  DB_NAME: "polinetwork_backend_test",
  AZURE_TENANT_ID: "tenant",
  AZURE_CLIENT_ID: "client",
  AZURE_CLIENT_SECRET: "secret",
  AZURE_EMAIL_SENDER: "noreply@example.com",
}

/** "hello deterministic cipher" in the legacy zero-IV format, under the PBKDF2 key salted with "deterministic-salt". */
const LEGACY_PAYLOAD =
  "000000000000000000000000:092f3bf7c5a35fdd138797a99288c13436fd3bc2ef2e8a56e788:67e19f6b04eadf1f3dc0ee7c39221318"
/** "written with a random IV" in the legacy format as written before April 2026, under the same key. */
const RANDOM_IV_LEGACY_PAYLOAD =
  "8d1f2a4b6c7e90a1b2c3d4e5:272c74599fd1c935547a582701f7695826737ca635281185:82af6e8f149107b3688aaf31b550dab4"
const V2_PAYLOAD = /^v2\.k1\.[A-Za-z0-9_-]+$/

const userContext = ["tg_users", 42, "first_name"] as const

beforeAll(async () => {
  Object.assign(process.env, TEST_ENV)
  ;({ FieldCipher, BlindIndex, DecryptError, resetClaimedKeyLabels, isSealed } = await import("@/utils/cipher"))
})

beforeEach(() => {
  resetClaimedKeyLabels()
})

function sealedBytes(payload: string): Buffer {
  return Buffer.from(payload.split(".")[2], "base64url")
}

function withBytes(bytes: Buffer): string {
  return `v2.k1.${bytes.toString("base64url")}`
}

describe("FieldCipher v2 format", () => {
  it("round-trips text bound to its row and column", () => {
    const cipher = new FieldCipher("roundtrip")
    const plainText = "The quick brown fox jumps over 13 lazy dogs 🦊"

    const sealed = cipher.seal(plainText, userContext)

    expect(sealed).toMatch(V2_PAYLOAD)
    expect(cipher.decrypt(sealed, userContext)).toBe(plainText)
  })

  it("uses a fresh nonce for every encryption", () => {
    const cipher = new FieldCipher("fresh-nonce")

    const first = cipher.seal("same value", userContext)
    const second = cipher.seal("same value", userContext)

    expect(first).not.toBe(second)
    expect(sealedBytes(first).subarray(0, 12)).not.toEqual(sealedBytes(second).subarray(0, 12))
    expect(cipher.decrypt(first, userContext)).toBe("same value")
    expect(cipher.decrypt(second, userContext)).toBe("same value")
  })

  it("seals the empty string like any other value", () => {
    const cipher = new FieldCipher("empty")

    const sealed = cipher.seal("", userContext)

    expect(sealed).toMatch(V2_PAYLOAD)
    expect(cipher.decrypt(sealed, userContext)).toBe("")
  })

  it("encodes numeric, bigint and integer-string ids the same way", () => {
    const cipher = new FieldCipher("id-encoding")
    const sealed = cipher.seal("Anna", ["tg_users", 4_503_599_627_370_495, "first_name"])

    expect(cipher.decrypt(sealed, ["tg_users", "4503599627370495", "first_name"])).toBe("Anna")
    expect(cipher.decrypt(sealed, ["tg_users", 4_503_599_627_370_495n, "first_name"])).toBe("Anna")
    expect(cipher.decrypt(cipher.seal("Anna", ["tg_users", "042", "first_name"]), ["tg_users", 42, "first_name"])).toBe(
      "Anna"
    )
    expect(() => cipher.seal("Anna", ["tg_users", 1.5, "first_name"])).toThrow("must be integers")
    expect(() => cipher.seal("Anna", ["tg_users", 2 ** 53, "first_name"])).toThrow("must be integers")
  })

  it("refuses a value moved to another row, column or purpose", () => {
    const cipher = new FieldCipher("binding")
    const other = new FieldCipher("binding-other")
    const sealed = cipher.seal("Anna", userContext)

    expect(() => cipher.decrypt(sealed, ["tg_users", 43, "first_name"])).toThrow(DecryptError)
    expect(() => cipher.decrypt(sealed, ["tg_users", 42, "last_name"])).toThrow(DecryptError)
    expect(() => cipher.decrypt(sealed, ["tg_messages", 42, "first_name"])).toThrow(DecryptError)
    expect(() => other.decrypt(sealed, userContext)).toThrow(DecryptError)
  })

  it("refuses tampered, truncated or malformed payloads with DecryptError", () => {
    const cipher = new FieldCipher("tamper")
    const sealed = cipher.seal("sensitive-data", userContext)
    const bytes = sealedBytes(sealed)

    const flip = (index: number) => {
      const copy = Buffer.from(bytes)
      copy[index] ^= 0x01
      return withBytes(copy)
    }
    const cases = [
      flip(0), // nonce
      flip(12), // tag
      flip(bytes.length - 1), // ciphertext
      withBytes(bytes.subarray(0, 27)), // shorter than nonce and tag
      withBytes(bytes.subarray(0, bytes.length - 1)),
      sealed.replace("v2.k1.", "v2.k2."), // unknown key
      `${sealed}.extra`,
      `${sealed}=`, // padding is not base64url
      `${sealed}A`, // a dangling character the decoder would skip
      "v2.k1.",
      "v2.k1.!!!!",
    ]
    for (const payload of cases) {
      expect(() => cipher.decrypt(payload, userContext), payload).toThrow(DecryptError)
    }
  })

  it("fits the worst-case values in their columns", async () => {
    const { users } = await import("@/db/schema/tg/users")
    const { messages } = await import("@/db/schema/tg/messages")
    const cipher = new FieldCipher("capacity")
    const length = (column: unknown) => {
      if (!(column instanceof PgVarchar)) throw new Error("Expected a varchar column")
      return column.length ?? 0
    }

    // 64 UTF-16 code units of three-byte characters is the longest name Telegram allows.
    const name = cipher.seal("界".repeat(64), userContext)
    expect(name.length).toBe(300)
    expect(length(users.firstName)).toBeGreaterThanOrEqual(name.length)
    expect(length(users.lastName)).toBeGreaterThanOrEqual(name.length)

    const username = cipher.seal("a".repeat(32), userContext)
    expect(username.length).toBe(86)
    expect(length(users.username)).toBeGreaterThanOrEqual(username.length)

    expect(length(messages.message)).toBeGreaterThanOrEqual(cipher.seal("é".repeat(3000), userContext).length)
  })
})

describe("FieldCipher legacy format", () => {
  it("still decrypts zero-IV payloads written before v2, whatever the context", () => {
    const cipher = new FieldCipher("legacy-read", { legacySalt: "deterministic-salt" })

    expect(cipher.decrypt(LEGACY_PAYLOAD, userContext)).toBe("hello deterministic cipher")
    expect(cipher.decrypt(LEGACY_PAYLOAD, ["tg_users", 1, "username"])).toBe("hello deterministic cipher")
    expect(cipher.decrypt("", userContext)).toBe("")
  })

  it("no longer writes the legacy format: encrypt seals in v2, even with a legacy key", () => {
    const cipher = new FieldCipher("legacy-write", { legacySalt: "deterministic-salt" })

    const encrypted = cipher.encrypt("hello deterministic cipher", userContext)
    expect(encrypted).toMatch(V2_PAYLOAD)
    expect(encrypted).not.toBe(cipher.encrypt("hello deterministic cipher", userContext))
    expect(cipher.decrypt(encrypted, userContext)).toBe("hello deterministic cipher")
    expect(() => cipher.decrypt(encrypted, ["tg_users", 43, "first_name"])).toThrow(DecryptError)
    expect(cipher.encrypt("", userContext)).toMatch(V2_PAYLOAD)
    expect(cipher.decrypt(cipher.encrypt("", userContext), userContext)).toBe("")
    // Kept only to find and seed legacy rows until part 3 of backend#136.
    expect(cipher.legacyEncrypt("hello deterministic cipher")).toBe(LEGACY_PAYLOAD)
  })

  it("tells v2 payloads from legacy ones", () => {
    expect(isSealed(new FieldCipher("is-sealed").encrypt("x", userContext))).toBe(true)
    expect(isSealed(LEGACY_PAYLOAD)).toBe(false)
    expect(isSealed(RANDOM_IV_LEGACY_PAYLOAD)).toBe(false)
    expect(isSealed("")).toBe(false)
  })

  it("still decrypts legacy payloads written with a random IV before April 2026", () => {
    const cipher = new FieldCipher("legacy-random-iv", { legacySalt: "deterministic-salt" })

    expect(cipher.decrypt(RANDOM_IV_LEGACY_PAYLOAD, userContext)).toBe("written with a random IV")
  })

  it("accepts the legacy format only with a 12-byte IV and well-formed lowercase hex", () => {
    const cipher = new FieldCipher("legacy-strict", { legacySalt: "deterministic-salt" })
    const [, ciphertext, tag] = LEGACY_PAYLOAD.split(":")

    const cases = [
      `00:${ciphertext}:${tag}`,
      `000000000000000000000000:${ciphertext.slice(1)}:${tag}`, // odd-length hex
      `000000000000000000000000:${ciphertext.toUpperCase()}:${tag}`,
      `000000000000000000000000:${ciphertext}:${tag.slice(0, 16)}`, // short tag
      `000000000000000000000000::${tag}`,
      "not-a-valid-payload",
    ]
    for (const payload of cases) {
      expect(() => cipher.decrypt(payload, userContext), payload).toThrow(DecryptError)
    }
  })

  it("reports a tampered legacy payload as DecryptError", () => {
    const cipher = new FieldCipher("legacy-tamper", { legacySalt: "deterministic-salt" })
    const [iv, ciphertext, tag] = LEGACY_PAYLOAD.split(":")

    expect(() => cipher.decrypt(`${iv}:${ciphertext.slice(0, -2)}aa:${tag}`, userContext)).toThrow(DecryptError)
  })

  it("refuses legacy payloads when the cipher has no legacy key", () => {
    const cipher = new FieldCipher("no-legacy")

    expect(() => cipher.decrypt(LEGACY_PAYLOAD, userContext)).toThrow(DecryptError)
    expect(() => cipher.legacyEncrypt("x")).toThrow("No legacy key")
  })
})

describe("key labels", () => {
  it("gives each purpose its own key, once", () => {
    new FieldCipher("duplicate")
    expect(() => new FieldCipher("duplicate")).toThrow("already in use")

    new FieldCipher("legacy-a", { legacySalt: "shared-salt" })
    expect(() => new FieldCipher("legacy-b", { legacySalt: "shared-salt" })).toThrow("already in use")

    new BlindIndex("index")
    expect(() => new BlindIndex("index")).toThrow("already in use")
  })
})

describe("BlindIndex", () => {
  it("is stable for equal values and differs across values and purposes", () => {
    const index = new BlindIndex("blind")
    const other = new BlindIndex("blind-other")

    expect(index.digest("anna_now")).toMatch(/^[0-9a-f]{64}$/)
    expect(index.digest("anna_now")).toBe(index.digest("anna_now"))
    expect(index.digest("anna_now")).not.toBe(index.digest("anna_nov"))
    expect(index.digest("anna_now")).not.toBe(other.digest("anna_now"))
  })
})
