import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { it } from "vitest"

it.skipIf(!process.env.SEED_TEST_DB_PORT)(
  "lists each account's own Home items and projects, and the waiting counters only for the IT Lead",
  async () => {
    await promisify(execFile)("bun", ["--no-env-file", "tests/fixtures/project-home-postgres.ts"], {
      env: { PATH: process.env.PATH, SEED_TEST_DB_PORT: process.env.SEED_TEST_DB_PORT },
      timeout: 60000,
    })
  },
  65000
)
