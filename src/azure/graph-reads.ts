/**
 * Microsoft Graph directory reads: bounded paging, throttling, deadlines and shared in-flight reads.
 *
 * Effect stays inside this module. Callers get plain Promises from {@link createGraphReads}; the Effect programs are
 * exported only for tests that drive them with `TestClock`.
 *
 * - Every GET takes one of `concurrency` permits, released while it waits to retry.
 * - Only GETs are retried here: on 429, 503 and 504, after the `Retry-After` the response gives (capped), otherwise
 *   with capped exponential backoff and jitter; on a network failure with backoff. Writes never pass through here.
 * - A read has a total deadline. On the deadline, or when every caller waiting for it gives up, its `AbortSignal`
 *   aborts the request in flight.
 * - Callers asking for the same listing while it is being read share that read; a listing read for display may be
 *   kept for `displayTtlMs`. Both end at the next write through this backend ({@link GraphReads.writeThrough}): a read
 *   started before a write is never shared with, or kept for, a caller who comes after it. Decisions (admitting,
 *   numbering) never use a kept listing nor join a read started before them.
 *
 * Every read uses the backend's one app-only Graph credential, after the tRPC policy of the procedure that asked for
 * it. A shared read is keyed by its full request (path, query and headers), so two callers share only a read either
 * would have made: a listing with other fields (such as licences) is another read.
 */
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Random from "effect/Random"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import * as Semaphore from "effect/Semaphore"
import type { ReadOptions } from "./types"

const GRAPH_ORIGIN = "https://graph.microsoft.com/"

/** One GET to Graph: resolves with the parsed body, or throws an error with `statusCode` and, if any, `headers`. */
export type GraphGet = (
  path: string,
  request: { headers: Readonly<Record<string, string>>; signal: AbortSignal }
) => Promise<unknown>

export type GraphReadPolicy = {
  /** GETs in flight at once, across every read. */
  concurrency: number
  /** Tries per GET, the first included. */
  maxAttempts: number
  baseDelayMs: number
  maxDelayMs: number
  /** A longer `Retry-After` is cut to this; the deadline still applies. */
  maxRetryAfterMs: number
  /** Total time for one read, all pages and retries included. */
  deadlineMs: number
  /** Pages one listing may span before it is refused. */
  maxPages: number
  /** How long a listing read for display may be reused, unless a write comes first. */
  displayTtlMs: number
}

export const DEFAULT_READ_POLICY: GraphReadPolicy = {
  concurrency: 4,
  maxAttempts: 4,
  baseDelayMs: 500,
  maxDelayMs: 8_000,
  maxRetryAfterMs: 20_000,
  deadlineMs: 30_000,
  maxPages: 50,
  displayTtlMs: 10_000,
}

/**
 * Graph answered with an error, or could not be reached, and retrying didn't help or wasn't allowed. Anything else a
 * GET throws (a bug, not Graph) also ends here, with no status, without being retried.
 */
export class GraphRequestFailed extends Schema.TaggedError<GraphRequestFailed>()("GraphRequestFailed", {
  operation: Schema.String,
  /** The last HTTP status, or null when no response came. */
  status: Schema.NullOr(Schema.Number),
  attempts: Schema.Number,
}) {
  override get message() {
    return `Microsoft Graph ${this.operation} failed with ${this.status ?? "no response"} after ${this.attempts} attempt(s)`
  }
  /** As the Graph client's errors have it, for callers that check it. */
  get statusCode() {
    return this.status ?? -1
  }
}

export class GraphDeadlineExceeded extends Schema.TaggedError<GraphDeadlineExceeded>()("GraphDeadlineExceeded", {
  operation: Schema.String,
  deadlineMs: Schema.Number,
}) {
  override get message() {
    return `Microsoft Graph ${this.operation} took longer than ${this.deadlineMs} ms`
  }
}

