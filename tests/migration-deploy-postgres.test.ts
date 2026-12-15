import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { expect, it } from "vitest"

it.skipIf(!process.env.SEED_TEST_DB_PORT)(
  "runs the pre-deploy migration: lock, session timeouts, batch retries and the online index pre-step",
  async () => {
    const { stdout } = await promisify(execFile)(
      "bun",
      ["--no-env-file", "tests/migration-deploy-postgres.fixture.ts"],
      {
        env: { PATH: process.env.PATH, SEED_TEST_DB_PORT: process.env.SEED_TEST_DB_PORT },
        timeout: 240000,
      }
    )
    expect(JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}").checked).toHaveLength(11)
  },
  245000
)
