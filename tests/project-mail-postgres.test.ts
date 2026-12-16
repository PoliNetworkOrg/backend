import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { it } from "vitest"

it.skipIf(!process.env.SEED_TEST_DB_PORT)(
  "queues the Progetti portal's emails with each decision, and sends, retries, cancels and forgets them",
  async () => {
    await promisify(execFile)("bun", ["--no-env-file", "tests/fixtures/project-mail-postgres.ts"], {
      env: { PATH: process.env.PATH, SEED_TEST_DB_PORT: process.env.SEED_TEST_DB_PORT },
      timeout: 60000,
    })
  },
  65000
)
