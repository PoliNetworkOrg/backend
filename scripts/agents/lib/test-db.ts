import { spawn, spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"

/**
 * A disposable PostgreSQL 18 container for the database suites: its own name and label, a free port on 127.0.0.1,
 * removed when the command ends however it ends. It only ever removes the container it created.
 */
export const IMAGE = "postgres:18-alpine"
export const LABEL = "org.polinetwork.agent-kit"
/** The Compose stack's dependency ports: never a test target. */
export const SHARED_PORTS = new Set([55433, 56379, 5432])

export type Flavor = "seed" | "freshman"
export const FLAVORS: Record<Flavor, { user: string; database: string; variable: string; minPort: number }> = {
  seed: { user: "seed_test", database: "seed_review_test", variable: "SEED_TEST_DB_PORT", minPort: 1024 },
  freshman: { user: "freshman_test", database: "postgres", variable: "FRESHMAN_TEST_DB_PORT", minPort: 10_000 },
}

export type Docker = (args: readonly string[]) => { code: number; stdout: string; stderr: string }

export const docker: Docker = (args) => {
  const result = spawnSync("docker", args, { encoding: "utf8" })
  if (result.error) return { code: 127, stdout: "", stderr: result.error.message }
  return { code: result.status ?? 1, stdout: result.stdout.trim(), stderr: result.stderr.trim() }
}

/**
 * Refuses targets that are not this machine's own disposable database: a remote Docker daemon, a non-loopback host,
 * the Compose ports, or a port below the flavor's floor.
 */
export function refuseTarget(target: {
  dockerHost?: string
  host?: string
  port?: number
  flavor: Flavor
}): string | null {
  const { dockerHost, host, port, flavor } = target
  if (
    dockerHost &&
    !/^(?:unix:\/\/|npipe:\/\/)/.test(dockerHost) &&
    !/^tcp:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(dockerHost)
  )
    return `DOCKER_HOST=${dockerHost} is not this machine: the database would not be local`
  if (host && !["127.0.0.1", "localhost", "::1"].includes(host))
    return `host ${host} is not loopback: refusing a remote database`
  if (port !== undefined) {
    if (SHARED_PORTS.has(port)) return `port ${port} belongs to the shared Compose stack or a default install`
    if (port < FLAVORS[flavor].minPort)
      return `port ${port} is below ${FLAVORS[flavor].minPort}, required for ${flavor}`
  }
  return null
}

export type Database = { id: string; name: string; port: number; flavor: Flavor; variable: string }

/** Starts the container and waits until PostgreSQL accepts connections. Removes it again if it never gets ready. */
export async function startDatabase(
  flavor: Flavor,
  options: {
    docker?: Docker
    owner?: string
    /** A fixed container name, for machines whose rules name each agent's container. */
    name?: string
    sleep?: (ms: number) => Promise<void>
    readyTimeoutMs?: number
  } = {}
): Promise<Database> {
  const run = options.docker ?? docker
  const sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)))
  const { user, database, variable, minPort } = FLAVORS[flavor]
  for (let attempt = 0; attempt < 5; attempt++) {
    const name = options.name ?? `pn-agent-${flavor}-${randomBytes(4).toString("hex")}`
    const started = run([
      "run",
      "--rm",
      "-d",
      "--name",
      name,
      "--label",
      `${LABEL}=${options.owner ?? process.pid}`,
      "-p",
      "127.0.0.1::5432",
      "-e",
      `POSTGRES_USER=${user}`,
      "-e",
      `POSTGRES_PASSWORD=${user}`,
      "-e",
      `POSTGRES_DB=${database}`,
      IMAGE,
    ])
    if (started.code !== 0) throw new Error(`docker run failed: ${started.stderr || started.stdout}`)
    const id = started.stdout.split("\n").at(-1) as string
    const port = Number(run(["port", id, "5432/tcp"]).stdout.split("\n")[0]?.split(":").at(-1))
    const refused = Number.isInteger(port) ? refuseTarget({ port, flavor }) : "no port published"
    if (refused) {
      run(["rm", "-f", id])
      // An ephemeral port below the floor: try another.
      if (Number.isInteger(port) && port < minPort) continue
      throw new Error(refused)
    }
    const deadline = Date.now() + (options.readyTimeoutMs ?? 60_000)
    while (Date.now() < deadline) {
      if (run(["exec", id, "pg_isready", "-h", "127.0.0.1", "-U", user, "-d", database]).code === 0)
        return { id, name, port, flavor, variable }
      await sleep(500)
    }
    run(["rm", "-f", id])
    throw new Error(`${name} did not become ready`)
  }
  throw new Error(`no free port of at least ${minPort} after 5 attempts`)
}

/** Removes the container only if it carries the kit's label: never someone else's. */
export function removeDatabase(db: Pick<Database, "id">, run: Docker = docker): boolean {
  const label = run(["inspect", "--format", `{{ index .Config.Labels "${LABEL}" }}`, db.id])
  if (label.code !== 0 || !label.stdout) return false
  return run(["rm", "-f", db.id]).code === 0
}

/** Runs a command with the database's port variable set, and stops it on abort. Resolves to its exit code. */
export function runWith(command: readonly string[], db: Database, signal?: AbortSignal): Promise<number> {
  return new Promise((resolve) => {
    const [bin, ...args] = command as [string, ...string[]]
    const child = spawn(bin, args, {
      stdio: "inherit",
      detached: true,
      env: { ...process.env, [db.variable]: String(db.port) },
    })
    const stop = () => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGTERM")
      } catch {}
    }
    signal?.addEventListener("abort", stop, { once: true })
    child.on("error", () => resolve(127))
    child.on("close", (code, killed) => {
      signal?.removeEventListener("abort", stop)
      resolve(signal?.aborted ? 130 : (code ?? (killed ? 130 : 1)))
    })
  })
}

/**
 * Starts a database, runs `command` against it, and removes the container afterwards: after success, failure, a
 * thrown error or an interruption.
 */
export async function withDatabase(
  flavor: Flavor,
  command: readonly string[],
  options: {
    docker?: Docker
    signal?: AbortSignal
    run?: (command: readonly string[], db: Database, signal?: AbortSignal) => Promise<number>
    log?: (text: string) => void
    name?: string
  } = {}
): Promise<number> {
  const log = options.log ?? ((text: string) => process.stderr.write(`${text}\n`))
  const db = await startDatabase(flavor, { docker: options.docker, name: options.name })
  log(`agent:test-db: ${db.name} ready on 127.0.0.1:${db.port} (${db.variable})`)
  try {
    // Interrupted while the container was starting: clean up without running anything.
    if (options.signal?.aborted) return 130
    return await (options.run ?? runWith)(command, db, options.signal)
  } finally {
    const removed = removeDatabase(db, options.docker)
    log(
      removed
        ? `agent:test-db: removed ${db.name}`
        : `agent:test-db: could not remove ${db.name}; run docker rm -f ${db.id}`
    )
  }
}
