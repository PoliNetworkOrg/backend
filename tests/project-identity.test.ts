import { beforeEach, expect, it, vi } from "vitest"

const directory = vi.hoisted(() => vi.fn())
const aliases = vi.hoisted(() => vi.fn())
const service = vi.hoisted(() => vi.fn())
vi.mock("@/idp", () => ({ idp: { directory } }))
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
vi.mock("@/projects/service", () => ({ createProjectPortalService: service }))
vi.mock("@/projects/router", () => ({ createProjectPortalRouter: vi.fn() }))

beforeEach(() => {
  vi.resetModules()
  service.mockReset()
})

it("names an account merged into another as the one it is now, reading the merges once", async () => {
  directory.mockResolvedValue([{ sub: "ada-aps", name: "Ada", email: "ada@example.org" }])
  aliases.mockResolvedValue([{ sub: "ada-google", intoSub: "ada-aps" }])
  await import("@/projects")
  const { identity } = service.mock.calls[0][0] as { identity: import("@/projects/service").Identity }
  // What a decision made before the merge still says (`decidedBy`), and a list with it many times.
  expect(await identity("ada-google")).toEqual({ name: "Ada", email: "ada@example.org" })
  await Promise.all(["ada-google", "ada-aps", "ada-google"].map(identity))
  expect(aliases).toHaveBeenCalledTimes(1)
})
