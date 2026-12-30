import { beforeEach, expect, it, vi } from "vitest"
import type { PostsDependencies } from "@/posts/service"

const directory = vi.hoisted(() => vi.fn())
const idp = vi.hoisted(() => ({ current: null as { directory: unknown } | null }))
const service = vi.hoisted(() => vi.fn())
vi.mock("@/idp", () => ({
  get idp() {
    return idp.current
  },
}))
vi.mock("@/idp/merged-subjects", () => ({
  resolveSubject: async (sub: string) => (sub === "ada-google" ? "ada" : sub),
  formerSubjects: async () => [],
}))
vi.mock("@/db", () => ({ DB: {} }))
vi.mock("@/env", () => ({ env: { WEBSITE_URL: "https://polinetwork.org" } }))
vi.mock("@/polinetcc", () => ({ blogPolinetcc: null }))
vi.mock("@/logger", () => ({ logger: { warn: vi.fn() } }))
vi.mock("@/posts/image-files", () => ({ storeImageFile: vi.fn(), removeImageFiles: vi.fn() }))
vi.mock("@/associations", () => ({
  reserveImageUpload: vi.fn(),
  associationContact: async (sub: string) => ({ name: sub === "ada" ? "Ada" : undefined }),
}))
vi.mock("@/posts/router", () => ({ createPostsRouter: vi.fn() }))
vi.mock("@/posts/service", () => ({
  createPostsService: service,
  fail: (reason: string) => {
    throw new Error(reason)
  },
}))

let accounts: PostsDependencies["accounts"]
beforeEach(async () => {
  vi.resetModules()
  directory.mockReset()
  service.mockReset()
  idp.current = { directory }
  await import("@/posts")
  accounts = service.mock.calls[0][0].accounts
})

it("publishes under the name the author's account has now, also after a merge", async () => {
  directory.mockResolvedValueOnce([{ sub: "ada", name: "Ada" }])
  expect(await accounts.currentName("ada-google")).toBe("Ada")
  directory.mockResolvedValueOnce([{ sub: "ada", name: " Ada Lovelace " }])
  expect(await accounts.currentName("ada")).toBe("Ada Lovelace")
})

it("tells an account without a name from a directory that doesn't answer", async () => {
  directory.mockResolvedValue([{ sub: "blank", name: " " }])
  expect(await accounts.currentName("blank")).toBeNull()
  expect(await accounts.currentName("deleted")).toBeNull()
  expect([await accounts.name("ada"), await accounts.name("blank")]).toEqual(["Ada", null])
  directory.mockRejectedValue(new Error("down"))
  await expect(accounts.currentName("ada")).rejects.toThrow("DIRECTORY_UNAVAILABLE")
  idp.current = null
  await expect(accounts.currentName("ada")).rejects.toThrow("DIRECTORY_UNAVAILABLE")
})
