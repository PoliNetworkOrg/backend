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
const upload = (port: number) =>
  rawRequest(
    port,
    [
      "POST /api/trpc/associationPortal.uploadLogo HTTP/1.1",
      "Host: backend",
      "Content-Type: multipart/form-data; boundary=x",
      "Content-Length: 2000",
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
      await admin(`DROP DATABASE IF EXISTS ${database}_behind WITH (FORCE)`)
    }
  }, 60_000)

  it("boots, drains the request in flight on SIGTERM and releases everything in reverse order", async () => {
    const { server, port } = await start()
    await server.waitFor(msg("[PROCESS] ready"), 90_000)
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
      "database",
    ])
    const messages = server.messages()
    expect(messages.indexOf("[CRON] stopped scheduling")).toBeLessThan(
      messages.indexOf("[PROCESS] draining work in progress")
    )
  }, 120_000)

  it("withdraws readiness when the stop begins, while still serving, and records calls when metrics are on", async () => {
    const token = "t".repeat(32)
    const { server, port } = await start({
      SHUTDOWN_READINESS_DELAY_MS: "1500",
      TELEMETRY_METRICS: "on",
      METRICS_TOKEN: token,
    })
    await server.waitFor(msg("[PROCESS] ready"), 90_000)
    expect(await get(port, "/readyz")).toEqual({ status: 200, text: READY })
    // No token: the call is denied, and counted as such.
    expect((await get(port, "/api/trpc/tg.groups.count")).status).toBe(401)
    const scrape = await fetch(`http://127.0.0.1:${port}/internal/metrics`, {
      headers: { authorization: `Bearer ${token}` },
    })
    const metrics = await scrape.text()
    expect(metrics).toContain('pn_ready{release="unknown"} 1')
    expect(metrics).toMatch(
      /pn_rpc_calls_total\{procedure="tg\.groups\.count",caller="unauthenticated",outcome="denied"/
    )
    expect((await get(port, "/internal/metrics")).status).toBe(401)

    server.signal("SIGTERM")
    await server.waitFor(msg("[PROCESS] stopping: readiness withdrawn"))
    // The readiness delay: still serving, no longer ready.
    expect(await get(port, "/readyz")).toEqual({
      status: 503,
      text: JSON.stringify({ status: "draining", checks: [] }),
    })
    expect(await get(port, "/livez")).toEqual({ status: 200, text: "ok" })
    expect(await server.exit()).toBe(0)
    expect(released(server)).toContain("telemetry")
  }, 120_000)

  it("aborts what is still running at the drain deadline and exits within its budget", async () => {
    const { server, port } = await start({ SHUTDOWN_DRAIN_MS: "300" })
    await server.waitFor(msg("[PROCESS] ready"), 90_000)
    const request = upload(port)
    await new Promise((done) => setTimeout(done, 300))
    const stoppedAt = Date.now()
    server.signal("SIGTERM")
    expect(await server.exit()).toBe(0)
    expect(Date.now() - stoppedAt).toBeLessThan(10_000)
    expect(server.messages()).toContain("[PROCESS] drain deadline passed: aborting work in progress")
    // A body still being read cannot be aborted: the server closes its connection.
    expect(await request.response).toBe("")
  }, 120_000)

  it("boots in effect mode with the live delivery service on the process runtime, and stops cleanly", async () => {
    const { server, port } = await start({ ASSOCIATION_DELIVERY_MODE: "effect" })
    await server.waitFor(msg("[PROCESS] ready"), 90_000)
    expect(await get(port, "/readyz")).toEqual({ status: 200, text: READY })
    server.signal("SIGTERM")
    expect(await server.exit()).toBe(0)
    expect(released(server)).toEqual([
      "cron",
      "http",
      "websocket",
      "idp",
      "effect runtime",
      "telemetry",
      "redis",
      "database",
    ])
  }, 120_000)

  it("fails startup on a mode that is not one, before acquiring anything", async () => {
    const { server } = await start({ ASSOCIATION_DELIVERY_MODE: "efect" })
    expect(await server.exit(90_000)).toBe(1)
    expect(server.raw.join("\n")).toContain("ASSOCIATION_DELIVERY_MODE")
    expect(server.messages().filter((m) => String(m).startsWith("[PROCESS]"))).toEqual([])
  }, 120_000)

  it("never reports ready on a database without this build's migrations when it does not migrate itself", async () => {
    await admin(`CREATE DATABASE ${database}_behind`)
    const { server } = await start({ DB_NAME: `${database}_behind`, DB_MIGRATE_ON_START: "false" })
    expect(await server.exit(90_000)).toBe(1)
    const failure = await server.waitFor(msg("[PROCESS] startup failed: released what was acquired"))
    expect(failure.error).toMatchObject({ resource: "database", errorClass: "SchemaIncompatibleError" })
    expect(released(server)).toEqual([])
    const messages = server.messages()
    expect(messages).not.toContain("[DB] Migration completed")
    expect(messages).not.toContain("[CRON] scheduled")
    expect(messages.some((m) => String(m).startsWith("Server running"))).toBe(false)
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
