import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { expect, it } from "vitest"

it.skipIf(!process.env.SEED_TEST_DB_PORT)(
  "has a fake bot post scheduled promotions once per group, whatever overlaps, in PostgreSQL",
  async () => {
    const { stdout } = await promisify(execFile)("bun", ["tests/associations-promotion-delivery-postgres.fixture.ts"], {
      env: {
        ...process.env,
        DB_HOST: "127.0.0.1",
        DB_PORT: process.env.SEED_TEST_DB_PORT,
        DB_USER: "seed_test",
        DB_PASS: "seed_test",
        ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        LOG_LEVEL: "silent",
      },
      timeout: 60000,
    })
    expect(JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}").checked).toHaveLength(11)
  },
  65000
)
