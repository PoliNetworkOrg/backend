import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { expect, it } from "vitest"

// The golden queries hold without click signals and with them: clicks never outweigh the words, the cohort or a context.
it.skipIf(!process.env.SEED_TEST_DB_PORT).each(["off", "on"])(
  "ranks group searches on real PostgreSQL, click signals %s: the golden queries, matching, context and both procedures' shapes",
  async (signals) => {
    const { stdout } = await promisify(execFile)("bun", ["--no-env-file", "tests/groups-search-postgres.fixture.ts"], {
      env: { PATH: process.env.PATH, SEED_TEST_DB_PORT: process.env.SEED_TEST_DB_PORT, SIGNALS: signals },
      timeout: 60000,
    })
    const result = JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}")
    expect(result.checked).toHaveLength(10)
  },
  65000
)
