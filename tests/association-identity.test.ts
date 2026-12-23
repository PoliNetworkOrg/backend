import { beforeEach, expect, it, vi } from "vitest"

const directory = vi.hoisted(() => vi.fn())
vi.mock("@/idp", () => ({ idp: { directory } }))
vi.mock("@/db", () => ({ DB: {} }))
vi.mock("@/emails/mailer", () => ({ sendAssociationEmail: vi.fn() }))
vi.mock("@/env", () => ({
  env: { ESIGN_DASHBOARD_URL: "https://admin.example.org", ENCRYPTION_KEY: "00".repeat(32) },
}))
vi.mock("@/groups/search", () => ({ searchGroups: vi.fn() }))
vi.mock("@/logger", () => ({ logger: { warn: vi.fn() } }))

// Each test starts with the identities cache empty, as after a restart.
beforeEach(() => {
  vi.resetModules()
  directory.mockReset()
})

it("waits before retrying the directory after a failed lookup", async () => {
  const { associationIdentity } = await import("@/associations")
  const now = vi.spyOn(Date, "now").mockReturnValue(60_000)
  const account = { sub: "applicant", name: "Ada", email: "ada@example.org" }
  directory.mockRejectedValueOnce(new Error("Directory unavailable")).mockResolvedValue([account])

  try {
    expect(await associationIdentity(account.sub)).toEqual({ name: account.sub, email: undefined })
    now.mockReturnValue(69_999)
    expect(await associationIdentity(account.sub)).toEqual({ name: account.sub, email: undefined })
    expect(directory).toHaveBeenCalledTimes(1)

    now.mockReturnValue(70_000)
    expect(await associationIdentity(account.sub)).toEqual({ name: account.name, email: account.email })
    expect(directory).toHaveBeenCalledTimes(2)
  } finally {
    now.mockRestore()
  }
})

it("answers a list without waiting for Auth, even before the first directory read", async () => {
  const { associationIdentity } = await import("@/associations")
  const account = { sub: "responsible", name: "Ada", email: "ada@example.org" }
  const { promise, resolve } = Promise.withResolvers<(typeof account)[]>()
  directory.mockReturnValue(promise)
  // Cold cache: the bare subject at once, and the refresh starts in the background.
  expect(await associationIdentity(account.sub, { wait: false })).toEqual({ name: account.sub, email: undefined })
  expect(directory).toHaveBeenCalledTimes(1)
  resolve([account])
  // A caller that waits shares the same read.
  expect(await associationIdentity(account.sub)).toEqual({ name: account.name, email: account.email })
  expect(directory).toHaveBeenCalledTimes(1)
  // Warm cache, an account missing from it: the reread is not awaited either.
  directory.mockReturnValue(new Promise(() => {}))
  expect(await associationIdentity("newcomer", { wait: false })).toEqual({ name: "newcomer", email: undefined })
})

it("does not wait for Auth while it fails", async () => {
  const { associationIdentity } = await import("@/associations")
  directory.mockRejectedValue(new Error("Directory unavailable"))
  expect(await associationIdentity("responsible", { wait: false })).toEqual({ name: "responsible", email: undefined })
  expect(await associationIdentity("responsible")).toEqual({ name: "responsible", email: undefined })
})

it("never shows an account's address as its name, and reads the name's parts", async () => {
  const { associationIdentity } = await import("@/associations")
  directory.mockResolvedValue([
    { sub: "nameless", name: "", email: "nameless@example.org" },
    {
      sub: "verified",
      name: "Ada Lovelace",
      givenName: "Ada",
      familyName: "Lovelace",
      nameVerified: true,
      email: null,
    },
  ])
  expect(await associationIdentity("nameless")).toEqual({ name: "Account senza nome", email: "nameless@example.org" })
  expect(await associationIdentity("verified")).toEqual({
    name: "Ada Lovelace",
    email: undefined,
    identity: { givenName: "Ada", familyName: "Lovelace", nameVerified: true },
  })
})

it("reads an account's address fresh when asked, and falls back to the one last known", async () => {
  const { associationFreshAddress, associationIdentity } = await import("@/associations")
  const account = { sub: "owner", name: "Ada", email: "old@example.org" }
  directory.mockResolvedValueOnce([account]).mockResolvedValueOnce([{ ...account, email: "new@example.org" }])
  expect((await associationIdentity(account.sub)).email).toBe("old@example.org")
  expect(await associationFreshAddress(account.sub)).toBe("new@example.org")
  expect((await associationIdentity(account.sub)).email).toBe("new@example.org")
  directory.mockRejectedValue(new Error("Directory unavailable"))
  expect(await associationFreshAddress(account.sub)).toBe("new@example.org")
  expect(await associationFreshAddress("unknown")).toBeUndefined()
})

it("does not take a read already under way for a fresh one", async () => {
  const { associationFreshAddress, associationIdentity } = await import("@/associations")
  const account = { sub: "owner", name: "Ada", email: "old@example.org" }
  const { promise, resolve } = Promise.withResolvers<(typeof account)[]>()
  directory.mockReturnValueOnce(promise).mockResolvedValueOnce([{ ...account, email: "new@example.org" }])
  void associationIdentity(account.sub, { wait: false })
  const fresh = associationFreshAddress(account.sub)
  resolve([account])
  expect(await fresh).toBe("new@example.org")
})
