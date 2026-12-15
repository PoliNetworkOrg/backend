import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { expect, it } from "vitest"

it.skipIf(!process.env.SEED_TEST_DB_PORT)(
  "serves group searches from the prepared text: parity with the live search, readiness per group, hidden groups, races with writers and the refresh, limits, mismatches",
  async () => {
    const { stdout } = await promisify(execFile)(
      "bun",
      ["--no-env-file", "tests/group-search-serving-postgres.fixture.ts"],
      { env: { PATH: process.env.PATH, SEED_TEST_DB_PORT: process.env.SEED_TEST_DB_PORT }, timeout: 120000 }
    )
    expect(JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}").checked).toHaveLength(14)
  },
  125000
)
