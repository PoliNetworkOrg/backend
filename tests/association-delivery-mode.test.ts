import { describe, expect, it, vi } from "vitest"
import { associationDeliveryModeEnv } from "@/associations/delivery/mode"

const parse = (value: unknown) => associationDeliveryModeEnv.safeParse(value)

describe("ASSOCIATION_DELIVERY_MODE", () => {
  it("defaults to the legacy outbox when unset or blank", () => {
    expect(parse(undefined)).toMatchObject({ success: true, data: "legacy" })
    expect(parse("  ")).toMatchObject({ success: true, data: "legacy" })
  })

  it("accepts the three modes, ignoring case and spaces", () => {
    expect(parse("legacy")).toMatchObject({ success: true, data: "legacy" })
    expect(parse(" Paused ")).toMatchObject({ success: true, data: "paused" })
    expect(parse("EFFECT")).toMatchObject({ success: true, data: "effect" })
  })

  it("refuses any other value, so that a typo never starts a second sender", () => {
    expect(parse("efect").success).toBe(false)
    expect(parse("both").success).toBe(false)
  })

  it("fails the environment's validation, and with it the startup, on a value that is not a mode", async () => {
    const valid = {
      NODE_ENV: "test",
      LOG_LEVEL: "silent",
      ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      DB_HOST: "localhost",
      DB_USER: "postgres",
      DB_PASS: "postgres",
      DB_NAME: "test",
    }
    const saved = { ...process.env }
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      Object.assign(process.env, valid, { ASSOCIATION_DELIVERY_MODE: " Effect " })
      vi.resetModules()
      expect((await import("@/env")).env.ASSOCIATION_DELIVERY_MODE).toBe("effect")

      process.env.ASSOCIATION_DELIVERY_MODE = "efect"
      vi.resetModules()
      await expect(import("@/env")).rejects.toThrow(/Invalid environment variables/)
    } finally {
      process.env = saved
      error.mockRestore()
      vi.resetModules()
    }
  })
})
