import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { buildBundle, get, type Line, Running, rawRequest } from "./process-harness"

// The lifecycle as it ships: tests/runtime-bundle.fixture.ts built like the server, run as its own process.
let bundle = ""
const running: Running[] = []

beforeAll(async () => {
  const outdir = await buildBundle("tests/runtime-bundle.fixture.ts")
  bundle = join(outdir, "runtime-bundle.fixture.js")
}, 120_000)

afterAll(() => {
  for (const process of running) process.child.kill("SIGKILL")
})

function start(scenario: string, env: Record<string, string> = {}) {
  const process = Running.start([bundle], {
    env: {
      PATH: globalThis.process.env.PATH,
      SCENARIO: scenario,
      // The delivery service's modules read the environment; nothing connects to these.
      NODE_ENV: "test",
      LOG_LEVEL: "silent",
      ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      DB_HOST: "127.0.0.1",
      DB_USER: "unused",
      DB_PASS: "unused",
      ...env,
    },
  })
  running.push(process)
  return process
}

const msg = (text: string) => (line: Line) => line.msg === text
const event = (name: string) => (line: Line) => line.event === name
const released = (process: Running) =>
  process.lines.filter((line) => line.msg === "[PROCESS] released").map((line) => line.resource)

async function ready(process: Running) {
  const { port } = await process.waitFor(event("listening"))
  await process.waitFor(msg("[PROCESS] ready"))
  return port as number
}

describe("the production bundle", () => {
  it("boots, withdraws readiness, finishes the request in flight and stops once on repeated signals", async () => {
    const process = start("boot", { FIXTURE_READINESS_DELAY_MS: "300" })
    const port = await ready(process)
    expect(await get(port, "/ready")).toEqual({ status: 200, text: "ready" })

    const slow = fetch(`http://127.0.0.1:${port}/slow?ms=600`).then((response) => response.text())
    await process.waitFor(event("slow started"))
    process.signal("SIGTERM")
    process.signal("SIGTERM")
    await process.waitFor(msg("[PROCESS] stopping: readiness withdrawn"))
    // Still serving during the readiness delay, but no longer ready.
    expect(await get(port, "/ready")).toEqual({ status: 503, text: "not ready" })
    process.signal("SIGINT")

    expect(await slow).toBe("done")
    expect(await process.exit()).toBe(0)
    expect(process.messages().filter((m) => m === "[PROCESS] stopping: readiness withdrawn")).toHaveLength(1)
    expect(process.messages()).toContain("[PROCESS] stop requested again: already stopping")
    expect(process.messages()).toContain("[PROCESS] draining work in progress")
    expect(released(process)).toEqual(["http", "effect runtime", "redis", "db"])
    expect(process.lines.filter(event("closed")).map((line) => line.resource)).toEqual([
      "effect runtime",
      "redis",
      "db",
    ])
    expect(await get(port, "/ready")).toMatchObject({ status: 0 })
  }, 60_000)

  it("releases what it acquired when startup fails, serves nothing and exits 1", async () => {
    const process = start("startup-failure")
    expect(await process.exit()).toBe(1)
    expect(released(process)).toEqual(["redis", "db"])
    expect(process.lines.some(event("listening"))).toBe(false)
    const failure = await process.waitFor(msg("[PROCESS] startup failed: released what was acquired"))
    expect(failure.error).toMatchObject({ resource: "runtime", errorClass: "Error" })
    expect(process.raw.join("\n")).not.toContain("hunter2")
  }, 60_000)

  it("interrupts a drain whose sender ignores the abort, within the shutdown budget", async () => {
    const process = start("hung-sender", { FIXTURE_DRAIN_MS: "300" })
    await ready(process)
    await process.waitFor(event("send started"))
    const stoppedAt = Date.now()
    process.signal("SIGTERM")
    expect(await process.exit()).toBe(0)
    expect(Date.now() - stoppedAt).toBeLessThan(5_000)
    const messages = process.messages()
    expect(messages).toContain("[PROCESS] drain deadline passed: aborting work in progress")
    expect(messages).toContain("send signal aborted")
    expect(messages).toContain("[CRON] association mail drain interrupted")
    expect(messages).not.toContain("[PROCESS] work still running after abort: no longer waiting")
    expect(released(process)).toEqual(["http", "effect runtime", "redis", "db"])
    // The service set the dispatched mail aside for an operator: it is never sent again automatically.
    expect(messages).toContain("Association mail outcome unknown")
    expect(process.lines.find((line) => line.resource === "effect runtime" && line.event === "closed")?.outbox).toEqual(
      ["unknown"]
    )
    expect(process.raw.join("\n")).not.toContain("r1@example.org")
  }, 60_000)

  it("aborts the request's signal when the client disconnects", async () => {
    const process = start("aborted-request")
    const port = await ready(process)
    const { socket } = rawRequest(port, "GET /slow?ms=60000 HTTP/1.1\r\nHost: backend")
    await process.waitFor(event("slow started"))
    socket.destroy()
    const finished = await process.waitFor(event("slow finished"))
    expect(finished.outcome).toBe("aborted:AbortError")
    expect(await (await fetch(`http://127.0.0.1:${port}/work`)).json()).toEqual({ size: 1 })
    process.signal("SIGTERM")
    expect(await process.exit()).toBe(0)
    expect(process.messages()).not.toContain("[PROCESS] draining work in progress")
  }, 60_000)

  it("stops with exit code 70 after an uncaught exception, logging no message text", async () => {
    const process = start("uncaught")
    const port = await ready(process)
    await get(port, "/crash")
    expect(await process.exit()).toBe(70)
    const event = await process.waitFor(msg("[PROCESS] uncaught exception"))
    expect(event).toMatchObject({ event: "process.uncaught_exception", error: { errorClass: "Error" } })
    expect(process.raw.join("\n")).not.toContain("SECRET123")
    expect(released(process)).toEqual(["http", "effect runtime", "redis", "db"])
  }, 60_000)

  it("survives cancellations and, under the log policy, other rejections; exits 70 under the exit policy", async () => {
    const logged = start("rejection")
    const port = await ready(logged)
    await get(port, "/reject?kind=abort")
    await logged.waitFor(msg("[PROCESS] unhandled cancellation"))
    await get(port, "/reject?kind=error")
    await logged.waitFor(msg("[PROCESS] unhandled rejection"))
    expect(await get(port, "/ready")).toEqual({ status: 200, text: "ready" })
    expect(logged.raw.join("\n")).not.toContain("alice@example.org")
    logged.signal("SIGTERM")
    expect(await logged.exit()).toBe(0)

    const strict = start("rejection", { FIXTURE_UNHANDLED_REJECTION_POLICY: "exit" })
    const strictPort = await ready(strict)
    await get(strictPort, "/reject?kind=abort")
    await strict.waitFor(msg("[PROCESS] unhandled cancellation"))
    expect(await get(strictPort, "/ready")).toEqual({ status: 200, text: "ready" })
    await get(strictPort, "/reject?kind=error")
    expect(await strict.exit()).toBe(70)
  }, 60_000)

  it("exits 124 with what is still open when the stop sequence outlasts its budget", async () => {
    const process = start("forced", { FIXTURE_TIMEOUT_MS: "1000" })
    await ready(process)
    process.signal("SIGTERM")
    expect(await process.exit()).toBe(124)
    const forced = await process.waitFor(msg("[PROCESS] stop timed out: exiting with work still open"))
    expect(forced.open).toMatchObject({ resources: [{ name: "stuck", stage: "releasing" }] })
  }, 60_000)
})