export class GraphPageLimitExceeded extends Schema.TaggedError<GraphPageLimitExceeded>()("GraphPageLimitExceeded", {
  operation: Schema.String,
  pages: Schema.Number,
}) {
  override get message() {
    return `Microsoft Graph ${this.operation} has more than ${this.pages} pages`
  }
}

export class GraphInvalidResponse extends Schema.TaggedError<GraphInvalidResponse>()("GraphInvalidResponse", {
  operation: Schema.String,
}) {
  override get message() {
    return `Microsoft Graph ${this.operation} answered with an unexpected body`
  }
}

export type GraphReadError = GraphRequestFailed | GraphDeadlineExceeded | GraphPageLimitExceeded | GraphInvalidResponse

const RETRY_STATUSES = new Set([429, 503, 504])

function statusOf(error: unknown): number | null {
  const status = (error as { statusCode?: unknown } | null)?.statusCode
  return typeof status === "number" && status > 0 ? status : null
}

/** No response came: the Graph client reports a failed `fetch` with status -1. An abort is not a failure to retry. */
function isNetworkFailure(error: unknown) {
  const { statusCode, name, code } = (error ?? {}) as { statusCode?: unknown; name?: unknown; code?: unknown }
  return statusCode === -1 && name !== "AbortError" && code !== "AbortError"
}

/** `Retry-After` in milliseconds, as seconds or an HTTP date; null when absent or unreadable. */
export function retryAfterMs(error: unknown, nowMs: number): number | null {
  const headers = (error as { headers?: unknown } | null)?.headers
  let raw: string | null | undefined
  if (headers && typeof (headers as Headers).get === "function") raw = (headers as Headers).get("retry-after")
  else if (headers && typeof headers === "object") {
    const record = headers as Record<string, unknown>
    const value = record["retry-after"] ?? record["Retry-After"]
    raw = typeof value === "string" ? value : undefined
  }
  if (!raw) return null
  const trimmed = raw.trim()
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000
  const at = Date.parse(trimmed)
  return Number.isNaN(at) ? null : Math.max(0, at - nowMs)
}

type Page = { value: unknown[]; "@odata.nextLink"?: unknown }

function isPage(body: unknown): body is Page {
  return typeof body === "object" && body !== null && Array.isArray((body as Page).value)
}

