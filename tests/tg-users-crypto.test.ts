import { beforeAll, describe, expect, it } from "vitest"

Object.assign(process.env, {
  NODE_ENV: "test",
  ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  DB_HOST: "localhost",
  DB_USER: "postgres",
  DB_PASS: "postgres",
  DB_NAME: "tg_users_crypto_test",
})

type UsersModule = typeof import("@/utils/users")
let users: UsersModule

beforeAll(async () => {
  users = await import("@/utils/users")
})

describe("normalizeTelegramUsername", () => {
  it.each([
    ["Anna_Now", "anna_now"],
    ["@Anna_Now", "anna_now"],
    ["  @anna_now  ", "anna_now"],
    ["a".repeat(32), "a".repeat(32)],
  ])("normalizes %j to %j", (raw, expected) => {
    expect(users.normalizeTelegramUsername(raw)).toBe(expected)
  })

  it.each([
    [""],
    ["@"],
    ["@@anna"],
    ["an@na"],
    ["anna now"],
    ["a".repeat(33)],
    ["Knna"], // the Kelvin sign lowercases to an ASCII "k"
    ["änna"],
  ])("rejects %j", (raw) => {
    expect(users.normalizeTelegramUsername(raw)).toBeNull()
  })
})

describe("encryptUser and decryptUser", () => {
  const row = (inserted: Awaited<ReturnType<UsersModule["encryptUser"]>>) => ({
    ...inserted,
    lastName: inserted.lastName ?? null,
    username: inserted.username ?? null,
    usernameIndex: inserted.usernameIndex ?? null,
    langCode: inserted.langCode ?? null,
    createdAt: new Date(),
    updatedAt: null,
  })

  it("stores the normalized username with its blind index, and reads the user back", async () => {
    const inserted = await users.encryptUser({
      id: 202,
      firstName: "Anna",
      lastName: "Rossi",
      username: "@Anna_Now",
      isBot: false,
    })

    expect(inserted.usernameIndex).toBe(users.usernameIndex("anna_now"))
    for (const value of [inserted.firstName, inserted.lastName, inserted.username]) {
      expect(value).toMatch(/^v2\.k1\.[A-Za-z0-9_-]+$/)
    }
    // Each value is bound to its own row and column.
    expect(() => users.userCipher.decrypt(inserted.firstName, users.userFieldContext(202, "last_name"))).toThrow(
      "Unable to decrypt"
    )
    expect(() => users.userCipher.decrypt(inserted.firstName, users.userFieldContext(203, "first_name"))).toThrow(
      "Unable to decrypt"
    )
    expect(await users.decryptUser(row(inserted))).toEqual({
      id: 202,
      firstName: "Anna",
      lastName: "Rossi",
      username: "anna_now",
      isBot: false,
      langCode: undefined,
    })
  })

  it("stores neither username nor index for a user without a valid username", async () => {
    for (const username of [undefined, "", "not valid"]) {
      const inserted = await users.encryptUser({ id: 303, firstName: "Luca", username, isBot: false })
      expect(inserted.username).toBeNull()
      expect(inserted.usernameIndex).toBeNull()
    }
  })

  it("reads users whose fields are already in the v2 format, bound to their own row", async () => {
    const seal = (id: number, column: "first_name" | "username", value: string) =>
      users.userCipher.seal(value, users.userFieldContext(id, column))
    const stored = row({
      userId: 404,
      firstName: seal(404, "first_name", "Sara"),
      username: seal(404, "username", "sara_big"),
      usernameIndex: users.usernameIndex("sara_big"),
      isBot: false,
    })

    expect(await users.decryptUser(stored)).toMatchObject({ id: 404, firstName: "Sara", username: "sara_big" })
    await expect(users.decryptUser({ ...stored, userId: 405 })).rejects.toThrow("Unable to decrypt")
  })
})
