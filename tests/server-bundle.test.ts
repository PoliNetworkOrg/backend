import { execFile } from "node:child_process"
import { cp, symlink } from "node:fs/promises"
import { createServer } from "node:net"
import { join, resolve } from "node:path"
import { promisify } from "node:util"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { buildBundle, get, type Line, Running, rawRequest } from "./process-harness"

// The real server, built as `bun run build` builds it and started as the image starts it, against a disposable
// database on the integration server.
const dbPort = process.env.SEED_TEST_DB_PORT
const database = `server_bundle_${process.pid}`
let outdir = ""
const running: Running[] = []

async function admin(statement: string) {
  const script = `const sql = new Bun.SQL({ hostname: "127.0.0.1", port: ${Number(dbPort)}, username: "seed_test", password: "seed_test", database: "postgres" }); await sql.unsafe(${JSON.stringify(statement)}); await sql.close()`
  await promisify(execFile)("bun", ["--no-env-file", "-e", script], { timeout: 30_000 })
}

/** A port nothing listens on. */
async function freePort() {
  const server = createServer()
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  const address = server.address()
  await new Promise((done) => server.close(done))
  return typeof address === "object" && address ? address.port : 0
}

async function start(env: Record<string, string> = {}) {
  const port = await freePort()
  const server = Running.start(["run", "server.js"], {
    cwd: outdir,
    env: {
      PATH: process.env.PATH,
      NODE_ENV: "production",
      LOG_LEVEL: "info",
      PORT: String(port),
      ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      DB_HOST: "127.0.0.1",
      DB_PORT: String(dbPort),
      DB_USER: "seed_test",
      DB_PASS: "seed_test",
      DB_NAME: database,
      REDIS_HOST: "127.0.0.1",
      REDIS_PORT: String(await freePort()),
      ...env,
    },
  })
  running.push(server)
  return { server, port }
}

const msg = (text: string) => (line: Line) => line.msg === text
const READY = JSON.stringify({ status: "ready", checks: [{ name: "db", ok: true }] })
const released = (server: Running) =>
  server.lines.filter((line) => line.msg === "[PROCESS] released").map((line) => line.resource)
const upload = (port: number, procedure = "associationPortal.uploadLogo", length = 2000) =>
  rawRequest(
    port,
    [
      `POST /api/trpc/${procedure} HTTP/1.1`,
      "Host: backend",
      "Content-Type: multipart/form-data; boundary=x",
      `Content-Length: ${length}`,
      "Connection: close",
    ].join("\r\n"),
    "-".repeat(100)
  )

