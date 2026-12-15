import { createServer, type Server, type Socket } from "node:net"
import { RetryHandlerOptions } from "@microsoft/microsoft-graph-client"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as References from "effect/References"
import * as TestClock from "effect/testing/TestClock"
import { createTransport } from "nodemailer"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { emptyDrainResult, type ProviderOutcome } from "@/associations/delivery/model"
import { classifyProviderError } from "@/associations/delivery/provider"
import { memoryRepository } from "./fixtures/association-delivery-fakes"

// The real mailer down to the Graph request, whose client is replaced: the request records its signal and never answers.
const request = {
  post: vi.fn((_: unknown) => new Promise(() => {})),
  middlewareOptions: vi.fn(),
  option: vi.fn(),
}
vi.mock("@/env", () => ({
  env: {
    AZURE_EMAIL_SENDER: "noreply@polinetwork.org",
    NODE_ENV: "test",
    ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    LOG_LEVEL: "silent",
  },
}))
vi.mock("@/logger", () => ({ logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() } }))
vi.mock("@/azure/client", () => ({ getAzureClient: () => ({ api: () => ({ header: () => request }) }) }))

const { sendAssociationEmail } = await import("@/emails/mailer")
const { AssociationMailProvider } = await import("@/associations/delivery/provider")
const { AssociationMailRecipients } = await import("@/associations/delivery/recipients")
const { AssociationDelivery } = await import("@/associations/delivery/service")
type Sender = import("@/associations/delivery/provider").AssociationMailSender

const mail = { id: "00000000-0000-4000-8000-000000000001", to: "luca@example.org", subject: "Oggetto", text: "Testo" }
const ticks = Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 5)))
const until = (condition: () => boolean) =>
  Effect.gen(function* () {
    for (let i = 0; i < 400 && !condition(); i++) yield* ticks
    expect(condition()).toBe(true)
  })

describe("classifyProviderError", () => {
  it.each([
    [{ statusCode: 400 }, "Rejected", "graph:400"],
    [{ statusCode: 404 }, "Rejected", "graph:404"],
    [{ statusCode: 429 }, "Rejected", "graph:429"],
    [{ statusCode: 408 }, "Ambiguous", "graph:408"],
    [{ statusCode: 500 }, "Ambiguous", "graph:500"],
    [{ statusCode: 503 }, "Ambiguous", "graph:503"],
    [{ statusCode: -1, code: "AbortError" }, "Ambiguous", "graph:-1"],
    [{ statusCode: -1, code: "CredentialUnavailableError" }, "Rejected", "graph:CredentialUnavailableError"],
    [{ code: "EENVELOPE" }, "Rejected", "smtp:EENVELOPE"],
    [{ code: "ECONNECTION" }, "Rejected", "smtp:ECONNECTION"],
    [{ code: "ETIMEDOUT" }, "Ambiguous", "error:ETIMEDOUT"],
    [{ name: "AbortError" }, "Ambiguous", "abort"],
    [new Error("what the provider said, with luca@example.org"), "Ambiguous", "error"],
    [null, "Ambiguous", "error"],
  ])("%j is %s", (error, tag, reason) => {
    expect(classifyProviderError(error)).toEqual({ _tag: tag, reason })
  })
})

describe("the Graph request behind sendAssociationEmail", () => {
  it("turns off Graph's own retries and aborts the request when the send is interrupted", async () => {
    const provider = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* AssociationMailProvider
      }).pipe(Effect.provide(AssociationMailProvider.layer(sendAssociationEmail)))
    )
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const late = yield* Deferred.make<ProviderOutcome>()
        const sending = yield* Effect.forkChild(provider.send(mail, late).pipe(Effect.timeoutOption("60 seconds")))
        yield* until(() => request.post.mock.calls.length === 1)
        const [[name, signal]] = request.option.mock.calls as [[string, AbortSignal]]
        expect(name).toBe("signal")
        expect(signal.aborted).toBe(false)
        yield* TestClock.adjust("60 seconds")
        const outcome = yield* Fiber.join(sending)
        expect(signal.aborted).toBe(true)
        return outcome
      }).pipe(Effect.provide(TestClock.layer()))
    )
    expect(Option.isNone(outcome)).toBe(true)
    const [[options]] = request.middlewareOptions.mock.calls as [[RetryHandlerOptions[]]]
    expect(options).toEqual([expect.any(RetryHandlerOptions)])
    expect(options[0]).toMatchObject({ maxRetries: 0 })
  })
})

