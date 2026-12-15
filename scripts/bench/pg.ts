import { SQL } from "bun"

/**
 * The benchmark's PostgreSQL: a disposable container with pg_stat_statements (to count each trial's statements), fixed
 * CPU and memory limits, an unprivileged app role, one template database per revision and data set, and a fresh copy
 * of the template for every trial. Never point it at a shared or remote server: it creates and drops databases.
 */
export type PgOptions = {
  /** Container name; an existing one is reused and left running. */
  name: string
  image: string
  cpus: string
  memory: string
}

export type Pg = {
  host: string
  port: number
  adminPassword: string
  appUser: string
  appPassword: string
  admin: SQL
  /** Image digest, server version, limits: for the record. */
  info: { image: string; digest: string | null; version: string; cpus: string; memory: string; container: string }
  close: () => Promise<void>
}

const APP_USER = "bench_app"

async function sh(args: string[], options: { allowFail?: boolean } = {}) {
  const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (code !== 0 && !options.allowFail)
    throw new Error(`${args.slice(0, 3).join(" ")} failed (${code}): ${stderr.trim()}`)
  return { stdout: stdout.trim(), stderr: stderr.trim(), code }
}

const randomHex = (bytes: number) => Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("hex")

export async function startPg(options: PgOptions): Promise<Pg> {
  const existing = await sh(["docker", "inspect", "--format", "{{.State.Running}}", options.name], { allowFail: true })
  const owned = existing.code !== 0
  let adminPassword: string
  if (owned) {
    adminPassword = randomHex(18)
    await sh([
      "docker",
      "run",
      "-d",
      "--rm",
      "--name",
      options.name,
      "-p",
      "127.0.0.1::5432",
      `--cpus=${options.cpus}`,
      `--memory=${options.memory}`,
      "-e",
      `POSTGRES_PASSWORD=${adminPassword}`,
      options.image,
      "-c",
      "shared_preload_libraries=pg_stat_statements",
      "-c",
      "pg_stat_statements.track=top",
      "-c",
      "max_connections=200",
    ])
  } else {
    // A reused container must have been started by this tool: the password is kept in its environment.
    const env = await sh(["docker", "inspect", "--format", "{{range .Config.Env}}{{println .}}{{end}}", options.name])
    const line = env.stdout.split("\n").find((l) => l.startsWith("POSTGRES_PASSWORD="))
    if (!line) throw new Error(`Container ${options.name} has no POSTGRES_PASSWORD`)
    adminPassword = line.slice("POSTGRES_PASSWORD=".length)
  }
  try {
    const port = Number(
      (await sh(["docker", "port", options.name, "5432/tcp"])).stdout.split("\n")[0]?.split(":").at(-1)
    )
    // The image's entrypoint restarts the server after init: wait for the final one on TCP.
    for (let i = 0; ; i++) {
      const ready = await sh(["docker", "exec", options.name, "pg_isready", "-h", "127.0.0.1", "-U", "postgres"], {
        allowFail: true,
      })
      if (ready.code === 0) break
      if (i > 150) throw new Error("PostgreSQL did not become ready")
      await Bun.sleep(200)
    }
    const admin = new SQL({
      hostname: "127.0.0.1",
      port,
      username: "postgres",
      password: adminPassword,
      database: "postgres",
      max: 2,
    })
    await admin.unsafe("CREATE EXTENSION IF NOT EXISTS pg_stat_statements")
    const appPassword = randomHex(18)
    const [{ exists }] = await admin`SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${APP_USER}) AS exists`
    await admin.unsafe(`${exists ? "ALTER" : "CREATE"} ROLE ${APP_USER} LOGIN PASSWORD '${appPassword}'`)
    const [{ version }] = await admin`SELECT current_setting('server_version') AS version`
    const digest =
      (
        await sh(["docker", "image", "inspect", "--format", "{{index .RepoDigests 0}}", options.image], {
          allowFail: true,
        })
      ).stdout || null
    return {
      host: "127.0.0.1",
      port,
      adminPassword,
      appUser: APP_USER,
      appPassword,
      admin,
      info: {
        image: options.image,
        digest,
        version,
        cpus: options.cpus,
        memory: options.memory,
        container: options.name,
      },
      close: async () => {
        await admin.close()
        if (owned) await sh(["docker", "rm", "-f", options.name], { allowFail: true })
      },
    }
  } catch (error) {
    if (owned) await sh(["docker", "rm", "-f", options.name], { allowFail: true })
    throw error
  }
}

