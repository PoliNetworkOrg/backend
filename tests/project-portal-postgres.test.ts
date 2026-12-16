import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { it } from "vitest"

it.skipIf(!process.env.SEED_TEST_DB_PORT)(
  "takes a claim through its full cycle, keeps owners within the limit and closes requests with their project",
  async () => {
    await promisify(execFile)("bun", ["--no-env-file", "tests/fixtures/project-portal-postgres.ts"], {
      env: { PATH: process.env.PATH, SEED_TEST_DB_PORT: process.env.SEED_TEST_DB_PORT },
      timeout: 60000,
    })
  },
  65000
)
