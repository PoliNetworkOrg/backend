import * as Deferred from "effect/Deferred"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as References from "effect/References"
import * as TestClock from "effect/testing/TestClock"
import { describe, expect, it } from "vitest"
import { AssociationRecipientCheckError } from "@/associations/delivery/errors"
import { type Claim, emptyDrainResult, type RecipientDecision } from "@/associations/delivery/model"
import type { AssociationMailSender } from "@/associations/delivery/provider"
import type { QueuedMail } from "@/associations/mail-secret"
import type { Mail } from "@/associations/service"
import { memoryRepository, storeError } from "./fixtures/association-delivery-fakes"

Object.assign(process.env, {
  NODE_ENV: "test",
  LOG_LEVEL: "silent",
  ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  DB_HOST: "localhost",
  DB_USER: "postgres",
  DB_PASS: "postgres",
  DB_NAME: "test",
})
const { AssociationDelivery } = await import("@/associations/delivery/service")
const { AssociationMailProvider } = await import("@/associations/delivery/provider")
const { AssociationMailRecipients } = await import("@/associations/delivery/recipients")
type CheckError = AssociationRecipientCheckError

const START = Date.parse("2026-12-15T10:00:00Z")
const MINUTE = 60_000
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const queued = (n: number, extra: Partial<QueuedMail> = {}): QueuedMail => ({
  id: uuid(n),
  to: `r${n}@example.org`,
  subject: "Prova",
  text: "Ciao",
  ...extra,
})

type Check = (claim: Claim) => Effect.Effect<RecipientDecision, CheckError>
const deliver: Check = (claim) => Effect.succeed({ _tag: "Deliver", mail: claim.mail })

/** The service on an in-memory table, with a fake check and a sender behind the real provider adapter. */
function harness(options: { sender?: AssociationMailSender; check?: Check } = {}) {
  const repository = memoryRepository()
  const sent: Mail[] = []
  const sender: AssociationMailSender = options.sender ?? (async (mail) => void sent.push(mail))
  const layer = AssociationDelivery.layerWithoutDependencies.pipe(
    Layer.provide(
      Layer.mergeAll(
        repository.layer,
        Layer.succeed(AssociationMailRecipients, { check: options.check ?? deliver }),
        AssociationMailProvider.layer(sender)
      )
    )
  )
  return { repository, sent, layer, row: (n: number) => repository.rows.get(uuid(n)) }
}
type Harness = ReturnType<typeof harness>

const drain = Effect.gen(function* () {
  return yield* (yield* AssociationDelivery).drain()
})
/** Runs `program` on virtual time from START, with the service built for the run and released after it. */
type Delivery = import("@/associations/delivery/service").AssociationDelivery
const run = <A, E>(h: Harness, program: Effect.Effect<A, E, Delivery>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(START)
      return yield* program
    }).pipe(
      Effect.provide(h.layer),
      Effect.provide(TestClock.layer()),
      Effect.provideService(References.MinimumLogLevel, "None")
    )
  )
/** Lets promise callbacks (a sender's answer) run. */
const ticks = Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 5)))
/** A sender that waits until released; `calls` holds each call's mail and signal. */
function heldSender() {
  const calls: { mail: Mail; signal: AbortSignal; settle: (error?: unknown) => void }[] = []
  const sender: AssociationMailSender = (mail, signal) =>
    new Promise((resolve, reject) => {
      calls.push({ mail, signal, settle: (error) => (error === undefined ? resolve(undefined) : reject(error)) })
    })
  return { calls, sender }
}
const until = (condition: () => boolean) =>
  Effect.gen(function* () {
    for (let i = 0; i < 200 && !condition(); i++) yield* ticks
    expect(condition()).toBe(true)
  })

