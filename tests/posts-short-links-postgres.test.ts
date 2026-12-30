import { expect, it } from "vitest"
import { runBun } from "./fixtures/run-bun"

it.skipIf(!process.env.SEED_TEST_DB_PORT)(
  "keeps the posts' short links in step with their addresses, in real PostgreSQL",
  async () => {
    const stdout = await runBun(["--no-env-file", "tests/posts-short-links-postgres.fixture.ts"], {
      env: { PATH: process.env.PATH, SEED_TEST_DB_PORT: process.env.SEED_TEST_DB_PORT },
      timeout: 60_000,
    })
    const result = JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}")
    expect(result.checked).toHaveLength(12)
  },
  65_000
)