/** The Effect programs behind {@link createGraphReads}, for tests. */
export function makeGraphReadEffects(get: GraphGet, policy: GraphReadPolicy) {
  const permits = Semaphore.makeUnsafe(policy.concurrency)

  const send = (path: string, headers: Readonly<Record<string, string>>) =>
    Semaphore.withPermit(
      permits,
      Effect.tryPromise({ try: (signal) => get(path, { headers, signal }), catch: (cause) => cause })
    )

  /** How long to wait before try `attempt + 1`. */
  const delayFor = Effect.fn("GraphReads.delay")(function* (cause: unknown, status: number | null, attempt: number) {
    if (status === 429 || status === 503) {
      const after = retryAfterMs(cause, yield* Clock.currentTimeMillis)
      if (after !== null) return Math.min(after, policy.maxRetryAfterMs)
    }
    const ceiling = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (attempt - 1))
    // Equal jitter: at least half the backoff, so a burst of callers spreads out without retrying at once.
    return Math.round(ceiling / 2 + (yield* Random.next) * (ceiling / 2))
  })

  /** One GET, retried only as the module docs say: this is the only place reads retry. */
  const getWithRetry = Effect.fn("GraphReads.get")(function* (
    operation: string,
    path: string,
    headers: Readonly<Record<string, string>>
  ) {
    for (let attempt = 1; ; attempt++) {
      const result = yield* Effect.result(send(path, headers))
      if (Result.isSuccess(result)) return result.success
      const cause = result.failure
      const status = statusOf(cause)
      const retryable = status === null ? isNetworkFailure(cause) : RETRY_STATUSES.has(status)
      if (!retryable || attempt >= policy.maxAttempts)
        return yield* new GraphRequestFailed({ operation, status, attempts: attempt })
      yield* Effect.sleep(yield* delayFor(cause, status, attempt))
    }
  })

  const withDeadline = <A, E>(operation: string, effect: Effect.Effect<A, E>) =>
    Effect.timeoutOrElse(effect, {
      duration: policy.deadlineMs,
      orElse: () => Effect.fail(new GraphDeadlineExceeded({ operation, deadlineMs: policy.deadlineMs })),
    })

  /** Every page of a listing, one after the other as `@odata.nextLink` chains them, within one deadline. */
  const list = Effect.fn("GraphReads.list")(function* (
    operation: string,
    path: string,
    headers: Readonly<Record<string, string>> = {}
  ) {
    return yield* withDeadline(
      operation,
      Effect.gen(function* () {
        const items: unknown[] = []
        let next: string | undefined = path
        for (let pages = 0; next !== undefined; pages++) {
          if (pages >= policy.maxPages) return yield* new GraphPageLimitExceeded({ operation, pages: policy.maxPages })
          const body: unknown = yield* getWithRetry(operation, next, headers)
          if (!isPage(body)) return yield* new GraphInvalidResponse({ operation })
          items.push(...body.value)
          const link: unknown = body["@odata.nextLink"]
          // Follow only Graph's own links: the credential's token goes wherever the link points.
          if (link !== undefined && (typeof link !== "string" || !link.startsWith(GRAPH_ORIGIN)))
            return yield* new GraphInvalidResponse({ operation })
          next = link
        }
        return items
      })
    )
  })

  /** One object, or null when Graph says it doesn't exist. */
  const one = Effect.fn("GraphReads.one")(function* (
    operation: string,
    path: string,
    headers: Readonly<Record<string, string>> = {}
  ) {
    return yield* withDeadline(
      operation,
      getWithRetry(operation, path, headers).pipe(
        Effect.catchTag("GraphRequestFailed", (error) =>
          error.status === 404 ? Effect.succeed(null) : Effect.fail(error)
        )
      )
    )
  })

  /** How many objects a listing has, read as `@odata.count` with a single one of them. `path` asks for both. */
  const count = Effect.fn("GraphReads.count")(function* (
    operation: string,
    path: string,
    headers: Readonly<Record<string, string>> = {}
  ) {
    return yield* withDeadline(
      operation,
      Effect.gen(function* () {
        const body = yield* getWithRetry(operation, path, headers)
        const total = (body as { "@odata.count"?: unknown } | null)?.["@odata.count"]
        if (typeof total !== "number" || !Number.isSafeInteger(total) || total < 0)
          return yield* new GraphInvalidResponse({ operation })
        return total
      })
    )
  })

  return { list, one, count }
}

type Flight = {
  key: string
  generation: number
  startedAt: number
  promise: Promise<unknown>
  controller: AbortController
  waiters: number
  settled: boolean
}

export type GraphReads = ReturnType<typeof createGraphReads>

/**
 * Promise-returning reads over `get`. One per process: shared reads and kept listings live here.
 * `now` only times kept listings; Effect's clock times retries and deadlines.
 */
