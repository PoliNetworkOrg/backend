import { afterEach, describe, expect, it, vi } from "vitest"

const BASE_ENV = {
  NODE_ENV: "test",
  DB_HOST: "localhost",
  DB_PORT: "5432",
  DB_USER: "postgres",
  DB_PASS: "postgres",
  DB_NAME: "polinetwork_backend_test",
}

async function importEnvWithKey(key: string) {
  vi.resetModules()
  for (const [name, value] of Object.entries(BASE_ENV)) {
    vi.stubEnv(name, value)
  }
  vi.stubEnv("ENCRYPTION_KEY", key)
  return import("@/env")
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.resetModules()
})

describe("ENCRYPTION_KEY", () => {
  it("accepts an even-length hex key", async () => {
    const key = "ab".repeat(32)
    const { env } = await importEnvWithKey(key)

    expect(key).toHaveLength(64)
    expect(env.ENCRYPTION_KEY).toBe(key)
  })

  it("rejects an odd-length hex key", async () => {
    const key = `${"ab".repeat(32)}c`

    await expect(importEnvWithKey(key)).rejects.toThrow()
  })
})
