import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as TestClock from "effect/testing/TestClock"
import { describe, expect, it, vi } from "vitest"
import {
  createGraphReads,
  DEFAULT_READ_POLICY,
  GraphDeadlineExceeded,
  type GraphGet,
  GraphInvalidResponse,
  GraphPageLimitExceeded,
  type GraphReadPolicy,
  GraphRequestFailed,
  makeGraphReadEffects,
} from "@/azure/graph-reads"

type Answer = unknown | { fail: { statusCode: number; headers?: Record<string, string> } } | "hang"

/** A fake Graph transport: answers GETs in order, records each one with its signal. */
function transport(answers: Answer[] = []) {
  const calls: { path: string; headers: Readonly<Record<string, string>>; signal: AbortSignal }[] = []
  const pending: Array<{ resolve: (v: unknown) => void; reject: (e: unknown) => void }> = []
  let inFlight = 0
  let maxInFlight = 0
  const get: GraphGet = (path, { headers, signal }) => {
    calls.push({ path, headers, signal })
    const answer = answers.length ? answers.shift() : "deferred"
    if (answer && typeof answer === "object" && "fail" in answer) {
      const { statusCode, headers: responseHeaders = {} } = (
        answer as { fail: { statusCode: number; headers?: Record<string, string> } }
      ).fail
      return Promise.reject(
        Object.assign(new Error("Graph error"), { statusCode, headers: new Headers(responseHeaders) })
      )
    }
    if (answer === "hang" || answer === "deferred") {
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      return new Promise((resolve, reject) => {
        const done = () => inFlight--
        signal.addEventListener("abort", () => {
          done()
          reject(Object.assign(new Error("aborted"), { name: "AbortError", statusCode: -1 }))
        })
        if (answer === "deferred")
          pending.push({
            resolve: (v) => {
              done()
              resolve(v)
            },
            reject: (e) => {
              done()
              reject(e)
            },
          })
      })
    }
    return Promise.resolve(answer)
  }
  return {
    get,
    calls,
    pending,
    maxInFlight: () => maxInFlight,
  }
}

const policy = (overrides: Partial<GraphReadPolicy> = {}): GraphReadPolicy => ({ ...DEFAULT_READ_POLICY, ...overrides })

/** Runs with the test clock: time only moves with `TestClock.adjust`. */
const runTest = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect.pipe(Effect.provide(TestClock.layer())))

/** Lets promises settle, so a fiber waiting on the transport reaches its next sleep. */
const settle = Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 0)))

const page = (ids: string[], next?: string) => ({
  value: ids.map((id) => ({ id })),
  ...(next ? { "@odata.nextLink": next } : {}),
})