const ident = (name: string) => {
  if (!/^[a-z0-9_]+$/.test(name)) throw new Error(`Unsafe database name ${name}`)
  return `"${name}"`
}

export async function dropDatabase(pg: Pg, name: string) {
  await pg.admin.unsafe(`DROP DATABASE IF EXISTS ${ident(name)} WITH (FORCE)`)
}

export async function createDatabase(pg: Pg, name: string, template?: string) {
  await dropDatabase(pg, name)
  await pg.admin.unsafe(
    `CREATE DATABASE ${ident(name)} OWNER ${APP_USER}${template ? ` TEMPLATE ${ident(template)} STRATEGY FILE_COPY` : ""}`
  )
}

/** Runs `fn` on a superuser connection to database `name`. */
export async function withDatabase<T>(pg: Pg, name: string, fn: (sql: SQL) => Promise<T>): Promise<T> {
  const sql = new SQL({
    hostname: pg.host,
    port: pg.port,
    username: "postgres",
    password: pg.adminPassword,
    database: name,
    max: 1,
  })
  try {
    return await fn(sql)
  } finally {
    await sql.close()
  }
}

export async function databaseOid(pg: Pg, name: string): Promise<number> {
  const [row] = await pg.admin`SELECT oid::int AS oid FROM pg_database WHERE datname = ${name}`
  return row.oid
}

export async function resetStatements(pg: Pg, dbOid: number) {
  await pg.admin`SELECT pg_stat_statements_reset(0, ${dbOid}::oid, 0)`
}

export type StatementProfile = {
  queryCount: number
  walBytes: number
  rows: number
  sharedBlksHit: number
  sharedBlksRead: number
  /** The busiest statements, normalized by PostgreSQL (constants replaced by $n), so no data values. */
  top: Array<{ query: string; calls: number; totalMs: number; rows: number; blks: number }>
}

/** What the app role ran in this database since the last reset. */
export async function readStatements(pg: Pg, dbOid: number): Promise<StatementProfile> {
  const rows = await pg.admin`
    SELECT query, calls::int, total_exec_time AS total, rows::bigint AS rows, shared_blks_hit::bigint AS hit,
      shared_blks_read::bigint AS read, wal_bytes::bigint AS wal
    FROM pg_stat_statements
    WHERE dbid = ${dbOid}::oid AND userid = (SELECT oid FROM pg_roles WHERE rolname = ${APP_USER})
    ORDER BY calls DESC, total_exec_time DESC`
  const sum = (key: string) => rows.reduce((s: number, r: Record<string, unknown>) => s + Number(r[key]), 0)
  return {
    queryCount: sum("calls"),
    walBytes: sum("wal"),
    rows: sum("rows"),
    sharedBlksHit: sum("hit"),
    sharedBlksRead: sum("read"),
    top: rows.slice(0, 12).map((r: Record<string, unknown>) => ({
      query: String(r.query).replace(/\s+/g, " ").slice(0, 400),
      calls: Number(r.calls),
      totalMs: Math.round(Number(r.total) * 1000) / 1000,
      rows: Number(r.rows),
      blks: Number(r.hit) + Number(r.read),
    })),
  }
}

/** Replaces quoted literals in plan text fields, keeping the plan's shape, costs, row counts and buffers. */
export function sanitizePlan(plan: unknown): unknown {
  if (Array.isArray(plan)) return plan.map(sanitizePlan)
  if (plan && typeof plan === "object")
    return Object.fromEntries(
      Object.entries(plan).map(([key, value]) => [
        key,
        typeof value === "string" ? value.replace(/'(?:[^']|'')*'/g, "'?'") : sanitizePlan(value),
      ])
    )
  return plan
}

/** EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) of a read, in a read-only transaction that is rolled back. */
export async function explain(pg: Pg, database: string, query: string): Promise<unknown> {
  return withDatabase(pg, database, async (sql) => {
    await sql.unsafe("BEGIN READ ONLY")
    try {
      const [row] = await sql.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`)
      return sanitizePlan(row["QUERY PLAN"])
    } finally {
      await sql.unsafe("ROLLBACK")
    }
  })
}
