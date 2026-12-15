import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { expect, it } from "vitest"

it.skipIf(!process.env.SEED_TEST_DB_PORT)(
  "reads People's role revision and the outbox's due work outside the register's lock",
  async () => {
    const { stdout } = await promisify(execFile)("bun", ["tests/people-due-work-postgres.fixture.ts"], {
      env: process.env,
      timeout: 60000,
    })
    const result = JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}")
    expect(result.checked).toHaveLength(4)
  },
  65000
)