describe.skipIf(!dbPort)("the server bundle", () => {
  beforeAll(async () => {
    outdir = await buildBundle("src/server.ts", ["--external", "sharp"])
    await cp("drizzle", join(outdir, "drizzle"), { recursive: true })
    await cp("src/emails/assets", join(outdir, "assets"), { recursive: true })
    // The image copies sharp next to the bundle; here the checkout's modules serve.
    await symlink(resolve("node_modules"), join(outdir, "node_modules"))
    await admin(`CREATE DATABASE ${database}`)
  }, 120_000)

  afterAll(async () => {
    for (const server of running) server.child.kill("SIGKILL")
    if (dbPort) {
      await admin(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`)
    }
  }, 60_000)

  it("migrates, boots, drains the request in flight on SIGTERM and releases everything in reverse order", async () => {
    const { server, port } = await start()
    await server.waitFor(msg("[PROCESS] ready"), 90_000)
    // An empty database: the startup applies every migration, then checks the schema, before the port opens.
    const startup = server.messages()
    expect(startup.indexOf("[DB] Migration completed")).toBeGreaterThanOrEqual(0)
    expect(startup.indexOf("[DB] Migration completed")).toBeLessThan(startup.indexOf("[DB] schema compatible"))
    expect(startup.indexOf("[DB] schema compatible")).toBeLessThan(
      startup.findIndex((m) => String(m).startsWith("Server running"))
    )
    expect(startup).not.toContain("[PROCESS] ignoring settings of earlier releases")
    expect(await get(port, "/readyz")).toEqual({ status: 200, text: READY })
    expect(await get(port, "/ready")).toEqual({ status: 200, text: READY })
    expect(await get(port, "/livez")).toEqual({ status: 200, text: "ok" })
    expect(await get(port, "/")).toEqual({ status: 200, text: "hi" })

    const request = upload(port)
    await new Promise((done) => setTimeout(done, 300))
    server.signal("SIGTERM")
    // A second signal sent before the first is handled merges with it: send it once stopping has begun.
    await server.waitFor(msg("[PROCESS] stopping: readiness withdrawn"))
    server.signal("SIGTERM")
    const draining = await server.waitFor(msg("[PROCESS] draining work in progress"))
    // The request in flight; a job whose tick was already running when scheduling stopped is drained with it
    // (regulations-reconcile ticks right after boot, so on a slow runner its first tick can still be open).
    const open = draining.open as { kind: string }[]
    expect(open.filter(({ kind }) => kind === "http")).toEqual([{ kind: "http", ageMs: expect.any(Number) }])
    expect(open.filter(({ kind }) => kind !== "http" && !kind.startsWith("cron:"))).toEqual([])
    expect(await get(port, "/ready")).toMatchObject({ status: 0 })
    // The client finishes its body: the call completes and is answered (no token: refused).
    request.socket.write("-".repeat(1900))
    expect(await request.response).toMatch(/^HTTP\/1\.1 401/)

    expect(await server.exit()).toBe(0)
    expect(server.messages()).toContain("[PROCESS] stop requested again: already stopping")
    expect(released(server)).toEqual([
      "cron",
      "http",
      "websocket",
      "idp",
      "effect runtime",
      "telemetry",
      "redis",
      "switches",
      "database",
    ])
    const messages = server.messages()
    expect(messages.indexOf("[CRON] stopped scheduling")).toBeLessThan(
      messages.indexOf("[PROCESS] draining work in progress")
    )
  }, 120_000)

  it("records calls by default and serves them with a token", async () => {
    const token = "t".repeat(32)
    const { server, port } = await start({ METRICS_TOKEN: token, BUILD_COMMIT: "abc1234" })
    await server.waitFor(msg("[PROCESS] ready"), 90_000)
    expect(await get(port, "/readyz")).toEqual({ status: 200, text: READY })
    // No token: the call is denied, and counted as such.
    expect((await get(port, "/api/trpc/tg.groups.count")).status).toBe(401)
    const scrape = await fetch(`http://127.0.0.1:${port}/internal/metrics`, {
      headers: { authorization: `Bearer ${token}` },
    })
    const metrics = await scrape.text()
    expect(metrics).toContain('pn_ready{release="abc1234"} 1')
    expect(metrics).toMatch(
      /pn_rpc_calls_total\{procedure="tg\.groups\.count",caller="unauthenticated",outcome="denied"/
    )
    expect((await get(port, "/internal/metrics")).status).toBe(401)
    // An image over the limit is refused on its declared length, before its body arrives.
    expect(await upload(port, "web.posts.images.upload", 11 * 1024 * 1024).response).toMatch(/^HTTP\/1\.1 413/)
    server.signal("SIGTERM")
    expect(await server.exit()).toBe(0)
    expect(released(server)).toContain("telemetry")
  }, 120_000)

  it("aborts what is still running at the 15 s drain deadline and exits within its 25 s budget", async () => {
    const { server, port } = await start()
    await server.waitFor(msg("[PROCESS] ready"), 90_000)
    const request = upload(port)
    await new Promise((done) => setTimeout(done, 300))
    const stoppedAt = Date.now()
    server.signal("SIGTERM")
    expect(await server.exit(40_000)).toBe(0)
    expect(Date.now() - stoppedAt).toBeGreaterThanOrEqual(15_000)
    expect(Date.now() - stoppedAt).toBeLessThan(25_000)
    expect(server.messages()).toContain("[PROCESS] drain deadline passed: aborting work in progress")
    // A body still being read cannot be aborted: the server closes its connection.
    expect(await request.response).toBe("")
  }, 120_000)

  it("ignores the settings of earlier releases, whatever their value", async () => {
    const { server, port } = await start({
      DB_MIGRATE_ON_START: "false",
      ASSOCIATION_DELIVERY_MODE: "efect",
      GROUP_SEARCH_MODE: "fast",
      SHUTDOWN_DRAIN_MS: "soon",
      UNCAUGHT_EXCEPTION_POLICY: "ignore",
      TELEMETRY_METRICS: "yes",
      TELEMETRY_RELEASE: "has spaces",
      TG_DASHBOARD_ACTIONS: "off",
      REGULATIONS_COMPILE_CLEANUP: "on",
      TG_USERS_CLEANUP: "on",
      GROUPS_CLICK_SIGNALS: "on",
    })
    await server.waitFor(msg("[PROCESS] ready"), 90_000)
    expect(await get(port, "/readyz")).toEqual({ status: 200, text: READY })
    const ignored = server.lines.find(msg("[PROCESS] ignoring settings of earlier releases"))
    expect(ignored?.ignored).toEqual([
      "DB_MIGRATE_ON_START",
      "ASSOCIATION_DELIVERY_MODE",
      "GROUP_SEARCH_MODE",
      "SHUTDOWN_DRAIN_MS",
      "UNCAUGHT_EXCEPTION_POLICY",
      "TELEMETRY_METRICS",
      "TELEMETRY_RELEASE",
      "TG_DASHBOARD_ACTIONS",
      "REGULATIONS_COMPILE_CLEANUP",
      "TG_USERS_CLEANUP",
      "GROUPS_CLICK_SIGNALS",
    ])
    expect(server.messages()).not.toContain("[TELEMETRY] invalid configuration, telemetry off")
    server.signal("SIGTERM")
    expect(await server.exit()).toBe(0)
  }, 120_000)

  it("fails startup against an unreachable database without serving or scheduling", async () => {
    const { server } = await start({ DB_PORT: String(await freePort()) })
    expect(await server.exit(90_000)).toBe(1)
    const failure = await server.waitFor(msg("[PROCESS] startup failed: released what was acquired"))
    expect(failure.error).toMatchObject({ resource: "database" })
    expect(released(server)).toEqual([])
    const messages = server.messages()
    expect(messages).not.toContain("[CRON] scheduled")
    expect(messages.some((m) => String(m).startsWith("Server running"))).toBe(false)
  }, 120_000)
})
