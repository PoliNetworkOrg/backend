import { RetryHandlerOptions } from "@microsoft/microsoft-graph-client"
import { createElement } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"

const request = { post: vi.fn(), middlewareOptions: vi.fn(), option: vi.fn() }
vi.mock("@/env", () => ({ env: { AZURE_EMAIL_SENDER: "noreply@polinetwork.org", NODE_ENV: "test" } }))
vi.mock("@/logger", () => ({ logger: { error: vi.fn(), info: vi.fn() } }))
vi.mock("@/azure/client", () => ({ getAzureClient: () => ({ api: () => ({ header: () => request }) }) }))

const { sendEmail } = await import("@/azure/functions/emails")
const body = createElement("p", null, "Testo")

beforeEach(() => {
  for (const fn of Object.values(request)) fn.mockReset()
})

describe("Graph sendMail for a caller that retries on its own", () => {
  it("turns off the Graph client's retries and passes the abort signal to the request", async () => {
    const controller = new AbortController()
    await sendEmail("luca@example.org", "Oggetto", body, [], { noRetry: true, signal: controller.signal })
    const [[options]] = request.middlewareOptions.mock.calls
    expect(options).toEqual([expect.any(RetryHandlerOptions)])
    expect(options[0]).toMatchObject({ maxRetries: 0 })
    expect(request.option).toHaveBeenCalledWith("signal", controller.signal)
    expect(request.post).toHaveBeenCalledOnce()
  })

  it("keeps the client's retries for every other caller", async () => {
    await sendEmail("luca@example.org", "Oggetto", body)
    expect(request.middlewareOptions).not.toHaveBeenCalled()
    expect(request.option).not.toHaveBeenCalled()
  })
})
