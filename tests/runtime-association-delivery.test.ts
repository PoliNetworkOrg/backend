import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { RecipientDecision } from "@/associations/delivery/model"
import type { AssociationMailSender } from "@/associations/delivery/provider"
import type { QueuedMail } from "@/associations/mail-secret"
import type { DB } from "@/db"
import type { ProcessLog } from "@/runtime/lifecycle"
import { memoryRepository } from "./fixtures/association-delivery-fakes"

// The delivery service reads sealed mail with the process's key: its modules need a valid environment.
Object.assign(process.env, {
  NODE_ENV: "test",
  LOG_LEVEL: "silent",
  ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  DB_HOST: "localhost",
  DB_USER: "postgres",
  DB_PASS: "postgres",
  DB_NAME: "test",
})
const { AssociationDelivery, associationDeliveryJob } = await import("@/runtime/association-delivery")
const { AssociationMailProvider } = await import("@/associations/delivery/provider")
const { AssociationMailRecipients } = await import("@/associations/delivery/recipients")
const { emptyDrainResult } = await import("@/associations/delivery/model")
const { startProcessRuntime } = await import("@/runtime/runtime")
const { Database } = await import("@/runtime/services")
const telemetry = await import("@/telemetry")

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
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const queued = (n: number): QueuedMail => ({ id: uuid(n), to: `r${n}@example.org`, subject: "Prova", text: "Ciao" })

/**
 * The real `AssociationDelivery` (src/associations/delivery/service.ts) on an in-memory outbox, with the real provider
 * adapter around `sender`: what the cron job runs, but without PostgreSQL or Graph.
 */
function delivery(options: { sender: AssociationMailSender; skip?: (id: string) => boolean; rows: number }) {
  const repository = memoryRepository()
  const layer = Layer.effectDiscard(
    Effect.forEach(
      Array.from({ length: options.rows }, (_, n) => queued(n + 1)),
      (mail) => repository.insert(mail)
    )
  ).pipe(
    Layer.provideMerge(
      AssociationDelivery.layerWithoutDependencies.pipe(
        Layer.provide(
          Layer.mergeAll(
            repository.layer,
            Layer.succeed(AssociationMailRecipients, {
              check: (claim) =>
                Effect.succeed<RecipientDecision>(
                  options.skip?.(claim.id)
                    ? { _tag: "Skip", reason: "invitation" }
                    : { _tag: "Deliver", mail: claim.mail }
                ),
            }),
            AssociationMailProvider.layer(options.sender)
          )
        )
      )
    )
  )
  return { repository, layer }
}

function runtimeWith(layer: Layer.Layer<InstanceType<typeof AssociationDelivery>, unknown, never>, log: ProcessLog) {
  return startProcessRuntime({ db: fakeDb, log, associationDelivery: () => layer })
}

const neverQueue = () => Promise.resolve({ oldestDueMs: null, unknown: 0 })

afterEach(() => telemetry.shutdown())

