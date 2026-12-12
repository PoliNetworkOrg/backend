import { expect, it, vi } from "vitest"

const directory = vi.hoisted(() => vi.fn())
vi.mock("@/idp", () => ({ idp: { directory } }))
vi.mock("@/db", () => ({ DB: {} }))
vi.mock("@/emails/mailer", () => ({ sendAssociationEmail: vi.fn() }))
vi.mock("@/env", () => ({
  env: { ESIGN_DASHBOARD_URL: "https://admin.example.org", ENCRYPTION_KEY: "00".repeat(32) },
}))
vi.mock("@/logger", () => ({ logger: { warn: vi.fn() } }))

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
