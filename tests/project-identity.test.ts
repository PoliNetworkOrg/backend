import { beforeEach, expect, it, vi } from "vitest"

const directory = vi.hoisted(() => vi.fn())
const aliases = vi.hoisted(() => vi.fn())
const service = vi.hoisted(() => vi.fn())
vi.mock("@/idp", () => ({ idp: { directory } }))
vi.mock("@/groups/search", () => ({ searchGroups: vi.fn() }))
vi.mock("@/db", () => ({
  DB: { select: () => ({ from: aliases }) },
  SCHEMA: { COMMON: { mergedSubjects: {} } },
}))
vi.mock("@/emails/mailer", () => ({ sendAssociationEmail: vi.fn(), sendProjectEmail: vi.fn() }))
vi.mock("@/env", () => ({
  env: { ESIGN_DASHBOARD_URL: "https://admin.example.org", ENCRYPTION_KEY: "00".repeat(32) },
}))
vi.mock("@/azure/blob", () => ({ deleteBlob: vi.fn(), uploadBlob: vi.fn() }))
vi.mock("@/logger", () => ({ logger: { warn: vi.fn() } }))
vi.mock("@/projects/service", () => ({
  createProjectPortalService: service,
  fail: (reason: string) => {
    throw new Error(reason)
  },
}))
vi.mock("@/projects/router", () => ({ createProjectPortalRouter: vi.fn() }))

beforeEach(() => {
  vi.resetModules()
  service.mockReset()
  directory.mockReset()
  aliases.mockReset().mockResolvedValue([])
})
async function deps() {
  await import("@/projects")
  return service.mock.calls[0][0] as Pick<
    Parameters<typeof import("@/projects/service").createProjectPortalService>[0],
    "identity" | "address" | "findAccount"
  >
}

it("names an account merged into another as the one it is now, reading the merges once", async () => {
  directory.mockResolvedValue([{ sub: "ada-aps", name: "Ada", email: "ada@example.org" }])
  aliases.mockResolvedValue([{ sub: "ada-google", intoSub: "ada-aps" }])
  const { identity } = await deps()
  // What a decision made before the merge still says (`decidedBy`), and a list with it many times.
  expect(await identity("ada-google")).toEqual({ name: "Ada", email: "ada@example.org" })
  await Promise.all(["ada-google", "ada-aps", "ada-google"].map(identity))
  expect(aliases).toHaveBeenCalledTimes(1)
})

it("waits for the directory only until its first answer, and never shows a subject", async () => {
  const ada = { sub: "ada", name: "Ada", email: "ada@example.org" }
  const first = Promise.withResolvers<unknown[]>()
  directory.mockReturnValueOnce(first.promise).mockReturnValue(new Promise(() => {}))
  const { identity } = await deps()
  const now = vi.spyOn(Date, "now").mockReturnValue(100_000)
  try {
    // Nothing known yet: the first call waits.
    const cold = identity("ada")
    first.resolve([ada, { sub: "nameless", email: "nameless@example.org" }])
    expect(await cold).toEqual({ name: "Ada", email: "ada@example.org" })
    expect((await identity("nameless")).name).toBe("Account senza nome")
    // Later an unknown account starts a refresh that never ends, and nobody waits for it.
    now.mockReturnValue(200_000)
    expect(await identity("newcomer")).toEqual({ name: "Account senza nome", email: undefined })
    expect(directory).toHaveBeenCalledTimes(2)
    expect((await identity("ada")).name).toBe("Ada")
  } finally {
    now.mockRestore()
  }
})

it("waits for the address of an account it doesn't know yet, and keeps the last known one without a directory", async () => {
  directory.mockResolvedValueOnce([{ sub: "ada", name: "Ada", email: "ada@example.org" }])
  const { identity, address } = await deps()
  const now = vi.spyOn(Date, "now").mockReturnValue(100_000)
  try {
    await identity("ada")
    now.mockReturnValue(110_000)
    directory.mockResolvedValueOnce([
      { sub: "ada", name: "Ada", email: "ada@example.org" },
      { sub: "newcomer", name: "Nuova", email: "nuova@example.org" },
    ])
    expect(await address?.("newcomer")).toBe("nuova@example.org")
    now.mockReturnValue(200_000)
    directory.mockRejectedValue(new Error("down"))
    expect(await address?.("newcomer")).toBe("nuova@example.org")
    expect(await address?.("unknown")).toBeUndefined()
  } finally {
    now.mockRestore()
  }
})

it("shows no subject while the directory cannot be read", async () => {
  directory.mockRejectedValue(new Error("down"))
  const { identity } = await deps()
  expect((await identity("ada")).name).toBe("Account senza nome")
})

it("gives an address several accounts use, and an unreadable directory, their own reasons", async () => {
  const { findAccount } = await deps()
  directory.mockResolvedValue([
    { sub: "ada-1", name: "Ada", email: "ada@example.org" },
    { sub: "ada-2", name: "Ada", email: "Ada@example.org" },
  ])
  await expect(findAccount("ada@example.org")).rejects.toThrow("ACCOUNT_AMBIGUOUS")
  expect(await findAccount("eva@example.org")).toBeNull()
  directory.mockRejectedValue(new Error("down"))
  await expect(findAccount("ada@example.org")).rejects.toThrow("DIRECTORY_UNAVAILABLE")
})
