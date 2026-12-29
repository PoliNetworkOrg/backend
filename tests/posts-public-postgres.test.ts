import { expect, it } from "vitest"
import { runBun } from "./fixtures/run-bun"

it.skipIf(!process.env.SEED_TEST_DB_PORT)(
  "shows the website the published posts, and drafts only through their links, in real PostgreSQL",
  async () => {
    const stdout = await runBun(["--no-env-file", "tests/posts-public-postgres.fixture.ts"], {
      env: { PATH: process.env.PATH, SEED_TEST_DB_PORT: process.env.SEED_TEST_DB_PORT },
      timeout: 60_000,
    })
    const result = JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}")
    expect(result.checked).toHaveLength(9)
  },
  65_000
)
