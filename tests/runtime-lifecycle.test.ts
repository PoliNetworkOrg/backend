import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as TestClock from "effect/testing/TestClock"
import { describe, expect, it } from "vitest"
import { ExitCode, launch, type ProcessLog, Resources, resource } from "@/runtime/lifecycle"

function recorder() {
  const lines: { level: string; message: string; details: Record<string, unknown> }[] = []
  const log: ProcessLog = {
    info: (details, message) => lines.push({ level: "info", message, details: details as Record<string, unknown> }),
    warn: (details, message) => lines.push({ level: "warn", message, details: details as Record<string, unknown> }),
    error: (details, message) => lines.push({ level: "error", message, details: details as Record<string, unknown> }),
  }
  return { log, lines, messages: () => lines.map((line) => line.message) }
}

const sigterm = { kind: "signal", signal: "SIGTERM" } as const
const never = () => new Promise<never>(() => {})

describe("launch", () => {
  it("acquires in order, becomes ready, then withdraws readiness and releases in reverse", async () => {
    const { log } = recorder()
    const events: string[] = []
    let isReady = () => false
    const named = (name: string) =>
      resource({
        name,
        acquire: () => {
          events.push(`acquire ${name}`)
          return name
        },
        release: () => {
          events.push(`release ${name} ready=${isReady()}`)
        },
      })
    const handle = launch(
      Effect.gen(function* () {
        yield* named("db")
        yield* named("http")
        yield* named("cron")
      }),
      { log, stopTimeoutMs: 1_000 }
    )
    isReady = handle.isReady

    expect(await handle.started).toBe(true)
    expect(handle.isReady()).toBe(true)
    const stopped = handle.stop(sigterm)
    expect(handle.isReady()).toBe(false)
    expect(handle.phase()).toBe("stopping")
    expect(await stopped).toBe(ExitCode.Stopped)
    expect(events).toEqual([
      "acquire db",
      "acquire http",
      "acquire cron",
      "release cron ready=false",
      "release http ready=false",
      "release db ready=false",
    ])
    expect(handle.phase()).toBe("stopped")
  })

  it("releases what it acquired when a later resource fails, and starts nothing after it", async () => {
    const { log, lines } = recorder()
    const events: string[] = []
    const handle = launch(
      Effect.gen(function* () {
        yield* resource({ name: "db", acquire: () => "db", release: () => void events.push("release db") })
        yield* resource({ name: "redis", acquire: () => "redis", release: () => void events.push("release redis") })
        yield* resource({
          name: "runtime",
          acquire: () => {
            throw new Error("connect ECONNREFUSED postgres://backend:hunter2@db:5432/backend")
          },
          release: () => void events.push("release runtime"),
        })
        yield* resource({ name: "http", acquire: () => void events.push("acquire http") })
      }),
      { log, stopTimeoutMs: 1_000 }
    )

    expect(await handle.started).toBe(false)
    expect(await handle.exited).toBe(ExitCode.StartupFailed)
    expect(handle.isReady()).toBe(false)
    expect(handle.phase()).toBe("failed")
    expect(events).toEqual(["release redis", "release db"])
    const failure = lines.find((line) => line.message.startsWith("[PROCESS] startup failed"))
    expect(failure?.details.error).toMatchObject({ resource: "runtime", errorClass: "Error" })
    expect(JSON.stringify(failure)).not.toContain("hunter2")
    expect(JSON.stringify(failure)).toContain("ECONNREFUSED")
    // A stop after a failed start changes nothing.
    expect(await handle.stop(sigterm)).toBe(ExitCode.StartupFailed)
    expect(events).toHaveLength(2)
  })

  it("runs the stop sequence once however many times it is asked", async () => {
    const { log, messages } = recorder()
    let releases = 0
    const handle = launch(
      Effect.gen(function* () {
        yield* resource({
          name: "db",
          acquire: () => "db",
          release: async () => {
            releases++
            await new Promise((resolve) => setTimeout(resolve, 20))
          },
        })
      }),
      { log, stopTimeoutMs: 1_000 }
    )
    await handle.started
    const first = handle.stop(sigterm)
    const second = handle.stop({ kind: "signal", signal: "SIGINT" })
    expect(second).toBe(first)
    expect(await first).toBe(ExitCode.Stopped)
    expect(await handle.stop(sigterm)).toBe(ExitCode.Stopped)
    expect(releases).toBe(1)
    expect(messages().filter((m) => m.startsWith("[PROCESS] stop requested again"))).toHaveLength(2)
  })

  it("aborts the resource being acquired when a stop arrives during startup", async () => {
    const { log } = recorder()
    const events: string[] = []
    let acquiring: () => void = () => {}
    const waiting = new Promise<void>((resolve) => {
      acquiring = resolve
    })
    const handle = launch(
      Effect.gen(function* () {
        yield* resource({ name: "db", acquire: () => "db", release: () => void events.push("release db") })
        yield* resource({
          name: "migrations",
          acquire: (signal) =>
            new Promise((_, reject) => {
              acquiring()
              signal.addEventListener("abort", () => {
                events.push("acquire aborted")
                reject(signal.reason)
              })
            }),
        })
        yield* resource({ name: "http", acquire: () => void events.push("acquire http") })
      }),
      { log, stopTimeoutMs: 1_000 }
    )
    await waiting
    expect(handle.open().resources).toMatchObject([{ name: "migrations", stage: "acquiring" }])
    expect(await handle.stop(sigterm)).toBe(ExitCode.Stopped)
    expect(await handle.started).toBe(false)
    expect(events).toEqual(["acquire aborted", "release db"])
  })

  it("moves past a release that outlasts its timeout and still closes the rest", async () => {
    const { log, messages } = recorder()
    const events: string[] = []
    const handle = launch(
      Effect.gen(function* () {
        yield* resource({ name: "db", acquire: () => "db", release: () => void events.push("release db") })
        yield* resource({ name: "sockets", acquire: () => "sockets", release: never, releaseTimeout: "30 millis" })
      }),
      { log, stopTimeoutMs: 1_000 }
    )
    await handle.started
    expect(await handle.stop(sigterm)).toBe(ExitCode.Stopped)
    expect(events).toEqual(["release db"])
    expect(messages()).toContain("[PROCESS] release timed out: left open")
    // The abandoned release still runs: it is listed for the record.
    expect(handle.open().resources).toMatchObject([{ name: "sockets", stage: "releasing" }])
  })

  it("logs a failed release and goes on", async () => {
    const { log, lines } = recorder()
    const events: string[] = []
    const handle = launch(
      Effect.gen(function* () {
        yield* resource({ name: "db", acquire: () => "db", release: () => void events.push("release db") })
        yield* resource({
          name: "sockets",
          acquire: () => "sockets",
          release: () => Promise.reject(new Error("close failed for token abc")),
        })
      }),
      { log, stopTimeoutMs: 1_000 }
    )
    await handle.started
    expect(await handle.stop(sigterm)).toBe(ExitCode.Stopped)
    expect(events).toEqual(["release db"])
    const failed = lines.find((line) => line.message === "[PROCESS] release failed")
    expect(failed?.details).toMatchObject({ resource: "sockets", error: { errorClass: "Error" } })
    expect(JSON.stringify(failed)).not.toContain("token abc")
  })

  it("exits with what is still open when the stop sequence outlasts its budget", async () => {
    const { log, lines } = recorder()
    const handle = launch(
      Effect.gen(function* () {
        yield* resource({ name: "db", acquire: () => "db", release: never, releaseTimeout: "1 hour" })
      }),
      { log, stopTimeoutMs: 50, openWork: () => [{ kind: "http", ageMs: 12 }] }
    )
    await handle.started
    expect(await handle.stop(sigterm)).toBe(ExitCode.Forced)
    const forced = lines.find((line) => line.message.startsWith("[PROCESS] stop timed out"))
    expect(forced?.details).toMatchObject({
      budgetMs: 50,
      open: { resources: [{ name: "db", stage: "releasing" }], work: [{ kind: "http", ageMs: 12 }] },
    })
  })

  it("waits the readiness delay before releasing, except on a fatal error", async () => {
    const { log } = recorder()
    let releasedAt = 0
    const program = Effect.gen(function* () {
      yield* resource({
        name: "http",
        acquire: () => "http",
        release: () => {
          releasedAt = Date.now()
        },
      })
    })
    const delayed = launch(program, { log, stopTimeoutMs: 1_000, readinessDelayMs: 60 })
    await delayed.started
    const stopAt = Date.now()
    const stopping = delayed.stop(sigterm)
    expect(delayed.isReady()).toBe(false)
    expect(await stopping).toBe(ExitCode.Stopped)
    expect(releasedAt - stopAt).toBeGreaterThanOrEqual(50)

    const fatal = launch(program, { log, stopTimeoutMs: 1_000, readinessDelayMs: 10_000 })
    await fatal.started
    const fatalAt = Date.now()
    const exit = await fatal.stop({
      kind: "fatal",
      origin: "uncaughtException",
      error: { errorClass: "TypeError", frames: [] },
    })
    expect(exit).toBe(ExitCode.Fatal)
    expect(releasedAt - fatalAt).toBeLessThan(1_000)
  })
})

describe("resource", () => {
  it("abandons a hung release at its timeout in virtual time", async () => {
    const { log, messages } = recorder()
    const events: string[] = []
    await Effect.runPromise(
      Effect.gen(function* () {
        const scoped = Effect.scoped(
          Effect.gen(function* () {
            yield* resource({ name: "db", acquire: () => "db", release: () => void events.push("release db") })
            yield* resource({
              name: "sender",
              acquire: () => "sender",
              releaseEffect: () => Effect.never,
              releaseTimeout: "10 seconds",
            })
          })
        )
        const closing = yield* Effect.forkChild(scoped)
        yield* TestClock.adjust("9 seconds")
        expect(events).toEqual([])
        yield* TestClock.adjust("1 second")
        yield* Fiber.join(closing)
      }).pipe(Effect.provideService(Resources, Resources.make(log)), Effect.provide(TestClock.layer()))
    )
    expect(events).toEqual(["release db"])
    expect(messages()).toContain("[PROCESS] release timed out: left open")
  })
})
