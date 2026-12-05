import { beforeAll, expect, it, vi } from "vitest"

Object.assign(process.env, {
  NODE_ENV: "test",
  BETTER_AUTH_SECRET: "test-secret-with-at-least-thirty-two-characters",
  ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  DB_HOST: "localhost",
  DB_USER: "postgres",
  DB_PASS: "postgres",
  DB_NAME: "people_test",
})
let telegramUsernames: typeof import("@/people/telegram-pg").telegramUsernames
let encryptUser: typeof import("@/utils/users").encryptUser
beforeAll(async () => {
  ;({ telegramUsernames } = await import("@/people/telegram-pg"))
  ;({ encryptUser } = await import("@/utils/users"))
})

/** A database whose `select … from … where` answers `rows`, recording what was asked. */
function fakeDb(rows: { id: number; username: string | null }[]) {
  const where = vi.fn(async () => rows)
  const db = { select: () => ({ from: () => ({ where }) }) }
  return { db: db as never, where }
}

it("decrypts the usernames the bot keeps in tg_users, by Telegram ID", async () => {
  const anna = await encryptUser({ id: 202, firstName: "Anna", username: "@Anna_Now", isBot: false })
  const { db, where } = fakeDb([
    { id: 202, username: anna.username ?? null },
    { id: 303, username: null },
    { id: 404, username: "not-encrypted" },
  ])
  const warn = vi.spyOn((await import("@/logger")).logger, "warn").mockImplementation(() => {})
  const usernames = await telegramUsernames(db)(["202", "303", "404"])
  // The bot stores usernames lowercased, without the @; a user without one has none. One that can't be decrypted is
  // left out, as if the bot never saw them.
  expect(usernames).toEqual(
    new Map([
      ["202", "anna_now"],
      ["303", null],
    ])
  )
  expect(where).toHaveBeenCalledOnce()
  expect(warn).toHaveBeenCalledOnce()
  warn.mockRestore()
})

it("asks nothing for IDs that aren't Telegram user IDs", async () => {
  const { db, where } = fakeDb([])
  expect(await telegramUsernames(db)(["", "abc", "-5", "1".repeat(17), "9007199254740993"])).toEqual(new Map())
  expect(where).not.toHaveBeenCalled()
  // 52-bit Telegram IDs have up to 16 digits.
  await telegramUsernames(db)(["4503599627370495"])
  expect(where).toHaveBeenCalledOnce()
})
