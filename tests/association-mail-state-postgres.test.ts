import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { expect, it } from "vitest"

it.skipIf(!process.env.SEED_TEST_DB_PORT)(
  "adds association mail delivery states: backfill, the current outbox on the new columns, fences and constraints",
  async () => {
    const { stdout } = await promisify(execFile)(
      "bun",
      ["--no-env-file", "tests/association-mail-state-postgres.fixture.ts"],
      { env: { PATH: process.env.PATH, SEED_TEST_DB_PORT: process.env.SEED_TEST_DB_PORT }, timeout: 60000 }
    )
    expect(JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}").checked).toHaveLength(9)
  },
  65000
)