/**
 * A local SMTP server that holds its answer to the message until released, like a provider that is slow to confirm.
 * Nodemailer takes no abort signal: the send goes on after the worker stops waiting.
 */
function slowSmtp() {
  let release = () => {}
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  const messages: string[] = []
  const sockets = new Set<Socket>()
  const server: Server = createServer((socket) => {
    sockets.add(socket)
    socket.write("220 localhost ESMTP\r\n")
    let buffer = ""
    let data: string[] | null = null
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8")
      for (let end = buffer.indexOf("\r\n"); end >= 0; end = buffer.indexOf("\r\n")) {
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + 2)
        if (data) {
          if (line !== ".") data.push(line)
          else {
            messages.push(data.join("\n"))
            data = null
            void released.then(() => socket.write("250 2.0.0 queued\r\n"))
          }
          continue
        }
        const verb = line.slice(0, 4).toUpperCase()
        if (verb === "DATA") {
          data = []
          socket.write("354 go ahead\r\n")
        } else if (verb === "QUIT") socket.end("221 bye\r\n")
        else socket.write(verb === "EHLO" || verb === "HELO" ? "250 localhost\r\n" : "250 OK\r\n")
      }
    })
  })
  return {
    messages,
    release: () => release(),
    listen: () =>
      new Promise<number>((resolve) =>
        server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port))
      ),
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy()
        server.close(() => resolve())
      }),
  }
}

describe("a local SMTP sender that ignores the abort", () => {
  const smtp = slowSmtp()
  let port = 0
  beforeAll(async () => {
    port = await smtp.listen()
  })
  afterAll(() => smtp.close())

  it("sets the timed-out send aside, then records the late acceptance on its attempt", async () => {
    const transport = createTransport({ host: "127.0.0.1", port, secure: false, ignoreTLS: true })
    const signals: AbortSignal[] = []
    const sender: Sender = async (m, signal) => {
      signals.push(signal)
      await transport.sendMail({ from: "noreply@polinetwork.org", to: m.to, subject: m.subject, text: m.text })
    }
    const repository = memoryRepository()
    const layer = AssociationDelivery.layerWithoutDependencies.pipe(
      Layer.provide(
        Layer.mergeAll(
          repository.layer,
          Layer.succeed(AssociationMailRecipients, {
            check: (claim) => Effect.succeed({ _tag: "Deliver" as const, mail: claim.mail }),
          }),
          AssociationMailProvider.layer(sender)
        )
      )
    )
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const delivery = yield* AssociationDelivery
        yield* repository.insert(mail)
        const draining = yield* Effect.forkChild(delivery.drain())
        yield* until(() => smtp.messages.length === 1)
        yield* TestClock.adjust("60 seconds")
        const result = yield* Fiber.join(draining)
        expect(signals[0].aborted).toBe(true)
        expect(repository.rows.get(mail.id)?.state).toBe("unknown")
        smtp.release()
        yield* until(() => repository.rows.get(mail.id)?.state === "delivered")
        return result
      }).pipe(
        Effect.provide(layer),
        Effect.provide(TestClock.layer()),
        Effect.provideService(References.MinimumLogLevel, "None")
      )
    )
    transport.close()
    expect(result).toEqual({ ...emptyDrainResult, claimed: 1, unknown: 1 })
    expect(smtp.messages).toHaveLength(1)
    expect(repository.rows.get(mail.id)).toMatchObject({ state: "delivered", attempts: 1 })
  })
})