describe("AssociationDelivery.drain", () => {
  it("delivers due mail in claim order, one at a time, at most 20 per drain, and scrubs what it closes", async () => {
    let inFlight = 0
    let most = 0
    const order: string[] = []
    const h = harness({
      sender: async (mail) => {
        most = Math.max(most, ++inFlight)
        order.push(mail.id)
        await new Promise((resolve) => setTimeout(resolve, 1))
        inFlight--
      },
    })
    const [first, second] = await run(
      h,
      Effect.gen(function* () {
        for (let n = 1; n <= 25; n++)
          yield* h.repository.insert(
            queued(n, {
              sealedAction: "sealed",
              invitation: { associationId: "a", requestId: "q", hash: "h" },
              action: { label: "Apri", url: "https://example.org" },
            }),
            // Older first, then by id: mail 25 was due before all others.
            { nextAttempt: START - (n === 25 ? 10 : 1) * MINUTE }
          )
        return [yield* drain, yield* drain]
      })
    )
    expect(first).toEqual({ ...emptyDrainResult, claimed: 20, delivered: 20 })
    expect(second).toEqual({ ...emptyDrainResult, claimed: 5, delivered: 5 })
    expect(order).toEqual([uuid(25), ...Array.from({ length: 24 }, (_, i) => uuid(i + 1))])
    expect(most).toBe(1)
    expect(h.row(3)).toMatchObject({ state: "delivered", attempts: 1, sentAt: START })
    expect(h.row(3)?.mail).toEqual({ id: uuid(3), to: "r3@example.org", subject: "Prova", text: "Delivered" })
  })

  it("never sends a mail twice from two concurrent drains", async () => {
    const sent: string[] = []
    const h = harness({
      sender: async (mail) => {
        sent.push(mail.id)
        await new Promise((resolve) => setTimeout(resolve, 1))
      },
    })
    const results = await run(
      h,
      Effect.gen(function* () {
        for (let n = 1; n <= 30; n++) yield* h.repository.insert(queued(n))
        return yield* Effect.all([drain, drain], { concurrency: "unbounded" })
      })
    )
    expect(new Set(sent).size).toBe(30)
    expect(sent).toHaveLength(30)
    expect(results[0].claimed + results[1].claimed).toBe(30)
  })

  describe("a worker whose lease expired before it acted", () => {
    const decisions: [string, RecipientDecision | "fail"][] = [
      ["dispatch", { _tag: "Deliver", mail: queued(1) }],
      ["skip", { _tag: "Skip", reason: "invitation" }],
      ["pause", { _tag: "Pause" }],
      ["retry", "fail"],
    ]
    it.each(decisions)("stops at %s: the newer claim sends it once", async (_, decision) => {
      const gate = Deferred.makeUnsafe<void>()
      const entered = Deferred.makeUnsafe<void>()
      let checks = 0
      const h = harness({
        check: (claim) =>
          Effect.gen(function* () {
            if (++checks > 1) return yield* deliver(claim)
            yield* Deferred.succeed(entered, undefined)
            yield* Deferred.await(gate)
            if (decision === "fail") return yield* Effect.fail(checkError(claim.id))
            return decision
          }),
      })
      const [stale, fresh] = await run(
        h,
        Effect.gen(function* () {
          yield* h.repository.insert(queued(1))
          const old = yield* Effect.forkChild(drain)
          yield* Deferred.await(entered)
          yield* TestClock.adjust("6 minutes")
          const fresh = yield* drain
          yield* Deferred.succeed(gate, undefined)
          return [yield* Fiber.join(old), fresh]
        })
      )
      expect(stale).toEqual({ ...emptyDrainResult, claimed: 1, stale: 1 })
      expect(fresh).toEqual({ ...emptyDrainResult, claimed: 1, delivered: 1 })
      expect(h.sent.map((m) => m.id)).toEqual([uuid(1)])
      expect(h.row(1)).toMatchObject({ state: "delivered", attempts: 2 })
    })
  })

  it("after a crash before the marker, sends the mail once its lease expires", async () => {
    const entered = Deferred.makeUnsafe<void>()
    let checks = 0
    const h = harness({
      check: (claim) =>
        ++checks === 1 ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)) : deliver(claim),
    })
    await run(
      h,
      Effect.gen(function* () {
        yield* h.repository.insert(queued(1))
        const crashed = yield* Effect.forkChild(drain)
        yield* Deferred.await(entered)
        yield* Fiber.interrupt(crashed)
        expect(h.row(1)).toMatchObject({ state: "leased", attempts: 1 })
        expect(yield* drain).toEqual(emptyDrainResult)
        yield* TestClock.adjust("5 minutes")
        expect(yield* drain).toEqual({ ...emptyDrainResult, claimed: 1, delivered: 1 })
      })
    )
    expect(h.sent).toHaveLength(1)
    expect(h.row(1)).toMatchObject({ state: "delivered", attempts: 2 })
  })

  it("after a crash past the marker, sets the dispatch aside and never sends it again", async () => {
    const held = heldSender()
    const h = harness({ sender: held.sender })
    const later = await run(
      h,
      Effect.gen(function* () {
        yield* h.repository.insert(queued(1))
        const crashed = yield* Effect.forkChild(drain)
        yield* until(() => held.calls.length === 1)
        // A hard exit: nothing the process would still write reaches the database.
        h.repository.before((operation) => (operation === "record" ? Effect.fail(storeError("record")) : Effect.void))
        yield* Fiber.interrupt(crashed)
        h.repository.before(() => Effect.void)
        expect(h.row(1)).toMatchObject({ state: "dispatching", attempts: 1 })
        expect(yield* drain).toEqual(emptyDrainResult)
        yield* TestClock.adjust("5 minutes")
        const swept = yield* drain
        for (let day = 0; day < 6; day++) {
          yield* TestClock.adjust("1 day")
          yield* drain
        }
        return swept
      })
    )
    expect(later).toEqual({ ...emptyDrainResult, recovered: 1 })
    expect(held.calls).toHaveLength(1)
    expect(h.row(1)).toMatchObject({ state: "unknown", attempts: 1, attemptId: "attempt-1" })
  })

  it("sets an acceptance it cannot record aside as unknown", async () => {
    const h = harness()
    let records = 0
    h.repository.before((operation) =>
      operation === "record" && ++records === 1 ? Effect.fail(storeError("record")) : Effect.void
    )
    const result = await run(
      h,
      Effect.gen(function* () {
        yield* h.repository.insert(queued(1))
        const first = yield* drain
        yield* TestClock.adjust("1 day")
        yield* drain
        return first
      })
    )
    expect(result).toEqual({ ...emptyDrainResult, claimed: 1, unknown: 1, errors: 1 })
    expect(h.sent).toHaveLength(1)
    expect(h.row(1)).toMatchObject({ state: "unknown" })
  })

  it("leaves an acceptance it can record nowhere to the sweep, which sets it aside", async () => {
    const h = harness()
    h.repository.before((operation) => (operation === "record" ? Effect.fail(storeError("record")) : Effect.void))
    const [first, swept] = await run(
      h,
      Effect.gen(function* () {
        yield* h.repository.insert(queued(1))
        const first = yield* drain
        h.repository.before(() => Effect.void)
        yield* TestClock.adjust("5 minutes")
        return [first, yield* drain]
      })
    )
    expect(first).toEqual({ ...emptyDrainResult, claimed: 1, unknown: 1, errors: 2 })
    expect(swept).toEqual({ ...emptyDrainResult, recovered: 1 })
    expect(h.sent).toHaveLength(1)
  })

  it("closes a mail revoked before the send as canceled, scrubbed, without sending", async () => {
    const h = harness({ check: () => Effect.succeed({ _tag: "Skip", reason: "invitation" }) })
    const result = await run(
      h,
      Effect.gen(function* () {
        yield* h.repository.insert(queued(1, { sealedAction: "sealed" }))
        return yield* drain
      })
    )
    expect(result).toEqual({ ...emptyDrainResult, claimed: 1, skipped: 1 })
    expect(h.sent).toEqual([])
    expect(h.row(1)).toMatchObject({ state: "canceled", sentAt: START })
    expect(h.row(1)?.mail).toEqual({ id: uuid(1), to: "r1@example.org", subject: "Prova", text: "Canceled" })
  })

  it("pauses without consuming the attempt, until the lease it had", async () => {
    let paused = true
    const h = harness({ check: (claim) => (paused ? Effect.succeed({ _tag: "Pause" }) : deliver(claim)) })
    await run(
      h,
      Effect.gen(function* () {
        yield* h.repository.insert(queued(1))
        expect(yield* drain).toEqual({ ...emptyDrainResult, claimed: 1, paused: 1 })
        expect(h.row(1)).toMatchObject({ state: "pending", attempts: 0, nextAttempt: START + 5 * MINUTE })
        expect(yield* drain).toEqual(emptyDrainResult)
        paused = false
        yield* TestClock.adjust("5 minutes")
        expect(yield* drain).toEqual({ ...emptyDrainResult, claimed: 1, delivered: 1 })
      })
    )
    expect(h.row(1)).toMatchObject({ state: "delivered", attempts: 1 })
  })

  it("aborts a send still open after 60 seconds and sets its outcome aside", async () => {
    const held = heldSender()
    const h = harness({ sender: held.sender })
    const result = await run(
      h,
      Effect.gen(function* () {
        yield* h.repository.insert(queued(1))
        const draining = yield* Effect.forkChild(drain)
        yield* until(() => held.calls.length === 1)
        yield* TestClock.adjust("59 seconds")
        expect(held.calls[0].signal.aborted).toBe(false)
        yield* TestClock.adjust("1 second")
        const result = yield* Fiber.join(draining)
        // Never claimed again, whatever the time.
        yield* TestClock.adjust("1 day")
        yield* drain
        return result
      })
    )
    expect(result).toEqual({ ...emptyDrainResult, claimed: 1, unknown: 1 })
    expect(held.calls[0].signal.aborted).toBe(true)
    expect(held.calls).toHaveLength(1)
    expect(h.row(1)).toMatchObject({ state: "unknown", attempts: 1, resolution: null })
  })

  describe("an answer after the timeout, from a sender that ignores the abort", () => {
    const late = (answer: unknown, wait: Duration.Input = "1 minute", resolved?: (h: Harness) => void) => {
      const held = heldSender()
      const h = harness({ sender: held.sender })
      return run(
        h,
        Effect.gen(function* () {
          yield* h.repository.insert(queued(1))
          const draining = yield* Effect.forkChild(drain)
          yield* until(() => held.calls.length === 1)
          yield* TestClock.adjust("60 seconds")
          yield* Fiber.join(draining)
          resolved?.(h)
          yield* TestClock.adjust(wait)
          held.calls[0].settle(answer)
          yield* ticks
          yield* ticks
          return h
        })
      )
    }

    it("records a late acceptance on its attempt", async () => {
      expect((await late(undefined)).row(1)).toMatchObject({ state: "delivered", attempts: 1 })
    })

    it("makes the mail due again after a late definite rejection", async () => {
      const h = await late({ statusCode: 400 })
      expect(h.row(1)).toMatchObject({ state: "pending", attempts: 1, nextAttempt: START + 3 * MINUTE })
    })

    it("keeps the outcome unknown after a late ambiguous answer", async () => {
      expect((await late({ statusCode: 504 })).row(1)).toMatchObject({ state: "unknown" })
    })

    it("ignores an answer once the watch is over", async () => {
      expect((await late(undefined, "6 minutes")).row(1)).toMatchObject({ state: "unknown" })
    })

    it("changes nothing an operator already resolved", async () => {
      const h = await late(undefined, "1 minute", (h) => {
        Object.assign(h.row(1) ?? {}, { state: "pending", resolution: "not_delivered", resolvedAt: START })
      })
      expect(h.row(1)).toMatchObject({ state: "pending", resolution: "not_delivered" })
    })
  })

  it("retries a definite rejection with the capped backoff and closes the twentieth as undeliverable", async () => {
    const h = harness({ sender: () => Promise.reject({ statusCode: 429 }) })
    const delays: number[] = []
    const results = await run(
      h,
      Effect.gen(function* () {
        yield* h.repository.insert(queued(1))
        const results = []
        let now = START
        for (let attempt = 1; attempt <= 20; attempt++) {
          results.push(yield* drain)
          const row = h.row(1)
          if (row?.state !== "pending") continue
          const wait = row.nextAttempt - now
          delays.push(wait)
          now = row.nextAttempt
          yield* TestClock.adjust(`${wait} millis`)
        }
        return results
      })
    )
    expect(delays.slice(0, 8).map((ms) => ms / 1000)).toEqual([60, 120, 240, 480, 960, 1920, 3600, 3600])
    expect(results.at(0)).toEqual({ ...emptyDrainResult, claimed: 1, retried: 1 })
    expect(results.at(-1)).toEqual({ ...emptyDrainResult, claimed: 1, undeliverable: 1 })
    expect(h.row(1)).toMatchObject({ state: "undeliverable", attempts: 20 })
    expect(h.row(1)?.mail.text).toBe("Undeliverable")
  })

  it("closes a row out of attempts at the claim, without sending", async () => {
    const h = harness()
    const result = await run(
      h,
      Effect.gen(function* () {
        yield* h.repository.insert(queued(1, { sealedAction: "sealed" }), { attempts: 20 })
        return yield* drain
      })
    )
    expect(result).toEqual({ ...emptyDrainResult, undeliverable: 1 })
    expect(h.sent).toEqual([])
    expect(h.row(1)?.mail).toEqual({ id: uuid(1), to: "r1@example.org", subject: "Prova", text: "Undeliverable" })
  })

  it.each([
    ["a 5xx", { statusCode: 502 }],
    ["a Graph timeout", { statusCode: 408 }],
    ["a lost connection", Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })],
    ["an SMTP timeout", Object.assign(new Error("Timeout"), { code: "ETIMEDOUT" })],
  ])("sets %s aside as unknown", async (_, error) => {
    const h = harness({ sender: () => Promise.reject(error) })
    const result = await run(
      h,
      Effect.gen(function* () {
        yield* h.repository.insert(queued(1))
        return yield* drain
      })
    )
    expect(result).toEqual({ ...emptyDrainResult, claimed: 1, unknown: 1 })
    expect(h.row(1)).toMatchObject({ state: "unknown" })
  })

  it("on interruption during the send, aborts the request and sets the outcome aside", async () => {
    const held = heldSender()
    const h = harness({ sender: held.sender })
    await run(
      h,
      Effect.gen(function* () {
        yield* h.repository.insert(queued(1))
        const draining = yield* Effect.forkChild(drain)
        yield* until(() => held.calls.length === 1)
        yield* Fiber.interrupt(draining)
      })
    )
    expect(held.calls[0].signal.aborted).toBe(true)
    expect(h.row(1)).toMatchObject({ state: "unknown" })
  })

  it("waits for a hung database write at interruption no longer than the finalize bound", async () => {
    const held = heldSender()
    const h = harness({ sender: held.sender })
    await run(
      h,
      Effect.gen(function* () {
        yield* h.repository.insert(queued(1))
        const draining = yield* Effect.forkChild(drain)
        yield* until(() => held.calls.length === 1)
        h.repository.before((operation) => (operation === "record" ? Effect.never : Effect.void))
        const interrupting = yield* Effect.forkChild(Fiber.interrupt(draining))
        yield* TestClock.adjust("4 seconds")
        expect(interrupting.pollUnsafe()).toBeUndefined()
        yield* TestClock.adjust("1 second")
        yield* Fiber.join(interrupting)
      })
    )
    expect(h.row(1)).toMatchObject({ state: "dispatching" })
  })

  it("ends the drain at a failed claim and counts failed housekeeping and sweep", async () => {
    const h = harness()
    h.repository.before((operation) =>
      ["claim", "housekeeping", "sweep"].includes(operation)
        ? Effect.fail(storeError(operation as "claim"))
        : Effect.void
    )
    const result = await run(
      h,
      Effect.gen(function* () {
        yield* h.repository.insert(queued(1))
        return yield* drain
      })
    )
    expect(result).toEqual({ ...emptyDrainResult, errors: 3 })
    expect(h.row(1)).toMatchObject({ state: "pending", attempts: 0 })
  })

  it("retries a mail whose check failed: nothing was sent", async () => {
    const h = harness({ check: (claim) => Effect.fail(checkError(claim.id)) })
    const result = await run(
      h,
      Effect.gen(function* () {
        yield* h.repository.insert(queued(1))
        return yield* drain
      })
    )
    expect(result).toEqual({ ...emptyDrainResult, claimed: 1, retried: 1 })
    expect(h.row(1)).toMatchObject({ state: "pending", attempts: 1, nextAttempt: START + MINUTE })
  })

  it("keeps retention: closed mail for 30 days, an unknown outcome's mail for 7 and its record for 30", async () => {
    const h = harness()
    const day = 86_400_000
    const results = await run(
      h,
      Effect.gen(function* () {
        yield* h.repository.insert(queued(1, { text: "Delivered" }), { state: "delivered", sentAt: START })
        yield* h.repository.insert(queued(2, { sealedAction: "sealed" }), {
          state: "unknown",
          attemptId: "a",
          attempts: 1,
          dispatchedAt: START,
          nextAttempt: START + 5 * MINUTE,
        })
        yield* TestClock.adjust("7 days")
        const week = yield* drain
        expect(h.row(1)).toBeDefined()
        expect(h.row(2)?.mail).toEqual({ id: uuid(2), to: "", subject: "", text: "Unknown" })
        yield* TestClock.adjust(`${23 * day} millis`)
        const month = yield* drain
        return [week, month]
      })
    )
    expect(results).toEqual([
      { ...emptyDrainResult, expired: 1 },
      { ...emptyDrainResult, expired: 1 },
    ])
    expect(h.repository.rows.size).toBe(0)
  })
})

describe("AssociationDelivery.layerFake", () => {
  it("answers the given counts and sends nothing", async () => {
    const counts = { ...emptyDrainResult, delivered: 3 }
    const result = await Effect.runPromise(
      drain.pipe(Effect.provide(AssociationDelivery.layerFake(() => Effect.succeed(counts))))
    )
    expect(result).toEqual(counts)
    expect(await Effect.runPromise(drain.pipe(Effect.provide(AssociationDelivery.layerFake())))).toEqual(
      emptyDrainResult
    )
  })
})

function checkError(mailId: string) {
  return new AssociationRecipientCheckError({ mailId, check: "invitation", code: "ECONNRESET" })
}