export function createGraphReads(
  get: GraphGet,
  options: { policy?: Partial<GraphReadPolicy>; now?: () => number } = {}
) {
  const policy = { ...DEFAULT_READ_POLICY, ...options.policy }
  const now = options.now ?? Date.now
  const effects = makeGraphReadEffects(get, policy)
  const inFlight = new Map<string, Flight>()
  const kept = new Map<string, { generation: number; startedAt: number; value: unknown }>()
  /** Bumped by every write: reads from an older generation are neither joined nor kept. */
  let generation = 0

  function start(key: string, effect: Effect.Effect<unknown, GraphReadError>, keep: boolean): Flight {
    const controller = new AbortController()
    const flight: Flight = {
      key,
      generation,
      startedAt: now(),
      controller,
      waiters: 0,
      settled: false,
      promise: Promise.resolve(),
    }
    flight.promise = Effect.runPromise(effect, { signal: controller.signal }).then(
      (value) => {
        flight.settled = true
        if (inFlight.get(key) === flight) inFlight.delete(key)
        // A write since the read started makes it stale: don't keep it. Nor over a listing that started later.
        const newer = kept.get(key)
        if (keep && flight.generation === generation && !(newer && newer.startedAt > flight.startedAt))
          kept.set(key, { generation, startedAt: flight.startedAt, value })
        return value
      },
      (error) => {
        flight.settled = true
        if (inFlight.get(key) === flight) inFlight.delete(key)
        throw error
      }
    )
    inFlight.set(key, flight)
    return flight
  }

  /** Waits for `flight` until it settles or `signal` aborts; the last waiter to leave cancels the read. */
  function join<A>(flight: Flight, signal: AbortSignal | undefined): Promise<A> {
    flight.waiters++
    return new Promise<A>((resolve, reject) => {
      let left = false
      const leave = () => {
        if (left) return false
        left = true
        flight.waiters--
        signal?.removeEventListener("abort", onAbort)
        return true
      }
      const onAbort = () => {
        if (!leave()) return
        if (flight.waiters === 0 && !flight.settled) {
          if (inFlight.get(flight.key) === flight) inFlight.delete(flight.key)
          flight.controller.abort()
        }
        reject(signal?.reason ?? new DOMException("The read was cancelled", "AbortError"))
      }
      // Handled before a signal that already aborted cancels the read: its rejection must not go unhandled.
      flight.promise.then(
        (value) => {
          // Each caller gets its own copy: one caller changing its result can't change another's.
          if (leave()) resolve(structuredClone(value) as A)
        },
        (error) => {
          if (leave()) reject(error)
        }
      )
      if (signal?.aborted) return onAbort()
      signal?.addEventListener("abort", onAbort, { once: true })
    })
  }

  function read<A>(
    key: string,
    effect: Effect.Effect<A, GraphReadError>,
    options: ReadOptions & { keep: boolean }
  ): Promise<A> {
    if ((options.freshness ?? "decision") === "display") {
      const hit = kept.get(key)
      if (hit && hit.generation === generation && now() - hit.startedAt < policy.displayTtlMs)
        return Promise.resolve(structuredClone(hit.value) as A)
      if (hit) kept.delete(key)
      const flight = inFlight.get(key)
      if (flight && flight.generation === generation) return join<A>(flight, options.signal)
    }
    return join<A>(start(key, effect, options.keep), options.signal)
  }

  function invalidate() {
    generation++
    kept.clear()
  }

  return {
    policy,
    /** Every page of a listing. */
    list(operation: string, path: string, headers: Record<string, string> = {}, options: ReadOptions = {}) {
      const key = JSON.stringify(["list", path, headers])
      return read<unknown[]>(key, effects.list(operation, path, headers), { ...options, keep: true })
    },
    /** The size of a listing, for display: see `count` above. Shared and kept as a listing is. */
    count(operation: string, path: string, headers: Record<string, string> = {}, options: ReadOptions = {}) {
      const key = JSON.stringify(["count", path, headers])
      return read<number>(key, effects.count(operation, path, headers), { ...options, keep: true })
    },
    /** One object, or null when it doesn't exist. Always read anew, and never kept. */
    one(operation: string, path: string, headers: Record<string, string> = {}, options: { signal?: AbortSignal } = {}) {
      const key = JSON.stringify(["one", path, headers])
      return read<unknown>(key, effects.one(operation, path, headers), {
        signal: options.signal,
        freshness: "decision",
        keep: false,
      })
    },
    /**
     * Runs a Graph write. Reads started before it ends are not shared with later callers nor kept: the generation
     * moves both before the write (reads after it must not join older ones) and after it (a read that started during
     * the write may have seen the state before it).
     */
    async writeThrough<T>(write: () => Promise<T>): Promise<T> {
      invalidate()
      try {
        return await write()
      } finally {
        invalidate()
      }
    },
    invalidate,
  }
}
