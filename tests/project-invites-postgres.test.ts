import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { it } from "vitest"

it.skipIf(!process.env.SEED_TEST_DB_PORT)(
  "invites owners: accepted by the invited address or as a claim, expired, revoked, reused, limited, never logged",
  async () => {
    await promisify(execFile)("bun", ["--no-env-file", "tests/fixtures/project-invites-postgres.ts"], {
      env: { PATH: process.env.PATH, SEED_TEST_DB_PORT: process.env.SEED_TEST_DB_PORT },
      timeout: 60000,
    })
  },
  65000
)
