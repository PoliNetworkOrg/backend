/**
 * Readiness: whether this process should receive traffic. It is not ready until startup finishes, stops being ready as
 * soon as it starts draining, and checks its critical dependencies (each with a deadline, results cached briefly so
 * probes cannot pile load onto a slow database). Liveness stays a constant answer: restarting a process whose
 * database is down does not bring the database back.
 *
 * With a single replica, a failing readiness check removes the only endpoint. Register only dependencies without which
 * no call can succeed (the database), not ones a fallback covers (the access snapshot keeps its last good copy).
 */

export type CheckResult = { name: string; ok: boolean; durationMs: number; error?: "timeout" | "failed" }

export type ReadinessState = {
  status: "starting" | "ready" | "draining" | "unavailable"
  checks: CheckResult[]
}

type Check = { name: string; run: () => unknown; timeoutMs: number }

export type ReadinessPhase = "starting" | "started" | "draining"

export function createReadiness(options: { cacheMs?: number; now?: () => number } = {}) {
  const cacheMs = options.cacheMs ?? 2000
  const now = options.now ?? (() => performance.now())
  const checks = new Map<string, Check>()
  let marked: ReadinessPhase = "starting"
  // The process lifecycle (src/runtime/lifecycle.ts), when one owns the phase: readiness then reads it instead of marks.
  let lifecycle: (() => ReadinessPhase) | undefined
  const currentPhase = () => lifecycle?.() ?? marked
  let cached: { at: number; results: CheckResult[] } | undefined
  let running: Promise<CheckResult[]> | undefined

  async function runOne(check: Check): Promise<CheckResult> {
    const start = now()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const outcome = await Promise.race([
        Promise.resolve()
          .then(check.run)
          .then(
            (value) => (value === false ? "failed" : "ok"),
            () => "failed" as const
          ),
        new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), check.timeoutMs)
        }),
      ])
      return outcome === "ok"
        ? { name: check.name, ok: true, durationMs: now() - start }
        : { name: check.name, ok: false, durationMs: now() - start, error: outcome }
    } finally {
      clearTimeout(timer)
    }
  }

  async function results(): Promise<CheckResult[]> {
    if (cached && now() - cached.at < cacheMs) return cached.results
    running ??= Promise.all([...checks.values()].map(runOne)).finally(() => {
      running = undefined
    })
    const fresh = await running
    cached = { at: now(), results: fresh }
    return fresh
  }

  return {
    /** A dependency every call needs. `run` resolves (not `false`) when usable; rejects or times out otherwise. */
    register(name: string, run: () => unknown, timeoutMs = 1000) {
      checks.set(name, { name, run, timeoutMs })
      cached = undefined
    },
    markStarted() {
      if (marked === "starting") marked = "started"
    },
    /** Called first on shutdown: the load balancer stops sending new requests while in-flight ones finish. */
    markDraining() {
      marked = "draining"
    },
    /**
     * Takes the phase from the process lifecycle instead of `markStarted`/`markDraining`, so that the server keeps one
     * source of truth for "started and not stopping". Returns the function that hands the phase back to the marks.
     */
    follow(source: () => ReadinessPhase) {
      lifecycle = source
      return () => {
        if (lifecycle === source) lifecycle = undefined
      }
    },
    get phase(): ReadinessPhase {
      return currentPhase()
    },
    /** The latest check results (refreshed by each probe), for metrics; empty before the first probe. */
    get lastChecks(): CheckResult[] {
      return cached?.results ?? []
    },
    async state(): Promise<ReadinessState> {
      const phase = currentPhase()
      if (phase === "starting") return { status: "starting", checks: [] }
      if (phase === "draining") return { status: "draining", checks: [] }
      const checked = await results()
      return { status: checked.every((c) => c.ok) ? "ready" : "unavailable", checks: checked }
    },
  }
}

export type Readiness = ReturnType<typeof createReadiness>

/** `GET /readyz`: 200 when ready, 503 otherwise, with the phase and check names (no error details). */
export async function readinessResponse(readiness: Readiness): Promise<Response> {
  const state = await readiness.state()
  const body = {
    status: state.status,
    checks: state.checks.map((c) => ({ name: c.name, ok: c.ok, ...(c.error ? { error: c.error } : {}) })),
  }
  return Response.json(body, {
    status: state.status === "ready" ? 200 : 503,
    headers: { "cache-control": "no-store" },
  })
}
