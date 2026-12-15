import { describe, expect, it } from "vitest"
import { runChecks } from "../scripts/agents/doctor"
import { type Docker, LABEL, refuseTarget, startDatabase, withDatabase } from "../scripts/agents/lib/test-db"

const ROOT = new URL("..", import.meta.url).pathname

/** A Docker stand-in: records commands, publishes `port`, and owns the containers it started. */
function fakeDocker(port = 49_153) {
  const calls: string[][] = []
  const live = new Set<string>()
  let next = 0
  const run: Docker = (args) => {
    calls.push([...args])
    const [command, ...rest] = args
    if (command === "run") {
      const id = `c${++next}`
      live.add(id)
      return { code: 0, stdout: id, stderr: "" }
    }
    if (command === "port") return { code: 0, stdout: `127.0.0.1:${port}`, stderr: "" }
    if (command === "exec") return { code: 0, stdout: "accepting connections", stderr: "" }
    if (command === "inspect") {
      const id = rest.at(-1) as string
      return live.has(id)
        ? { code: 0, stdout: "test-owner", stderr: "" }
        : { code: 1, stdout: "", stderr: "no such object" }
    }
    if (command === "rm") {
      live.delete(rest.at(-1) as string)
      return { code: 0, stdout: "", stderr: "" }
    }
    return { code: 1, stdout: "", stderr: "unexpected" }
  }
  return { run, calls, live }
}

const quiet = () => {}

describe("agent:test-db", () => {
  it("publishes only on 127.0.0.1 with a free port, a unique name and the kit's label", async () => {
    const docker = fakeDocker()
    const db = await startDatabase("seed", { docker: docker.run })
    const run = docker.calls.find(([command]) => command === "run") as string[]
    expect(run).toEqual(
      expect.arrayContaining(["-p", "127.0.0.1::5432", "--label", `${LABEL}=${process.pid}`, "postgres:18-alpine"])
    )
    expect(db).toMatchObject({ port: 49_153, variable: "SEED_TEST_DB_PORT" })
    expect(db.name).toMatch(/^pn-agent-seed-[0-9a-f]{8}$/)
    const other = await startDatabase("seed", { docker: docker.run })
    expect(other.name).not.toBe(db.name)
  })

  it.each([
    ["success", async () => 0, 0],
    ["failure", async () => 1, 1],
  ])("removes its container after %s", async (_, run, code) => {
    const docker = fakeDocker()
    expect(await withDatabase("seed", ["true"], { docker: docker.run, run, log: quiet })).toBe(code)
    expect(docker.live.size).toBe(0)
  })

  it("removes its container when the command throws or is interrupted", async () => {
    const docker = fakeDocker()
    const thrown = withDatabase("seed", ["x"], {
      docker: docker.run,
      log: quiet,
      run: async () => {
        throw new Error("boom")
      },
    })
    await expect(thrown).rejects.toThrow("boom")
    expect(docker.live.size).toBe(0)

    const controller = new AbortController()
    const interrupted = withDatabase("seed", [process.execPath, "-e", "setTimeout(() => {}, 60000)"], {
      docker: docker.run,
      log: quiet,
      signal: controller.signal,
    })
    setTimeout(() => controller.abort(), 200)
    expect(await interrupted).toBe(130)
    expect(docker.live.size).toBe(0)
  })

  it("never removes a container it does not own", async () => {
    const docker = fakeDocker()
    const { removeDatabase } = await import("../scripts/agents/lib/test-db")
    expect(removeDatabase({ id: "someone-elses" }, docker.run)).toBe(false)
    expect(docker.calls.some(([command]) => command === "rm")).toBe(false)
  })

  it("refuses shared and remote targets", async () => {
    expect(refuseTarget({ dockerHost: "tcp://db.example.org:2376", flavor: "seed" })).toMatch(/not this machine/)
    expect(refuseTarget({ dockerHost: "unix:///var/run/docker.sock", flavor: "seed" })).toBeNull()
    expect(refuseTarget({ host: "10.0.0.5", flavor: "seed" })).toMatch(/not loopback/)
    expect(refuseTarget({ port: 55433, flavor: "seed" })).toMatch(/shared Compose/)
    expect(refuseTarget({ port: 9999, flavor: "freshman" })).toMatch(/below 10000/)
    expect(refuseTarget({ host: "127.0.0.1", port: 49_153, flavor: "freshman" })).toBeNull()
    // A low ephemeral port for Freshman is discarded and another container is tried.
    const docker = fakeDocker(9_000)
    await expect(startDatabase("freshman", { docker: docker.run })).rejects.toThrow(/no free port/)
    expect(docker.live.size).toBe(0)
  })
})

describe("agent:doctor", () => {
  it("fails on missing required tools and explains optional ones", () => {
    const probe = (command: string) =>
      command === "docker" || command === "xelatex" ? { code: 127, stdout: "" } : { code: 0, stdout: "9.9.9" }
    const checks = runChecks(ROOT, {}, probe)
    const byName = Object.fromEntries(checks.map((check) => [check.name, check]))
    expect(byName.bun).toMatchObject({ status: "ok", required: true })
    expect(byName.docker).toMatchObject({ status: "warn", required: false })
    expect(byName.SEED_TEST_DB_PORT?.detail).toMatch(/agent:test-db/)
    expect(
      runChecks(ROOT, {}, (command) =>
        command === "git" ? { code: 127, stdout: "" } : { code: 0, stdout: "9.9.9" }
      ).find((check) => check.name === "git")
    ).toMatchObject({ status: "missing" })
  })

  it("keeps the stand-in IdP keys and .env out of git", () => {
    const checks = runChecks(ROOT, {}, () => ({ code: 0, stdout: "9.9.9" }))
    expect(checks.filter((check) => check.name.startsWith("ignored")).map((check) => check.status)).toEqual([
      "ok",
      "ok",
    ])
  })
})
