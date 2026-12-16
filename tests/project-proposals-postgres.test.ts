import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { it } from "vitest"

it.skipIf(!process.env.SEED_TEST_DB_PORT)(
  "takes new projects and change proposals through their cycle: drafts, logos, review, duplicates and direct edits",
  async () => {
    await promisify(execFile)("bun", ["--no-env-file", "tests/fixtures/project-proposals-postgres.ts"], {
      env: { PATH: process.env.PATH, SEED_TEST_DB_PORT: process.env.SEED_TEST_DB_PORT },
      timeout: 60000,
    })
  },
  65000
)
