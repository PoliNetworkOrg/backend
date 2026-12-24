import { expect, it } from "vitest"
import { runBun } from "./fixtures/run-bun"

it.skipIf(!process.env.SEED_TEST_DB_PORT)(
  "lists People's courses with one query, outside the register's lock, as the register's read did",
  async () => {
    const stdout = await runBun(["tests/people-courses-postgres.fixture.ts"], { env: process.env, timeout: 60000 })
    const result = JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}")
    expect(result.checked).toHaveLength(6)
  },
  65000
)
