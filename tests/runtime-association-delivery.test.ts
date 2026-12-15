import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { describe, expect, it, vi } from "vitest"
import type { DB } from "@/db"
import { AssociationDelivery, AssociationDeliveryError, associationDeliveryJob } from "@/runtime/association-delivery"
import type { ProcessLog } from "@/runtime/lifecycle"
import { startProcessRuntime } from "@/runtime/runtime"
import { Database, RuntimeConfig } from "@/runtime/services"

function recorder() {
  const lines: { level: string; message: string; details: Record<string, unknown> }[] = []
  const at =
    (level: string) =>
    (details: object, message: string): void =>
      void lines.push({ level, message, details: details as Record<string, unknown> })
  const log: ProcessLog = { info: at("info"), warn: at("warn"), error: at("error") }
  return { log, lines }
}

const fakeDb = { name: "the process's drizzle handle" } as unknown as typeof DB
const mailer = { send: vi.fn(async () => ({})) }

function runtimeWith(associationDelivery: Layer.Layer<AssociationDelivery, unknown, never>, log: ProcessLog) {
  return startProcessRuntime({ db: fakeDb, log, mailer, associationDeliveryMode: "effect", associationDelivery })
}

describe("associationDeliveryJob", () => {
  it("runs today's path in legacy mode and logs what it throws", async () => {
    const { log, lines } = recorder()
    const legacy = vi.fn(async () => {
      throw new Error("graph down")
    })
    const runtime = vi.fn(() => null)
    await associationDeliveryJob({ mode: "legacy", legacy, runtime, log })(new AbortController().signal)
    expect(legacy).toHaveBeenCalledOnce()
    expect(runtime).not.toHaveBeenCalled()
    expect(lines).toMatchObject([{ level: "error", message: "[CRON] Association mail outbox" }])
  })

  it("claims nothing in paused mode", async () => {
    const { log, lines } = recorder()
    const legacy = vi.fn(async () => {})
    const runtime = vi.fn(() => null)
    await associationDeliveryJob({ mode: "paused", legacy, runtime, log })(new AbortController().signal)
    expect(legacy).not.toHaveBeenCalled()
    expect(runtime).not.toHaveBeenCalled()
    expect(lines).toEqual([])
  })

  it("drains through the runtime's service in effect mode and logs counts only", async () => {
    const { log, lines } = recorder()
    const outcomes = ["delivered", "retried", "skipped"] as const
    const process = await runtimeWith(
      AssociationDelivery.layerFake({ pending: () => 3, send: async (row) => outcomes[row] }),
      log
    )
    const legacy = vi.fn(async () => {})
    await associationDeliveryJob({ mode: "effect", legacy, runtime: () => process.associationDelivery, log })(
      new AbortController().signal
    )
    expect(legacy).not.toHaveBeenCalled()
    expect(lines).toEqual([
      {
        level: "info",
        message: "[CRON] association mail drained",
        details: { mode: "effect", claimed: 3, delivered: 1, retried: 1, failed: 0, skipped: 1, unknown: 0 },
      },
    ])
    await process.runtime.dispose()
  })

  it("logs a known failure by its code and a defect apart", async () => {
    const { log, lines } = recorder()
    const failing = Layer.succeed(
      AssociationDelivery,
      AssociationDelivery.of({ drain: () => Effect.fail(new AssociationDeliveryError({ code: "claim_failed" })) })
    )
    const process = await runtimeWith(failing, log)
    const job = associationDeliveryJob({
      mode: "effect",
      legacy: async () => {},
      runtime: () => process.associationDelivery,
      log,
    })
    await job(new AbortController().signal)
    expect(lines.at(-1)).toEqual({
      level: "error",
      message: "[CRON] association mail drain failed",
      details: { mode: "effect", code: "claim_failed" },
    })

    const dying = Layer.succeed(
      AssociationDelivery,
      AssociationDelivery.of({ drain: () => Effect.die(new TypeError("recipient alice@example.org is not a string")) })
    )
    const other = await runtimeWith(dying, log)
    await associationDeliveryJob({
      mode: "effect",
      legacy: async () => {},
      runtime: () => other.associationDelivery,
      log,
    })(new AbortController().signal)
    expect(lines.at(-1)).toMatchObject({
      level: "error",
      message: "[CRON] association mail drain defect",
      details: { error: { errorClass: "TypeError" } },
    })
    expect(JSON.stringify(lines)).not.toContain("alice@example.org")
    await process.runtime.dispose()
    await other.runtime.dispose()
  })

  it("interrupts a drain whose sender ignores the abort when shutdown aborts the job", async () => {
    const { log, lines } = recorder()
    const sends: AbortSignal[] = []
    const process = await runtimeWith(
      AssociationDelivery.layerFake({
        pending: () => 5,
        // A provider call that never answers and never looks at its signal.
        send: (_row, signal) => {
          sends.push(signal)
          return new Promise(() => {})
        },
      }),
      log
    )
    const shutdown = new AbortController()
    const job = associationDeliveryJob({
      mode: "effect",
      legacy: async () => {},
      runtime: () => process.associationDelivery,
      log,
    })(shutdown.signal)
    await vi.waitFor(() => expect(sends).toHaveLength(1))
    shutdown.abort()
    await job
    expect(sends).toHaveLength(1)
    expect(sends[0].aborted).toBe(true)
    expect(lines).toEqual([
      { level: "warn", message: "[CRON] association mail drain interrupted", details: { mode: "effect" } },
    ])
    await process.runtime.dispose()
  })

  it("lets disposing the runtime interrupt a drain still running", async () => {
    const { log } = recorder()
    let sent = 0
    const process = await runtimeWith(
      AssociationDelivery.layerFake({
        pending: () => 1,
        send: () => {
          sent++
          return new Promise(() => {})
        },
      }),
      log
    )
    const drain = process.associationDelivery?.runPromiseExit(AssociationDelivery.use((delivery) => delivery.drain()))
    await vi.waitFor(() => expect(sent).toBe(1))
    await process.runtime.dispose()
    expect((await drain)?._tag).toBe("Failure")
  })
})