describe("Graph reads: throttling and retries", () => {
  it("waits as long as a 429's Retry-After says before trying again", () =>
    runTest(
      Effect.gen(function* () {
        const fake = transport([{ fail: { statusCode: 429, headers: { "Retry-After": "7" } } }, { id: "u1" }])
        const { one } = makeGraphReadEffects(fake.get, policy())
        const fiber = yield* Effect.forkChild(one("users.get", "/users/u1"))
        yield* settle
        yield* TestClock.adjust(6_999)
        yield* settle
        expect(fake.calls).toHaveLength(1)
        yield* TestClock.adjust(1)
        yield* settle
        expect(yield* Fiber.join(fiber)).toEqual({ id: "u1" })
        expect(fake.calls).toHaveLength(2)
      })
    ))

  it("reads Retry-After as an HTTP date on a 503, and caps a long one", () =>
    runTest(
      Effect.gen(function* () {
        // The test clock starts at the epoch: this date is 3 s after it.
        const fake = transport([
          { fail: { statusCode: 503, headers: { "Retry-After": new Date(3_000).toUTCString() } } },
          { fail: { statusCode: 429, headers: { "Retry-After": "3600" } } },
          { id: "u1" },
        ])
        const { one } = makeGraphReadEffects(fake.get, policy({ maxRetryAfterMs: 5_000 }))
        const fiber = yield* Effect.forkChild(one("users.get", "/users/u1"))
        yield* settle
        yield* TestClock.adjust(3_000)
        yield* settle
        expect(fake.calls).toHaveLength(2)
        yield* TestClock.adjust(4_999)
        yield* settle
        expect(fake.calls).toHaveLength(2)
        yield* TestClock.adjust(1)
        yield* settle
        expect(yield* Fiber.join(fiber)).toEqual({ id: "u1" })
      })
    ))

  it("backs off exponentially, with jitter, on a 504 or a lost connection", () =>
    runTest(
      Effect.gen(function* () {
        const fake = transport([{ fail: { statusCode: 504 } }, { fail: { statusCode: -1 } }, { id: "u1" }])
        const { one } = makeGraphReadEffects(fake.get, policy({ baseDelayMs: 1_000 }))
        const fiber = yield* Effect.forkChild(one("users.get", "/users/u1"))
        yield* settle
        // First wait: between half and all of 1 s.
        yield* TestClock.adjust(499)
        yield* settle
        expect(fake.calls).toHaveLength(1)
        yield* TestClock.adjust(501)
        yield* settle
        expect(fake.calls).toHaveLength(2)
        // Second wait: between 1 and 2 s after the second try, made between 0.5 and 1 s.
        yield* TestClock.adjust(499)
        yield* settle
        expect(fake.calls).toHaveLength(2)
        yield* TestClock.adjust(1_501)
        yield* settle
        expect(yield* Fiber.join(fiber)).toEqual({ id: "u1" })
        expect(fake.calls).toHaveLength(3)
      })
    ))

  it("gives up after the last attempt, with only bounded details in the error", () =>
    runTest(
      Effect.gen(function* () {
        const throttled = { fail: { statusCode: 429, headers: { "Retry-After": "1" } } }
        const fake = transport([throttled, throttled, throttled, throttled])
        const { one } = makeGraphReadEffects(fake.get, policy({ maxAttempts: 4 }))
        const fiber = yield* Effect.forkChild(Effect.flip(one("users.get", "/users/u1")))
        for (let i = 0; i < 4; i++) {
          yield* settle
          yield* TestClock.adjust(1_000)
        }
        const error = yield* Fiber.join(fiber)
        expect(error).toBeInstanceOf(GraphRequestFailed)
        expect({ ...error }).toEqual({ _tag: "GraphRequestFailed", operation: "users.get", status: 429, attempts: 4 })
        expect(fake.calls).toHaveLength(4)
      })
    ))

  it("doesn't retry other errors, nor anything that isn't a Graph response", () =>
    runTest(
      Effect.gen(function* () {
        const fake = transport([{ fail: { statusCode: 403 } }])
        const { one } = makeGraphReadEffects(fake.get, policy())
        const error = yield* Effect.flip(one("users.get", "/users/u1"))
        expect(error).toMatchObject({ _tag: "GraphRequestFailed", status: 403, attempts: 1 })

        const broken = makeGraphReadEffects(() => Promise.reject(new TypeError("bug")), policy())
        expect(yield* Effect.flip(broken.one("users.get", "/users/u1"))).toMatchObject({ status: null, attempts: 1 })
      })
    ))

  it("answers null for an object Graph doesn't have", () =>
    runTest(
      Effect.gen(function* () {
        const fake = transport([{ fail: { statusCode: 404 } }])
        const { one } = makeGraphReadEffects(fake.get, policy())
        expect(yield* one("users.get", "/users/gone")).toBeNull()
        expect(fake.calls).toHaveLength(1)
      })
    ))
})

