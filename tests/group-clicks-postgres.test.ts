import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { expect, it } from "vitest"

it.skipIf(!process.env.SEED_TEST_DB_PORT)(
  "reads the daily clicks of the groups' links and ranks with them, in real PostgreSQL",
  async () => {
    const { stdout } = await promisify(execFile)("bun", ["--no-env-file", "tests/group-clicks-postgres.fixture.ts"], {
      env: { PATH: process.env.PATH, SEED_TEST_DB_PORT: process.env.SEED_TEST_DB_PORT },
      timeout: 60000,
    })
    const result = JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}")
    expect(result.checked).toHaveLength(6)
  },
  65000
)
