import { expect, it, vi } from "vitest"

const logged = vi.hoisted(() => vi.fn())
vi.mock("@/logger", () => ({ logger: { error: logged } }))

it("logs a logo it cannot check or delete, and never fails the saved change", async () => {
  const { logoDiscarder } = await import("@/projects/logos")
  let failing = true
  const rows = async () => {
    if (failing) throw new Error("connection lost")
    return []
  }
  const db = { select: () => ({ from: () => ({ where: () => ({ limit: rows }) }) }) } as never
  const remove = vi.fn(async (_: string) => {})
  const discard = logoDiscarder(db, () => true, remove)
  await expect(discard(["https://logos.example.org/a.png"])).resolves.toBeUndefined()
  expect(remove).not.toHaveBeenCalled()
  failing = false
  remove.mockRejectedValueOnce(new Error("storage down"))
  await expect(discard(["https://logos.example.org/a.png", "https://logos.example.org/b.png"])).resolves.toBeUndefined()
  expect(remove).toHaveBeenCalledTimes(2)
  expect(logged).toHaveBeenCalledTimes(2)
})