describe("associationDeliveryJob", () => {
  it("drains through AssociationDelivery on the process runtime and logs counts only", async () => {
    const { log, lines } = recorder()
    const sent: string[] = []
    const { layer, repository } = delivery({
      rows: 3,
      skip: (id) => id === uuid(3),
      sender: async (mail) => {
        sent.push(mail.id)
        // A definite refusal for the second: retried later, never an unknown outcome.
        if (mail.id === uuid(2)) throw Object.assign(new Error("mailbox r2@example.org rejected"), { statusCode: 400 })
      },
    })
    const process = await runtimeWith(layer, log)
    await associationDeliveryJob({ runtime: () => process.associationDelivery, log })(new AbortController().signal)
    expect(sent).toEqual([uuid(1), uuid(2)])
    expect([...repository.rows.values()].map((row) => row.state)).toEqual(["delivered", "pending", "canceled"])
    expect(lines).toEqual([
      {
        level: "info",
        message: "[CRON] association mail drained",
        details: { ...emptyDrainResult, claimed: 3, delivered: 1, retried: 1, skipped: 1 },
      },
    ])
    expect(JSON.stringify(lines)).not.toContain("example.org")
    await process.runtime.dispose()
  })

  it("exports the queue's oldest due age and unknown outcomes at every run", async () => {
    const { config } = telemetry.loadTelemetryConfig({ METRICS_PORT: "1" })
    await telemetry.startTelemetry({ config, logger: recorder().log as never, processMetrics: false })
    const { log, lines } = recorder()
    const drained = vi.fn(() => Effect.succeed(emptyDrainResult))
    const process = await runtimeWith(AssociationDelivery.layerFake(drained), log)
    const queue = vi.fn(async () => ({ oldestDueMs: 90_000, unknown: 2 }))
    await associationDeliveryJob({ runtime: () => process.associationDelivery, queue, log })(
      new AbortController().signal
    )
    expect(queue).toHaveBeenCalledOnce()
    const rendered = telemetry.telemetryRegistry().render()
    expect(rendered).toContain('pn_job_oldest_age_seconds{queue="association_mail",release="unknown"} 90')
    expect(rendered).toContain('pn_delivery_unknown_outcomes{release="unknown"} 2')

    // A queue that cannot be read is logged, and the drain still runs.
    const failing = async () => {
      throw new Error("relation web_association_mail does not exist")
    }
    await associationDeliveryJob({ runtime: () => process.associationDelivery, queue: failing, log })(
      new AbortController().signal
    )
    expect(drained).toHaveBeenCalledTimes(2)
    expect(lines).toEqual([
      {
        level: "warn",
        message: "[CRON] association mail queue not measured",
        details: { error: { errorClass: "Error", frames: expect.any(Array) } },
      },
    ])
    await process.runtime.dispose()
  })

  it("logs a defect apart, without its message", async () => {
    const { log, lines } = recorder()
    const dying = AssociationDelivery.layerFake(() =>
      Effect.die(new TypeError("recipient alice@example.org is not a string"))
    )
    const process = await runtimeWith(dying, log)
    await associationDeliveryJob({ runtime: () => process.associationDelivery, queue: neverQueue, log })(
      new AbortController().signal
    )
    expect(lines.at(-1)).toMatchObject({
      level: "error",
      message: "[CRON] association mail drain defect",
      details: { error: { errorClass: "TypeError" } },
    })
    expect(JSON.stringify(lines)).not.toContain("alice@example.org")
    await process.runtime.dispose()
  })

  it("interrupts a drain whose sender ignores the abort, and the mail is set aside as unknown, never resent", async () => {
    const { log, lines } = recorder()
    const sends: AbortSignal[] = []
    const { layer, repository } = delivery({
      rows: 1,
      // A provider call that never answers and never looks at its signal.
      sender: (_mail, signal) => {
        sends.push(signal)
        return new Promise(() => {})
      },
    })
    const process = await runtimeWith(layer, log)
    const shutdown = new AbortController()
    const job = associationDeliveryJob({ runtime: () => process.associationDelivery, log })(shutdown.signal)
    await vi.waitFor(() => expect(sends).toHaveLength(1))
    shutdown.abort()
    await job
    expect(sends).toHaveLength(1)
    expect(sends[0].aborted).toBe(true)
    expect(repository.rows.get(uuid(1))?.state).toBe("unknown")
    // The service's own log lines reach the process log, with their annotations and without the mail.
    expect(lines).toEqual([
      {
        level: "warn",
        message: "Association mail outcome unknown",
        details: { mailId: uuid(1), attemptId: expect.any(String), attempts: 1 },
      },
      { level: "warn", message: "[CRON] association mail drain interrupted", details: {} },
    ])

    // The next run leaves the unknown outcome to an operator.
    await associationDeliveryJob({ runtime: () => process.associationDelivery, log })(new AbortController().signal)
    expect(sends).toHaveLength(1)
    expect(repository.rows.get(uuid(1))?.state).toBe("unknown")
    await process.runtime.dispose()
  })

  it("lets disposing the runtime interrupt a drain still running", async () => {
    const { log } = recorder()
    let sent = 0
    const { layer } = delivery({
      rows: 1,
      sender: () => {
        sent++
        return new Promise(() => {})
      },
    })
    const process = await runtimeWith(layer, log)
    const drain = process.associationDelivery.runPromiseExit(AssociationDelivery.use((service) => service.drain()))
    await vi.waitFor(() => expect(sent).toBe(1))
    await process.runtime.dispose()
    expect((await drain)._tag).toBe("Failure")
  })
})

describe("startProcessRuntime", () => {
  it("gives Effect code the process's own handles and the delivery service", async () => {
    const { log } = recorder()
    const load = vi.fn(() => AssociationDelivery.layerFake())
    const process = await startProcessRuntime({ db: fakeDb, log, associationDelivery: load })
    expect(load).toHaveBeenCalledOnce()
    expect(process.associationDelivery).toBe(process.runtime)
    expect(await process.runtime.runPromise(Database.useSync((db) => db))).toBe(fakeDb)
    expect(
      await process.associationDelivery.runPromise(AssociationDelivery.use((delivery) => delivery.drain()))
    ).toEqual(emptyDrainResult)
    await process.runtime.dispose()
  })

  it("fails startup when the delivery layer cannot be built, releasing what it acquired", async () => {
    const { log } = recorder()
    const released = vi.fn()
    const failingAfterAcquire = Layer.effect(
      AssociationDelivery,
      Effect.gen(function* () {
        yield* Effect.addFinalizer(() => Effect.sync(released))
        return yield* Effect.fail(new Error("provider unreachable"))
      })
    )
    await expect(runtimeWith(failingAfterAcquire, log)).rejects.toThrow("provider unreachable")
    expect(released).toHaveBeenCalledOnce()
  })

  it("writes Effect's log calls to the process log, with annotations and a cause reduced to its class", async () => {
    const { log, lines } = recorder()
    const process = await startProcessRuntime({
      db: fakeDb,
      log,
      associationDelivery: () => AssociationDelivery.layerFake(),
    })
    await process.runtime.runPromise(
      Effect.gen(function* () {
        yield* Effect.logInfo("claimed", 3).pipe(Effect.annotateLogs({ mailId: "m1" }))
        yield* Effect.logWarning("lease lost")
        // Only strings and numbers of a message are written: an object may carry what the mail carried.
        yield* Effect.logError("store failed", { to: "alice@example.org" }).pipe(Effect.annotateLogs({ code: "57P01" }))
        yield* Effect.logError("send failed", Cause.fail(new RangeError("token=hunter2")))
      })
    )
    expect(lines).toEqual([
      { level: "info", message: "claimed 3", details: { mailId: "m1" } },
      { level: "warn", message: "lease lost", details: {} },
      { level: "error", message: "store failed", details: { code: "57P01" } },
      {
        level: "error",
        message: "send failed",
        details: { error: { errorClass: "RangeError", frames: expect.any(Array) } },
      },
    ])
    expect(JSON.stringify(lines)).not.toMatch(/hunter2|example\.org/)
    await process.runtime.dispose()
  })
})
