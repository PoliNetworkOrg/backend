import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as TestClock from "effect/testing/TestClock"
import { describe, expect, it, vi } from "vitest"
import { drainWork, stopServing, trackedFetch } from "@/runtime/http"
import type { ProcessLog } from "@/runtime/lifecycle"
import { ShutdownAbort, WorkTracker } from "@/runtime/work"

const log: ProcessLog = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }

function deferred<T = void>() {
  let resolve: (value: T) => void = () => {}
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

describe("WorkTracker", () => {
  it("counts work until it settles and resolves idle then", async () => {
    let now = 1_000
    const work = new WorkTracker(() => now)
    const first = deferred()
    const running = work.run("http", () => first.promise)
    now = 1_250
    void work.run("cron:retention", () => new Promise(() => {}))
    expect(work.open()).toEqual([
      { kind: "http", ageMs: 250 },
      { kind: "cron:retention", ageMs: 0 },
    ])
    first.resolve()
    await running
    expect(work.size).toBe(1)
  })

  it("aborts the work's signal when its caller goes away", async () => {
    const work = new WorkTracker()
    const client = new AbortController()
    const seen = deferred<unknown>()
    const running = work.run(
      "http",
      (signal) =>
        new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => {
            seen.resolve(signal.reason)
            resolve()
          })
        }),
      client.signal
    )
    client.abort(new DOMException("client gone", "AbortError"))
    expect(await seen.promise).toMatchObject({ name: "AbortError" })
    await running
    expect(work.size).toBe(0)
  })

  it("aborts everything running at shutdown, and anything started after", async () => {
    const work = new WorkTracker()
    const signals: AbortSignal[] = []
    void work.run("http", (signal) => {
      signals.push(signal)
      return new Promise(() => {})
    })
    expect(work.abortAll()).toBe(1)
    void work.run("cron:people-mail", (signal) => {
      signals.push(signal)
      return new Promise(() => {})
    })
    expect(signals.map((signal) => signal.aborted)).toEqual([true, true])
    expect(signals[0].reason).toBeInstanceOf(ShutdownAbort)
  })

  it("resolves idle at once when nothing runs and counts a finish once", async () => {
    const work = new WorkTracker()
    await work.idle()
    const done = work.start("http")
    done.finish()
    done.finish()
    expect(work.size).toBe(0)
  })
})

describe("trackedFetch", () => {
  it("counts a request until its handler returns and passes a signal tied to the client", async () => {
    const work = new WorkTracker()
    const client = new AbortController()
    const handled = deferred<Response>()
    let signal: AbortSignal | undefined
    const fetch = trackedFetch(
      work,
      (_req, s) => {
        signal = s
        return handled.promise
      },
      { untracked: () => false }
    )
    const response = fetch(new Request("http://backend/api/trpc/x", { signal: client.signal }))
    await Promise.resolve()
    expect(work.size).toBe(1)
    client.abort()
    expect(signal?.aborted).toBe(true)
    handled.resolve(new Response("ok"))
    expect(await (await response).text()).toBe("ok")
    expect(work.size).toBe(0)
  })

  it("counts a streamed response until its body ends or is cancelled", async () => {
    const work = new WorkTracker()
    let push: ReadableStreamDefaultController<Uint8Array> | undefined
    const body = () =>
      new ReadableStream<Uint8Array>({
        start: (controller) => {
          push = controller
        },
      })
    const fetch = trackedFetch(
      work,
      async () => new Response(body(), { headers: { "content-type": "application/jsonl" } }),
      { untracked: () => false }
    )
    const response = await fetch(new Request("http://backend/api/trpc/a,b"))
    expect(work.size).toBe(1)
    const reader = response.body?.getReader()
    push?.enqueue(new TextEncoder().encode('{"a":1}\n'))
    expect(new TextDecoder().decode((await reader?.read())?.value)).toBe('{"a":1}\n')
    expect(work.size).toBe(1)
    push?.close()
    expect((await reader?.read())?.done).toBe(true)
    expect(work.size).toBe(0)

    const cancelled = await fetch(new Request("http://backend/api/trpc/c"))
    expect(work.size).toBe(1)
    await cancelled.body?.cancel()
    expect(work.size).toBe(0)
  })

  it("does not count the bot's socket requests and finishes a request whose handler throws", async () => {
    const work = new WorkTracker()
    const socket = trackedFetch(work, async () => new Response("upgraded"), { untracked: () => true })
    await socket(new Request("http://backend/ws/"))
    const failing = trackedFetch(
      work,
      async () => {
        throw new Error("boom")
      },
      { untracked: () => false }
    )
    await expect(failing(new Request("http://backend/"))).rejects.toThrow("boom")
    expect(work.size).toBe(0)
  })
})

describe("drainWork", () => {
  it("waits for work to finish within the drain deadline", async () => {
    const work = new WorkTracker()
    const done = deferred()
    void work.run("http", () => done.promise)
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const draining = yield* Effect.forkChild(drainWork(work, { drainMs: 15_000, abortGraceMs: 2_000, log }))
        yield* TestClock.adjust("14 seconds")
        done.resolve()
        return yield* Fiber.join(draining)
      }).pipe(Effect.provide(TestClock.layer()))
    )
    expect(outcome).toEqual({ drained: true, aborted: 0, left: [] })
  })

  it("aborts work still running at the deadline and stops waiting after the grace", async () => {
    const work = new WorkTracker()
    // A request that stops when told to, and a job that ignores its signal.
    void work.run("http", (signal) => new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve())))
    void work.run("cron:soci-mail", () => new Promise(() => {}))
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const draining = yield* Effect.forkChild(drainWork(work, { drainMs: 15_000, abortGraceMs: 2_000, log }))
        yield* TestClock.adjust("15 seconds")
        expect(work.open().map((item) => item.kind)).toEqual(["cron:soci-mail"])
        yield* TestClock.adjust("2 seconds")
        return yield* Fiber.join(draining)
      }).pipe(Effect.provide(TestClock.layer()))
    )
    expect(outcome).toMatchObject({ drained: false, aborted: 2, left: [{ kind: "cron:soci-mail" }] })
  })
})

describe("stopServing", () => {
  it("stops accepting, drains, then closes the remaining connections", async () => {
    const calls: string[] = []
    const server = {
      stop: async (force?: boolean) => {
        calls.push(force ? "close connections" : "stop accepting")
      },
    }
    const work = new WorkTracker()
    const done = deferred()
    void work.run("http", async () => {
      await done.promise
      calls.push("request finished")
    })
    const stopping = Effect.runPromise(stopServing(server, work, { drainMs: 1_000, abortGraceMs: 100, log }))
    await Promise.resolve()
    expect(calls).toEqual(["stop accepting"])
    done.resolve()
    expect(await stopping).toEqual({ drained: true, aborted: 0, left: [] })
    expect(calls).toEqual(["stop accepting", "request finished", "close connections"])
  })
})
