import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { expect, it } from "vitest"

it.skipIf(!process.env.SEED_TEST_DB_PORT)(
  "lists People's courses with one query, outside the register's lock, as the register's read did",
  async () => {
    const { stdout } = await promisify(execFile)("bun", ["tests/people-courses-postgres.fixture.ts"], {
      env: process.env,
      timeout: 60000,
    })
    const result = JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}")
    expect(result.checked).toHaveLength(6)
  },
  65000
)