describe("startProcessRuntime", () => {
  it("gives Effect code the process's own handles and builds no delivery outside effect mode", async () => {
    const { log } = recorder()
    const build = vi.fn()
    const layer = Layer.effect(
      AssociationDelivery,
      Effect.sync(() => {
        build()
        return AssociationDelivery.of({ drain: () => Effect.die("unused") })
      })
    )
    const legacy = await startProcessRuntime({
      db: fakeDb,
      log,
      mailer,
      associationDeliveryMode: "legacy",
      associationDelivery: layer,
    })
    expect(legacy.associationDelivery).toBeNull()
    expect(build).not.toHaveBeenCalled()
    expect(await legacy.runtime.runPromise(Database.useSync((db) => db))).toBe(fakeDb)
    expect(await legacy.runtime.runPromise(RuntimeConfig.useSync((config) => config))).toEqual({
      associationDeliveryMode: "legacy",
    })
    await legacy.runtime.dispose()
  })

  it("fails startup in effect mode until the live layer is wired, releasing what the layer acquired", async () => {
    const { log } = recorder()
    await expect(
      startProcessRuntime({
        db: fakeDb,
        log,
        mailer,
        associationDeliveryMode: "effect",
        associationDelivery: AssociationDelivery.layerUnavailable,
      })
    ).rejects.toMatchObject({ _tag: "AssociationDeliveryError", code: "live_layer_missing" })

    const released = vi.fn()
    const failingAfterAcquire = Layer.effect(
      AssociationDelivery,
      Effect.gen(function* () {
        yield* Effect.addFinalizer(() => Effect.sync(released))
        return yield* Effect.fail(new AssociationDeliveryError({ code: "provider_unreachable" }))
      })
    )
    await expect(
      startProcessRuntime({
        db: fakeDb,
        log,
        mailer,
        associationDeliveryMode: "effect",
        associationDelivery: failingAfterAcquire,
      })
    ).rejects.toMatchObject({ code: "provider_unreachable" })
    expect(released).toHaveBeenCalledOnce()
  })
})
