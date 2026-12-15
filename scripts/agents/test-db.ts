import { parseArgs } from "./lib/cli"
import { type Flavor, refuseTarget, startDatabase, withDatabase } from "./lib/test-db"

/**
 * `bun run agent:test-db`: a disposable local PostgreSQL for the database suites.
 *
 *   bun run agent:test-db -- tests/people-postgres.test.ts   run these suites against a fresh database, then remove it
 *   bun run agent:test-db -- --run bun run check:changed     run any command with SEED_TEST_DB_PORT set
 *   bun run agent:test-db -- --print-env                     start one, print its export line and cleanup command
 *   --freshman                                               the Freshman suite's database (FRESHMAN_TEST_DB_PORT)
 *   --name <name>                                            a fixed container name instead of a random one
 */
const USAGE = `usage: bun run agent:test-db -- [--freshman] [--name <name>] (<test files...> | --run <command...> | --print-env)`

export async function main(argv: readonly string[], signal?: AbortSignal): Promise<number> {
  const runAt = argv.indexOf("--run")
  const own = runAt >= 0 ? argv.slice(0, runAt) : argv
  const command = runAt >= 0 ? argv.slice(runAt + 1) : []
  let parsed: ReturnType<typeof parseArgs>
  try {
    parsed = parseArgs(own, { booleans: ["freshman", "print-env", "help"], values: ["name"] })
  } catch (error) {
    process.stderr.write(`agent:test-db: ${(error as Error).message}\n${USAGE}\n`)
    return 2
  }
  if (parsed.flags.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  const flavor: Flavor = parsed.flags.freshman ? "freshman" : "seed"
  const name = typeof parsed.flags.name === "string" ? parsed.flags.name : undefined
  const refused = refuseTarget({ dockerHost: process.env.DOCKER_HOST, flavor })
  if (refused) {
    process.stderr.write(`agent:test-db: refused: ${refused}\n`)
    return 2
  }
  if (parsed.flags["print-env"]) {
    const db = await startDatabase(flavor, { name })
    process.stdout.write(`export ${db.variable}=${db.port}\n# remove it with: docker rm -f ${db.name}\n`)
    return 0
  }
  const tests = parsed.positionals
  const toRun = command.length
    ? command
    : tests.length
      ? ["node_modules/.bin/vitest", "run", "--maxWorkers=2", ...tests]
      : null
  if (!toRun) {
    process.stderr.write(`${USAGE}\n`)
    return 2
  }
  return withDatabase(flavor, toRun, { signal, name })
}

if (import.meta.main) {
  const controller = new AbortController()
  process.once("SIGINT", () => controller.abort())
  process.once("SIGTERM", () => controller.abort())
  process.exitCode = await main(process.argv.slice(2), controller.signal)
}
