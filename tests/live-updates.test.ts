import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"

const run = promisify(execFile)

function checkedIn(stdout: string) {
  const line = stdout
    .trim()
    .split("\n")
    .findLast((candidate) => candidate.startsWith('{"checked"'))
  return JSON.parse(line ?? "{}").checked
}

describe("live updates", () => {
  it("runs tests/live-updates.fixture.ts with Bun", async () => {
    const { stdout } = await run("bun", ["tests/live-updates.fixture.ts"], { env: process.env, timeout: 60_000 })
    expect(checkedIn(stdout)).toHaveLength(8)
  }, 65_000)

  it.skipIf(!process.env.SEED_TEST_DB_PORT)(
    "announces what the bot, the website and the dashboard write, in real PostgreSQL",
    async () => {
      const { stdout } = await run("bun", ["--no-env-file", "tests/live-updates-postgres.fixture.ts"], {
        env: { PATH: process.env.PATH, SEED_TEST_DB_PORT: process.env.SEED_TEST_DB_PORT },
        timeout: 60_000,
      })
      expect(checkedIn(stdout)).toHaveLength(7)
    },
    65_000
  )
})
