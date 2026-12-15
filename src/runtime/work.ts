/** A piece of work the process waits for at shutdown: a request or a scheduled job. */
export type OpenWork = { readonly kind: string; readonly ageMs: number }

type Entry = { readonly kind: string; readonly startedAt: number; readonly controller: AbortController }

/** The reason given to work the process stopped waiting for. */
export class ShutdownAbort extends Error {
  override readonly name = "ShutdownAbort"
  constructor() {
    super("The process is shutting down")
  }
}

/**
 * The requests and scheduled jobs in progress. Shutdown waits for them, then aborts the signal of those still running:
 * each gets a signal that also aborts when its caller goes away (a disconnected client).
 */
export class WorkTracker {
  readonly #entries = new Set<Entry>()
  #idle: { readonly promise: Promise<void>; readonly resolve: () => void } | null = null
  #aborted: ShutdownAbort | null = null

  constructor(private readonly now: () => number = Date.now) {}

  get size() {
    return this.#entries.size
  }

  /** Runs `work`, counted until it settles, with a signal that aborts on `parent` or on {@link abortAll}. */
  async run<T>(kind: string, work: (signal: AbortSignal) => T | PromiseLike<T>, parent?: AbortSignal): Promise<T> {
    const done = this.start(kind, parent)
    try {
      return await work(done.signal)
    } finally {
      done.finish()
    }
  }

  /** Counts work that ends later than a call returns (a streamed response): call `finish` once when it ends. */
  start(kind: string, parent?: AbortSignal): { readonly signal: AbortSignal; readonly finish: () => void } {
    const controller = new AbortController()
    const entry: Entry = { kind, startedAt: this.now(), controller }
    const onAbort = () => controller.abort(parent?.reason)
    if (this.#aborted) controller.abort(this.#aborted)
    else if (parent?.aborted) onAbort()
    else parent?.addEventListener("abort", onAbort, { once: true })
    this.#entries.add(entry)
    let finished = false
    return {
      signal: controller.signal,
      finish: () => {
        if (finished) return
        finished = true
        parent?.removeEventListener("abort", onAbort)
        this.#entries.delete(entry)
        if (this.#entries.size === 0 && this.#idle) {
          this.#idle.resolve()
          this.#idle = null
        }
      },
    }
  }

  /** Resolves once nothing is running. */
  idle(): Promise<void> {
    if (this.#entries.size === 0) return Promise.resolve()
    if (!this.#idle) {
      let resolve = () => {}
      const promise = new Promise<void>((r) => {
        resolve = r
      })
      this.#idle = { promise, resolve }
    }
    return this.#idle.promise
  }

  /** What is running, oldest first, without identifiers or arguments. */
  open(): OpenWork[] {
    const now = this.now()
    return [...this.#entries]
      .sort((a, b) => a.startedAt - b.startedAt)
      .map((entry) => ({ kind: entry.kind, ageMs: Math.max(0, now - entry.startedAt) }))
  }

  /** Aborts every running signal, and those of work started from now on. Returns how many were running. */
  abortAll(): number {
    this.#aborted ??= new ShutdownAbort()
    for (const entry of this.#entries) entry.controller.abort(this.#aborted)
    return this.#entries.size
  }
}
