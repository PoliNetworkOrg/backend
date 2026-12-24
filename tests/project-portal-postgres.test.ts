import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { it } from "vitest"

const run = promisify(execFile)

it.skipIf(!process.env.SEED_TEST_DB_PORT)(
  "takes a claim through its full cycle, keeps owners within the limit and closes requests with their project",
  async () => {
    // Named here, so the database goes even when the child is killed on timeout before its own cleanup runs.
    const database = `project_portal_test_${process.pid}_${Date.now()}`
    const env = { PATH: process.env.PATH, SEED_TEST_DB_PORT: process.env.SEED_TEST_DB_PORT }
    try {
      await run("bun", ["--no-env-file", "tests/fixtures/project-portal-postgres.ts"], {
        env: { ...env, PROJECT_PORTAL_TEST_DB: database },
        timeout: 60000,
      })
    } finally {
      const drop = `
        const admin = new Bun.SQL({ hostname: "127.0.0.1", port: Number(process.env.SEED_TEST_DB_PORT),
          username: "seed_test", password: "seed_test", database: "postgres" })
        await admin.unsafe("DROP DATABASE IF EXISTS ${database} WITH (FORCE)")
        await admin.close()`
      await run("bun", ["--no-env-file", "-e", drop], { env, timeout: 15000 })
    }
  },
  80000
)