describe("Graph reads: deadlines, cancellation and limits", () => {
  it("stops a read at its deadline and aborts the request in flight", () =>
    runTest(
      Effect.gen(function* () {
        const fake = transport(["hang"])
        const { list } = makeGraphReadEffects(fake.get, policy({ deadlineMs: 30_000 }))
        const fiber = yield* Effect.forkChild(Effect.flip(list("soci.members", "/groups/soci/members")))
        // Not `settle`: on a slow machine its timer can fire before the forked fiber has started.
        yield* Effect.promise(() => vi.waitFor(() => expect(fake.calls).toHaveLength(1)))
        expect(fake.calls[0].signal.aborted).toBe(false)
        yield* TestClock.adjust(30_000)
        const error = yield* Fiber.join(fiber)
        expect(error).toBeInstanceOf(GraphDeadlineExceeded)
        expect(fake.calls[0].signal.aborted).toBe(true)
      })
    ))

  it("counts the waits between retries towards the deadline", () =>
    runTest(
      Effect.gen(function* () {
        const throttled = { fail: { statusCode: 429, headers: { "Retry-After": "20" } } }
        const fake = transport([throttled, throttled, { id: "u1" }])
        const { one } = makeGraphReadEffects(fake.get, policy({ deadlineMs: 30_000 }))
        const fiber = yield* Effect.forkChild(Effect.flip(one("users.get", "/users/u1")))
        yield* settle
        yield* TestClock.adjust(20_000)
        yield* settle
        yield* TestClock.adjust(10_000)
        expect(yield* Fiber.join(fiber)).toBeInstanceOf(GraphDeadlineExceeded)
        expect(fake.calls).toHaveLength(2)
      })
    ))

  it("follows nextLink page by page, sending the headers on every page", () =>
    runTest(
      Effect.gen(function* () {
        const fake = transport([
          page(["a", "b"], "https://graph.microsoft.com/v1.0/users?$skiptoken=2"),
          page(["c"], "https://graph.microsoft.com/v1.0/users?$skiptoken=3"),
          page(["d"]),
        ])
        const { list } = makeGraphReadEffects(fake.get, policy())
        const items = yield* list("users.polinetwork", "/users?$top=2", { ConsistencyLevel: "eventual" })
        expect(items).toEqual([{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }])
        expect(fake.calls.map((c) => c.headers.ConsistencyLevel)).toEqual(["eventual", "eventual", "eventual"])
      })
    ))

  it("refuses a listing longer than the page limit, and links outside Graph", () =>
    runTest(
      Effect.gen(function* () {
        const endless = transport(Array.from({ length: 5 }, () => page(["x"], "https://graph.microsoft.com/v1.0/next")))
        const limited = makeGraphReadEffects(endless.get, policy({ maxPages: 3 }))
        expect(yield* Effect.flip(limited.list("users.polinetwork", "/users"))).toBeInstanceOf(GraphPageLimitExceeded)
        expect(endless.calls).toHaveLength(3)

        const elsewhere = transport([page(["x"], "https://attacker.example/steal")])
        const reads = makeGraphReadEffects(elsewhere.get, policy())
        expect(yield* Effect.flip(reads.list("users.polinetwork", "/users"))).toBeInstanceOf(GraphInvalidResponse)
        expect(elsewhere.calls).toHaveLength(1)

        const notAPage = makeGraphReadEffects(transport([{ items: [] }]).get, policy())
        expect(yield* Effect.flip(notAPage.list("users.polinetwork", "/users"))).toBeInstanceOf(GraphInvalidResponse)
      })
    ))

  it("keeps at most `concurrency` requests in flight", async () => {
    const fake = transport()
    const reads = createGraphReads(fake.get, { policy: { concurrency: 2 } })
    const all = Promise.all(["a", "b", "c", "d", "e"].map((id) => reads.one("users.get", `/users/${id}`)))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(fake.calls).toHaveLength(2)
    while (fake.calls.length < 5 || fake.pending.length) {
      fake.pending.shift()?.resolve({ id: "x" })
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    await all
    expect(fake.maxInFlight()).toBe(2)
  })
})

describe("Graph reads: shared reads, kept listings and writes", () => {
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

  it("shares one listing among overlapping display callers, each with its own copy", async () => {
    const fake = transport()
    const reads = createGraphReads(fake.get)
    const callers = [1, 2, 3].map(() => reads.list("soci.members", "/soci", {}, { freshness: "display" }))
    await tick()
    expect(fake.calls).toHaveLength(1)
    fake.pending[0].resolve(page(["a"]))
    const [first, second, third] = await Promise.all(callers)
    ;(first[0] as { id: string }).id = "changed by one caller"
    expect(second).toEqual([{ id: "a" }])
    expect(third).toEqual([{ id: "a" }])
  })

  it("shares only the same request: other fields or headers are another read", async () => {
    const fake = transport([page(["a"]), page(["b"]), page(["c"])])
    const reads = createGraphReads(fake.get)
    await Promise.all([
      reads.list("soci.members", "/soci?$select=id", {}, { freshness: "display" }),
      reads.list("users.polinetwork", "/soci?$select=id,assignedLicenses", {}, { freshness: "display" }),
      reads.list("soci.members", "/soci?$select=id", { ConsistencyLevel: "eventual" }, { freshness: "display" }),
    ])
    expect(fake.calls).toHaveLength(3)
  })

  it("keeps a display listing for the TTL, and never serves it to a decision", async () => {
    let now = 0
    const fake = transport([page(["a"]), page(["b"]), page(["c"])])
    const reads = createGraphReads(fake.get, { now: () => now, policy: { displayTtlMs: 10_000 } })
    const display = () => reads.list("soci.members", "/soci", {}, { freshness: "display" })
    expect(await display()).toEqual([{ id: "a" }])
    now = 9_999
    expect(await display()).toEqual([{ id: "a" }])
    expect(fake.calls).toHaveLength(1)
    // A decision reads anew, and what it read is the freshest listing for display too.
    expect(await reads.list("soci.members", "/soci", {}, { freshness: "decision" })).toEqual([{ id: "b" }])
    expect(await display()).toEqual([{ id: "b" }])
    now = 9_999 + 10_000
    expect(await display()).toEqual([{ id: "c" }])
    expect(fake.calls).toHaveLength(3)
  })

  it("doesn't let a decision join a read that started before it", async () => {
    const fake = transport()
    const reads = createGraphReads(fake.get)
    const display = reads.list("soci.members", "/soci", {}, { freshness: "display" })
    await tick()
    const decision = reads.list("soci.members", "/soci", {}, { freshness: "decision" })
    await tick()
    expect(fake.calls).toHaveLength(2)
    fake.pending[0].resolve(page(["old"]))
    fake.pending[1].resolve(page(["new"]))
    expect(await display).toEqual([{ id: "old" }])
    expect(await decision).toEqual([{ id: "new" }])
  })

  it("doesn't keep, or share after a write, a read that started before the write", async () => {
    const fake = transport()
    const reads = createGraphReads(fake.get)
    const display = () => reads.list("soci.members", "/soci", {}, { freshness: "display" })

    const before = display()
    await tick()
    let finishWrite = () => {}
    const write = reads.writeThrough(
      () =>
        new Promise<void>((resolve) => {
          finishWrite = resolve
        })
    )
    // During the write: a new read, not the one from before it.
    const during = display()
    await tick()
    expect(fake.calls).toHaveLength(2)
    finishWrite()
    await write
    // The read from before the write completes only now, with the state before it.
    fake.pending[0].resolve(page(["before the write"]))
    expect(await before).toEqual([{ id: "before the write" }])
    fake.pending[1].resolve(page(["during the write"]))
    expect(await during).toEqual([{ id: "during the write" }])

    // Neither is kept: the next display reads again and sees the write.
    const after = display()
    await tick()
    expect(fake.calls).toHaveLength(3)
    fake.pending[2].resolve(page(["after the write"]))
    expect(await after).toEqual([{ id: "after the write" }])
    expect(await display()).toEqual([{ id: "after the write" }])
    expect(fake.calls).toHaveLength(3)
  })

  it("ends kept listings even when the write fails", async () => {
    const fake = transport([page(["a"]), page(["b"])])
    const reads = createGraphReads(fake.get)
    const display = () => reads.list("soci.members", "/soci", {}, { freshness: "display" })
    await display()
    await expect(reads.writeThrough(() => Promise.reject(new Error("refused")))).rejects.toThrow("refused")
    expect(await display()).toEqual([{ id: "b" }])
  })

  it("cancels a shared read only when every caller has given up", async () => {
    const fake = transport()
    const reads = createGraphReads(fake.get)
    const first = new AbortController()
    const second = new AbortController()
    const a = reads.list("soci.members", "/soci", {}, { freshness: "display", signal: first.signal })
    const b = reads.list("soci.members", "/soci", {}, { freshness: "display", signal: second.signal })
    await tick()
    first.abort()
    await expect(a).rejects.toThrow()
    expect(fake.calls[0].signal.aborted).toBe(false)
    second.abort()
    await expect(b).rejects.toThrow()
    await tick()
    expect(fake.calls[0].signal.aborted).toBe(true)
    // A later caller starts over rather than joining the cancelled read.
    const c = reads.list("soci.members", "/soci", {}, { freshness: "display" })
    await tick()
    expect(fake.calls).toHaveLength(2)
    fake.pending[1].resolve(page(["a"]))
    expect(await c).toEqual([{ id: "a" }])
  })

  it("rejects a caller whose signal had already aborted, and leaves no cancelled read unhandled", async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => void unhandled.push(reason)
    process.on("unhandledRejection", onUnhandled)
    try {
      const fake = transport()
      const reads = createGraphReads(fake.get)
      const signal = AbortSignal.abort()
      await expect(reads.one("soci.member", "/soci/a", {}, { signal })).rejects.toThrow()
      await expect(reads.list("soci.members", "/soci", {}, { freshness: "display", signal })).rejects.toThrow()
      for (let i = 0; i < 5; i++) await tick()
      expect(unhandled).toEqual([])
    } finally {
      process.off("unhandledRejection", onUnhandled)
    }
  })

  it("rejects every caller of a failed read, and keeps nothing", async () => {
    const fake = transport([{ fail: { statusCode: 403 } }, page(["a"])])
    const reads = createGraphReads(fake.get)
    const display = () => reads.list("soci.members", "/soci", {}, { freshness: "display" })
    const results = await Promise.allSettled([display(), display()])
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"])
    expect(fake.calls).toHaveLength(1)
    expect(await display()).toEqual([{ id: "a" }])
  })
})
