import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { expect, it } from "vitest"

it.skipIf(!process.env.SEED_TEST_DB_PORT)(
  "recommends groups by course, next to a group and by clicks, and searches exam names, in real PostgreSQL",
  async () => {
    const { stdout, stderr } = await promisify(execFile)(
      "bun",
      ["--no-env-file", "tests/group-recommendations-postgres.fixture.ts"],
      {
        env: { PATH: process.env.PATH, SEED_TEST_DB_PORT: process.env.SEED_TEST_DB_PORT },
        timeout: 60000,
        maxBuffer: 16 * 1024 * 1024,
      }
    )
    const lines = stdout.trim().split("\n")
    const result = JSON.parse(lines.at(-1) ?? "{}")
    expect(result.checked).toHaveLength(17)
    // The fixture logs at the lowest level: neither the course asked for, nor a group found, nor
    // what a failed statement says is ever there.
    const logged = [...lines.slice(0, -1), stderr].join("\n")
    expect(logged).toContain("recommend.forContext")
    expect(logged).not.toMatch(/ingegneria-informatica|secret-campus|params: 530|Analisi|calculus/i)
  },
  65000
)
