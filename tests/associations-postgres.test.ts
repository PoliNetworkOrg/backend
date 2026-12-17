import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { expect, it } from "vitest"

it.skipIf(!process.env.SEED_TEST_DB_PORT).each(["legacy", "effect"])(
  "persists publication and serializes concurrent association approvals in PostgreSQL, with the %s outbox",
  async (outbox) => {
    const { stdout } = await promisify(execFile)("bun", ["tests/associations-postgres.fixture.ts"], {
      env: {
        ...process.env,
        DB_HOST: "127.0.0.1",
        DB_PORT: process.env.SEED_TEST_DB_PORT,
        DB_USER: "seed_test",
        DB_PASS: "seed_test",
        ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        LOG_LEVEL: "silent",
        ASSOCIATION_OUTBOX: outbox,
      },
      timeout: 60000,
    })
    expect(JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}").checked).toHaveLength(12)
  },
  65000
)
