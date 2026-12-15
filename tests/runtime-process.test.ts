import { EventEmitter } from "node:events"
import * as Effect from "effect/Effect"
import { describe, expect, it, vi } from "vitest"
import { classifyRejection, summarizeError } from "@/runtime/failure"
import { ExitCode, launch, type ProcessLog, resource } from "@/runtime/lifecycle"
import { type FailurePolicy, installProcessHandlers } from "@/runtime/process"

function recorder() {
  const lines: { level: string; message: string; details: Record<string, unknown> }[] = []
  const at =
    (level: string) =>
    (details: object, message: string): void =>
      void lines.push({ level, message, details: details as Record<string, unknown> })
  const log: ProcessLog = { info: at("info"), warn: at("warn"), error: at("error") }
  return { log, lines }
}

async function started(policy: FailurePolicy) {
  const { log, lines } = recorder()
  const releases: string[] = []
  const handle = launch(
    Effect.gen(function* () {
      yield* resource({ name: "db", acquire: () => "db", release: () => void releases.push("db") })
    }),
    { log, stopTimeoutMs: 1_000 }
  )
  const events = new EventEmitter()
  const exit = vi.fn()
  installProcessHandlers(handle, { log, policy, exit, process: events as unknown as NodeJS.Process })
  await handle.started
  return { handle, events, exit, lines, releases }
}

const exitOnError: FailurePolicy = { uncaughtException: "exit", unhandledRejection: "exit" }
const logOnly: FailurePolicy = { uncaughtException: "log", unhandledRejection: "log" }

describe("installProcessHandlers", () => {
  it("stops on SIGTERM, ignores the repeat and exits with the code", async () => {
    const { handle, events, exit, releases } = await started(exitOnError)
    events.emit("SIGTERM", "SIGTERM")
    events.emit("SIGTERM", "SIGTERM")
    events.emit("SIGINT", "SIGINT")
    expect(await handle.exited).toBe(ExitCode.Stopped)
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(ExitCode.Stopped))
    expect(exit).toHaveBeenCalledOnce()
    expect(releases).toEqual(["db"])
  })

  it("withdraws readiness and stops after an uncaught exception, logging a sanitized event", async () => {
    const { handle, events, exit, lines, releases } = await started(exitOnError)
    events.emit("uncaughtException", new TypeError("cannot read 'x' of token=eyJhbGciOi.secret"))
    expect(handle.isReady()).toBe(false)
    expect(await handle.exited).toBe(ExitCode.Fatal)
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(ExitCode.Fatal))
    expect(releases).toEqual(["db"])
    const event = lines.find((line) => line.message === "[PROCESS] uncaught exception")
    expect(event?.details).toMatchObject({ event: "process.uncaught_exception", error: { errorClass: "TypeError" } })
    expect(JSON.stringify(lines)).not.toContain("eyJhbGciOi")
  })

  it("only logs an uncaught exception under the log policy", async () => {
    const { handle, events, lines } = await started(logOnly)
    events.emit("uncaughtException", new Error("boom"))
    expect(handle.isReady()).toBe(true)
    expect(lines.map((line) => line.message)).toContain("[PROCESS] uncaught exception")
    await handle.stop({ kind: "signal", signal: "SIGTERM" })
  })

  it("survives a cancellation and applies the policy to other rejections", async () => {
    const survived = await started(exitOnError)
    survived.events.emit("unhandledRejection", new DOMException("The operation was aborted", "AbortError"))
    expect(survived.handle.isReady()).toBe(true)
    expect(survived.lines.at(-1)).toMatchObject({ level: "warn", details: { kind: "cancellation" } })
    survived.events.emit("unhandledRejection", new Error("lost"))
    expect(await survived.handle.exited).toBe(ExitCode.Fatal)

    const logged = await started(logOnly)
    logged.events.emit("unhandledRejection", "a string reason")
    expect(logged.handle.isReady()).toBe(true)
    expect(logged.lines.at(-1)).toMatchObject({
      level: "error",
      details: { kind: "unexpected", policy: "log", error: { errorClass: "string" } },
    })
    await logged.handle.stop({ kind: "signal", signal: "SIGTERM" })
  })
})

describe("summarizeError", () => {
  it("keeps the class, a safe code and source locations, not the message", () => {
    const error = Object.assign(new RangeError("value 4111111111111111 out of range"), { code: "ERR_OUT_OF_RANGE" })
    error.stack = [
      "RangeError: value 4111111111111111 out of range",
      "    at check (/app/server.js:10:5)",
      "    at file:///app/server.js:20:1",
      "    at <anonymous> (/app/server.js:30:7)",
      "    at native",
    ].join("\n")
    const summary = summarizeError(error)
    expect(summary).toEqual({
      errorClass: "RangeError",
      code: "ERR_OUT_OF_RANGE",
      frames: ["/app/server.js:10:5", "file:///app/server.js:20:1", "/app/server.js:30:7", "native"],
    })
    expect(JSON.stringify(summary)).not.toContain("4111")
  })

  it("keeps a redacted message only when asked, for startup failures", () => {
    const error = new Error("connect to postgres://backend:hunter2@db/backend failed: Bearer abc.def")
    expect(summarizeError(error, { message: true }).message).toBe(
      "connect to postgres://(hidden)@db/backend failed: Bearer (hidden)"
    )
    expect(summarizeError({ code: "x" })).toEqual({ errorClass: "Object", frames: [] })
  })

  it("classifies aborts and timeouts as cancellations", () => {
    expect(classifyRejection(new DOMException("aborted", "AbortError"))).toBe("cancellation")
    expect(classifyRejection(new DOMException("timed out", "TimeoutError"))).toBe("cancellation")
    expect(classifyRejection(new Error("no"))).toBe("unexpected")
    expect(classifyRejection(undefined)).toBe("unexpected")
  })
})
