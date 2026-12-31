import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createPolinetccClient, type PolinetccOptions } from "@/polinetcc/client"
import { createMemoryPolinetcc } from "@/polinetcc/memory"
import { PolinetccError } from "@/polinetcc/types"

const TOKEN = "pns_synthetic-token"
const UPSERT = "PUT /namespaces/:namespace/urls/:shortCode"

type Received = { method: string; url: string; authorization: string | undefined; body: unknown }
type Handler = (response: ServerResponse, request: Received, index: number) => void

const closers: (() => void)[] = []
afterEach(() => {
  for (const close of closers.splice(0)) close()
})

async function readBody(request: IncomingMessage): Promise<unknown> {
  let text = ""
  for await (const chunk of request) text += chunk
  return text ? JSON.parse(text) : undefined
}

/** A synthetic shortener on a port the OS picks, and a client that doesn't wait between attempts. */
async function shortener(handler: Handler, options: Partial<PolinetccOptions> = {}) {
  const received: Received[] = []
  const server = createServer(async (request, response) => {
    const entry = {
      method: request.method ?? "",
      url: request.url ?? "",
      authorization: request.headers.authorization,
      body: await readBody(request),
    }
    received.push(entry)
    handler(response, entry, received.length - 1)
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const close = () => {
    server.closeAllConnections()
    server.close()
  }
  closers.push(close)
  const warn = vi.fn()
  const client = createPolinetccClient({
    apiUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`,
    token: TOKEN,
    publicUrl: "https://polinet.cc",
    namespace: "g",
    logger: { warn },
    retryDelaysMs: [0, 0],
    ...options,
  })
  return { client, received, warn, close }
}

function json(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body))
}

function record(code: string, url = "https://t.me/+synthetic", tags = ["tg"]) {
  return {
    id: 1,
    is_custom: true,
    tags,
    original_url: url,
    short_code: code,
    namespace: "g",
    created_at: "2026-12-26T08:00:00.000Z",
    updated_at: "2026-12-26T08:00:00.000Z",
    click_count: 3,
    last_clicked_at: null,
    aliases: [],
  }
}

async function failure(call: Promise<unknown>): Promise<PolinetccError> {
  const error = await call.then(
    () => null,
    (reason: unknown) => reason
  )
  expect(error).toBeInstanceOf(PolinetccError)
  return error as PolinetccError
}

describe("requests", () => {
  it("upserts, removes and syncs in the namespace with the service token", async () => {
    const { client, received, warn } = await shortener((response, { method, url }) => {
      if (method === "PUT") json(response, 201, record("K7MX3P"))
      else if (method === "DELETE") response.writeHead(204).end()
      else if (url.endsWith("/sync")) json(response, 200, { created: 1, updated: 0, unchanged: 0, deleted: 2 })
    })

    expect(await client.upsert("K7MX3P", "https://t.me/+synthetic", ["tg"])).toEqual({
      code: "K7MX3P",
      url: "https://t.me/+synthetic",
      tags: ["tg"],
    })
    expect(await client.remove("K7MX3P")).toBeUndefined()
    const entry = { code: "AB23CD", url: "https://chat.whatsapp.com/synthetic", tags: ["wa"] }
    expect(await client.sync([entry], { prune: true })).toEqual({ created: 1, updated: 0, unchanged: 0, deleted: 2 })

    const authorization = `Bearer ${TOKEN}`
    expect(received).toEqual([
      {
        method: "PUT",
        url: "/api/namespaces/g/urls/K7MX3P",
        authorization,
        body: { url: "https://t.me/+synthetic", tags: ["tg"] },
      },
      { method: "DELETE", url: "/api/namespaces/g/urls/K7MX3P", authorization, body: undefined },
      {
        method: "POST",
        url: "/api/namespaces/g/sync",
        authorization,
        body: { urls: [{ shortCode: "AB23CD", url: entry.url, tags: ["wa"] }], prune: true },
      },
    ])
    expect(warn).not.toHaveBeenCalled()
  })

  it("lists every page, each link once", async () => {
    const pages = [[record("AAAA"), record("BBBB")], [record("BBBB"), record("CCCC")], [record("DDDD")]]
    const { client, received } = await shortener((response, { url }) => {
      const page = Number(new URL(url, "http://localhost").searchParams.get("page"))
      json(response, 200, { urls: pages[page - 1], pagination: { page, limit: 100, total: 5, totalPages: 3 } })
    })
    expect((await client.list()).map((link) => link.code)).toEqual(["AAAA", "BBBB", "CCCC", "DDDD"])
    expect(received).toHaveLength(3)
    expect(received[0]?.url).toBe("/api/namespaces/g/urls?page=1&limit=100&sortBy=short_code&sortOrder=asc")
  })

  it("never sends a code that would change the path", async () => {
    const { client, received } = await shortener((response) => json(response, 200, {}))
    for (const code of ["../../urls/AB", "A?b=1", "", "A"]) {
      expect(await failure(client.upsert(code, "https://t.me/+synthetic", []))).toMatchObject({ kind: "rejected" })
      expect(await failure(client.remove(code))).toMatchObject({ kind: "rejected", attempts: 0 })
    }
    expect(received).toEqual([])
  })
})

describe("failures", () => {
  it("tries again after a 5xx and gives the answer that follows", async () => {
    const { client, received, warn } = await shortener((response, _request, index) =>
      index < 2 ? json(response, 503, { error: "starting" }) : json(response, 200, record("K7MX3P"))
    )
    expect(await client.upsert("K7MX3P", "https://t.me/+synthetic", ["tg"])).toMatchObject({ code: "K7MX3P" })
    expect(received).toHaveLength(3)
    expect(warn.mock.calls.map(([fields]) => fields)).toEqual([
      { operation: UPSERT, attempt: 1, status: 503, detail: "answered 503", retryInMs: 0 },
      { operation: UPSERT, attempt: 2, status: 503, detail: "answered 503", retryInMs: 0 },
    ])
  })

  it("gives up after three attempts", async () => {
    const { client, received } = await shortener((response) => response.writeHead(500).end())
    expect(await failure(client.sync([], { prune: false }))).toMatchObject({
      kind: "unavailable",
      operation: "POST /namespaces/:namespace/sync",
      status: 500,
      attempts: 3,
    })
    expect(received).toHaveLength(3)
  })

  it("tries again after a dropped connection", async () => {
    const { client, received } = await shortener((response, _request, index) =>
      index === 0 ? response.destroy() : response.writeHead(204).end()
    )
    await client.remove("K7MX3P")
    expect(received).toHaveLength(2)
  })

  it("is unavailable when nothing listens", async () => {
    const { client, close, warn } = await shortener(() => {})
    close()
    expect(await failure(client.list())).toMatchObject({ kind: "unavailable", status: null, attempts: 3 })
    expect(warn).toHaveBeenCalledTimes(3)
  })

  it("ends an attempt at its deadline, also when only the body is late, and tries again", async () => {
    const { client, received } = await shortener(
      (response, _request, index) => {
        if (index === 1) response.writeHead(200, { "content-type": "application/json" }).write("{")
        if (index === 2) json(response, 200, record("K7MX3P"))
      },
      { timeoutMs: 200 }
    )
    expect(await client.upsert("K7MX3P", "https://t.me/+synthetic", ["tg"])).toMatchObject({ code: "K7MX3P" })
    expect(received).toHaveLength(3)
  })

  it("times out on every attempt with its own deadline for sync", async () => {
    const { client, warn } = await shortener(() => {}, { timeoutMs: 60_000, syncTimeoutMs: 50 })
    const error = await failure(client.sync([], { prune: false }))
    expect(error).toMatchObject({ kind: "unavailable", status: null, attempts: 3 })
    expect(error.message).toContain("timed out")
    expect(warn.mock.lastCall?.[0]).toMatchObject({ attempt: 3, detail: "timed out", retryInMs: null })
  })

  it("stops at once when the caller gives up, during a request or the pause after it", async () => {
    const entry = { code: "AB23CD", url: "https://t.me/+synthetic", tags: ["tg"] }
    for (const answer of [() => {}, (response: ServerResponse) => response.writeHead(503).end()]) {
      const caller = new AbortController()
      const { client, received } = await shortener(
        (response) => {
          answer(response)
          setTimeout(() => caller.abort(), 50)
        },
        { retryDelaysMs: [60_000, 60_000] }
      )
      const { signal } = caller
      await expect(client.sync([entry], { prune: false, signal })).rejects.toMatchObject({ name: "AbortError" })
      await expect(client.remove("AB23CD", { signal })).rejects.toMatchObject({ name: "AbortError" })
      await expect(client.list({ signal })).rejects.toMatchObject({ name: "AbortError" })
      expect(received).toHaveLength(1)
    }
  })

  it.each([400, 401, 403, 404, 413, 429])("never repeats a %i", async (status) => {
    const { client, received, warn } = await shortener((response) => json(response, status, { error: "refused" }))
    const error = await failure(client.upsert("K7MX3P", "https://t.me/+synthetic", []))
    expect(error).toMatchObject({ kind: "rejected", operation: UPSERT, status, attempts: 1 })
    expect(error.message).toContain("refused")
    expect(received).toHaveLength(1)
    expect(warn).not.toHaveBeenCalled()
  })

  it("says which field the shortener refused", async () => {
    const issues = [{ code: "custom", path: ["urls", 0, "url"], message: "URL must start with http:// or https://" }]
    const { client } = await shortener((response) =>
      json(response, 400, { message: "Request validation failed", bodyErrors: { name: "ZodError", issues } })
    )
    const error = await failure(client.sync([{ code: "AB", url: "ftp://x.test", tags: [] }], { prune: false }))
    expect(error.message).toContain("answered 400: urls.0.url URL must start with http:// or https://")
  })

  it.each<[string, (response: ServerResponse) => void]>([
    ["a page", (response) => response.writeHead(200, { "content-type": "text/html" }).end("<html></html>")],
    ["another body", (response) => json(response, 200, { ok: true })],
    ["a redirect", (response) => response.writeHead(307, { location: "/login" }).end()],
    ["a success the contract doesn't have", (response) => response.writeHead(204).end()],
  ])("refuses %s as an answer", async (_name, answer) => {
    const { client, received } = await shortener(answer)
    expect(await failure(client.upsert("K7MX3P", "https://t.me/+synthetic", []))).toMatchObject({ kind: "unexpected" })
    expect(received).toHaveLength(1)
  })

  it("keeps the token out of logs and errors", async () => {
    const { client, warn } = await shortener((response) => response.writeHead(502).end())
    const error = await failure(client.upsert("K7MX3P", "https://t.me/+synthetic", []))
    expect(warn).toHaveBeenCalledTimes(3)
    expect(`${JSON.stringify(warn.mock.calls)} ${error.stack} ${JSON.stringify(error)}`).not.toContain(TOKEN)
  })
})

describe("joinUrl", () => {
  it.each([
    ["https://polinet.cc", "g", "https://polinet.cc/g/K7MX3P"],
    ["https://short.example/", "groups", "https://short.example/groups/K7MX3P"],
    ["http://localhost:6111/links", "g2", "http://localhost:6111/links/g2/K7MX3P"],
  ])("builds %s with namespace %s", async (publicUrl, namespace, expected) => {
    const { client } = await shortener(() => {}, { publicUrl, namespace })
    expect(client.joinUrl("K7MX3P")).toBe(expected)
    expect(createMemoryPolinetcc({ publicUrl, namespace }).joinUrl("K7MX3P")).toBe(expected)
  })
})

describe("in-memory shortener", () => {
  const tg = { code: "AB23CD", url: "https://t.me/+one", tags: ["tg"] }
  const wa = { code: "EF45GH", url: "https://chat.whatsapp.com/two", tags: ["wa"] }

  it("upserts and removes, whatever the case of the code", async () => {
    const memory = createMemoryPolinetcc()
    await memory.upsert("ab23cd", tg.url, tg.tags)
    expect(await memory.upsert("AB23CD", "https://t.me/+new", tg.tags)).toEqual({ ...tg, url: "https://t.me/+new" })
    expect(await memory.list()).toHaveLength(1)
    await memory.remove("ab23cd")
    await memory.remove("ab23cd")
    expect(await memory.list()).toEqual([])
  })

  it("syncs, and deletes the other links only with prune", async () => {
    const memory = createMemoryPolinetcc({ links: [tg, wa] })
    const changed = { ...tg, url: "https://t.me/+new" }
    const added = { code: "JK67MN", url: "https://t.me/+three", tags: [] }
    expect(await memory.sync([changed, added], { prune: false })).toEqual({
      created: 1,
      updated: 1,
      unchanged: 0,
      deleted: 0,
    })
    expect(await memory.sync([changed, added], { prune: true })).toEqual({
      created: 0,
      updated: 0,
      unchanged: 2,
      deleted: 1,
    })
    expect(await memory.list()).toEqual([changed, added])
  })

  it("refuses what the shortener refuses, and changes nothing", async () => {
    const memory = createMemoryPolinetcc({ links: [tg] })
    const refused = [
      [wa, { ...wa, code: "ef45gh" }],
      [wa, { ...tg, url: "javascript:alert(1)" }],
      [wa, { ...tg, code: "not a code" }],
    ]
    for (const entries of refused)
      expect(await failure(memory.sync(entries, { prune: true }))).toMatchObject({ kind: "rejected", status: 400 })
    expect(await memory.list()).toEqual([tg])
  })
})

describe("configuration", () => {
  const load = async (settings: Record<string, string>) => {
    const saved = { ...process.env }
    const warn = vi.fn()
    try {
      for (const name of Object.keys(process.env)) if (name.startsWith("POLINETCC_")) delete process.env[name]
      Object.assign(process.env, {
        NODE_ENV: "production",
        LOG_LEVEL: "silent",
        ENCRYPTION_KEY: "0123456789abcdef".repeat(4),
        DB_HOST: "localhost",
        DB_USER: "postgres",
        DB_PASS: "postgres",
        DB_NAME: "test",
        ...settings,
      })
      vi.resetModules()
      vi.doMock("@/logger", () => ({ logger: { warn } }))
      return { polinetcc: (await import("@/polinetcc")).polinetcc, warn }
    } finally {
      process.env = saved
      vi.doUnmock("@/logger")
      vi.resetModules()
    }
  }
  const API = { POLINETCC_API_URL: "http://shortener.test:6111/api", POLINETCC_API_TOKEN: TOKEN }

  it("is off without settings, and in memory only in development", async () => {
    for (const NODE_ENV of ["production", "test"]) {
      const { polinetcc, warn } = await load({ NODE_ENV })
      expect(polinetcc).toBeNull()
      expect(warn).not.toHaveBeenCalled()
    }
    const { polinetcc } = await load({ NODE_ENV: "development" })
    expect(await polinetcc?.list()).toEqual([])
  })

  it("is off, with a warning, when only one of the URL and the token is set", async () => {
    for (const name of ["POLINETCC_API_URL", "POLINETCC_API_TOKEN"] as const) {
      const { polinetcc, warn } = await load({ NODE_ENV: "development", [name]: API[name] })
      expect(polinetcc).toBeNull()
      expect(warn).toHaveBeenCalledOnce()
      expect(JSON.stringify(warn.mock.calls)).not.toContain(TOKEN)
    }
  })

  it("is on with both, at the public URL and namespace configured", async () => {
    expect((await load(API)).polinetcc?.joinUrl("K7MX3P")).toBe("https://polinet.cc/g/K7MX3P")
    const custom = { POLINETCC_PUBLIC_URL: "https://short.example/", POLINETCC_GROUPS_NAMESPACE: "gruppi" }
    expect((await load({ ...API, ...custom })).polinetcc?.joinUrl("K7MX3P")).toBe("https://short.example/gruppi/K7MX3P")
  })
})
