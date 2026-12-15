/**
 * The process lifecycle with fake resources, built as a production bundle by tests/runtime-bundle.test.ts and run as its
 * own process: real signals, a real Bun server, the real handlers for errors nobody handled. `SCENARIO` picks the case.
 * Every event is a JSON line on stdout.
 */
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { AssociationMailProvider } from "@/associations/delivery/provider"
import { AssociationMailRecipients } from "@/associations/delivery/recipients"
import { AssociationDelivery, associationDeliveryJob } from "@/runtime/association-delivery"
import { stopServing, trackedFetch } from "@/runtime/http"
import { launch, type ProcessHandle, type ProcessLog, resource } from "@/runtime/lifecycle"
import { installProcessHandlers } from "@/runtime/process"
import { startProcessRuntime } from "@/runtime/runtime"
import { WorkTracker } from "@/runtime/work"
import { memoryRepository } from "./fixtures/association-delivery-fakes"

const scenario = process.env.SCENARIO ?? "boot"
const number = (name: string, fallback: number) => Number(process.env[name] ?? fallback)
const print = (line: Record<string, unknown>) => console.log(JSON.stringify(line))
const log: ProcessLog = {
  info: (details, msg) => print({ level: "info", msg, ...details }),
  warn: (details, msg) => print({ level: "warn", msg, ...details }),
  error: (details, msg) => print({ level: "error", msg, ...details }),
}

const work = new WorkTracker()
let handle: ProcessHandle | undefined
const fake = (name: string) =>
  resource({
    name,
    acquire: () => name,
    release: async () => {
      await Bun.sleep(5)
      print({ event: "closed", resource: name })
    },
  })

const program = Effect.gen(function* () {
  yield* fake("db")
  yield* fake("redis")
  if (scenario === "startup-failure")
    yield* resource({
      name: "runtime",
      acquire: () => {
        throw new Error("connect ECONNREFUSED postgres://backend:hunter2@db:5432/backend")
      },
    })
  if (scenario === "forced")
    yield* resource({
      name: "stuck",
      acquire: () => "stuck",
      release: () => new Promise(() => {}),
      releaseTimeout: "1 hour",
    })

  // The real delivery service on an in-memory outbox with one due mail, behind a provider call that never answers and
  // ignores the abort.
  const outbox = memoryRepository()
  const delivery = Layer.effectDiscard(
    outbox.insert({ id: "00000000-0000-4000-8000-000000000001", to: "r1@example.org", subject: "s", text: "t" })
  ).pipe(
    Layer.provideMerge(
      AssociationDelivery.layerWithoutDependencies.pipe(
        Layer.provide(
          Layer.mergeAll(
            outbox.layer,
            Layer.succeed(AssociationMailRecipients, {
              check: (claim) => Effect.succeed({ _tag: "Deliver" as const, mail: claim.mail }),
            }),
            AssociationMailProvider.layer((_mail, signal) => {
              print({ event: "send started" })
              signal.addEventListener("abort", () => print({ event: "send signal aborted" }))
              return new Promise(() => {})
            })
          )
        )
      )
    )
  )
  const runtime = yield* resource({
    name: "effect runtime",
    acquire: () =>
      startProcessRuntime({
        db: {} as never,
        log,
        associationDeliveryMode: scenario === "hung-sender" ? "effect" : "legacy",
        associationDelivery: () => delivery,
      }),
    release: async (runtime) => {
      await runtime.runtime.dispose()
      print({ event: "closed", resource: "effect runtime", outbox: [...outbox.rows.values()].map((row) => row.state) })
    },
  })

  yield* resource({
    name: "http",
    acquire: () => {
      const server: Bun.Server<unknown> = Bun.serve({
        port: 0,
        fetch: trackedFetch(work, (req, signal) => route(req, signal), { untracked: () => false }),
      })
      print({ event: "listening", port: server.port })
      return server
    },
    releaseEffect: (server) =>
      stopServing(server, work, { drainMs: number("SHUTDOWN_DRAIN_MS", 5_000), abortGraceMs: 500, log }),
    releaseTimeout: "20 seconds",
  })

  if (scenario === "hung-sender") {
    const job = associationDeliveryJob({
      mode: "effect",
      legacy: async () => {},
      runtime: () => runtime.associationDelivery,
      log,
    })
    // What cron does on the minute.
    void work.run("cron:association-mail", job)
  }
})

async function route(req: Request, signal: AbortSignal): Promise<Response> {
  const url = new URL(req.url)
  switch (url.pathname) {
    case "/ready":
      return handle?.isReady() ? new Response("ready") : new Response("not ready", { status: 503 })
    case "/work":
      return Response.json({ size: work.size })
    case "/slow": {
      print({ event: "slow started" })
      const ms = Number(url.searchParams.get("ms") ?? 60_000)
      const outcome = await new Promise<string>((resolve) => {
        const timer = setTimeout(() => resolve("done"), ms)
        signal.addEventListener("abort", () => {
          clearTimeout(timer)
          resolve(`aborted:${(signal.reason as Error | undefined)?.name}`)
        })
      })
      print({ event: "slow finished", outcome })
      return new Response(outcome)
    }
    case "/crash":
      setTimeout(() => {
        throw new Error("token=SECRET123 leaked into a message")
      })
      return new Response("scheduled")
    case "/reject":
      void Promise.reject(
        url.searchParams.get("kind") === "abort"
          ? new DOMException("The operation was aborted", "AbortError")
          : new Error("lost promise with alice@example.org")
      )
      return new Response("scheduled")
    default:
      return new Response("not found", { status: 404 })
  }
}

handle = launch(program, {
  log,
  stopTimeoutMs: number("SHUTDOWN_TIMEOUT_MS", 15_000),
  readinessDelayMs: number("SHUTDOWN_READINESS_DELAY_MS", 0),
  openWork: () => work.open(),
})
installProcessHandlers(handle, {
  log,
  policy: {
    uncaughtException: process.env.UNCAUGHT_EXCEPTION_POLICY === "log" ? "log" : "exit",
    unhandledRejection: process.env.UNHANDLED_REJECTION_POLICY === "exit" ? "exit" : "log",
  },
  exit: (code) => {
    print({ event: "exit", code })
    process.exit(code)
  },
})
