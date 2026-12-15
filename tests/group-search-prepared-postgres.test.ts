import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { expect, it } from "vitest"

it.skipIf(!process.env.SEED_TEST_DB_PORT)(
  "prepares group search text: invalidation triggers, the snapshot-bound refresh and parity with the live derivation",
  async () => {
    const { stdout } = await promisify(execFile)(
      "bun",
      ["--no-env-file", "tests/group-search-prepared-postgres.fixture.ts"],
      { env: { PATH: process.env.PATH, SEED_TEST_DB_PORT: process.env.SEED_TEST_DB_PORT }, timeout: 90000 }
    )
    expect(JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}").checked).toHaveLength(9)
  },
  95000
)
