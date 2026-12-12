import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { expect, it } from "vitest"

it.skipIf(!process.env.SEED_TEST_DB_PORT)(
  "re-encrypts legacy Telegram rows in the v2 format in real PostgreSQL, one database per scenario",
  async () => {
    const { stdout } = await promisify(execFile)("bun", ["--no-env-file", "tests/tg-reencrypt-postgres.fixture.ts"], {
      env: { PATH: process.env.PATH, SEED_TEST_DB_PORT: process.env.SEED_TEST_DB_PORT },
      timeout: 120000,
    })
    const result = JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}")
    expect(result.checked).toHaveLength(12)
  },
  125000
)
