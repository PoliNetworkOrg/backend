import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { expect, it } from "vitest"

it.skipIf(!process.env.SEED_TEST_DB_PORT)(
  "moves a Telegram group's labels, exam links, suggestions, promotions and clicks when it migrates to a supergroup, in real PostgreSQL",
  async () => {
    const { stdout } = await promisify(execFile)("bun", ["--no-env-file", "tests/tg-groups-postgres.fixture.ts"], {
      env: { PATH: process.env.PATH, SEED_TEST_DB_PORT: process.env.SEED_TEST_DB_PORT },
      timeout: 60000,
    })
    const result = JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}")
    expect(result.checked).toHaveLength(11)
  },
  65000
)
