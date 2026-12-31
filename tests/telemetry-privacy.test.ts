import { createHash } from "node:crypto"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { trpcServer } from "@hono/trpc-server"
import type { Actor } from "@polinetwork/auth-kit"
import { Hono } from "hono"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import type { RequestAuth } from "@/idp/auth"

vi.hoisted(() => {
  Object.assign(process.env, {
    NODE_ENV: "test",
    ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    DB_HOST: "localhost",
    DB_USER: "postgres",
    DB_PASS: "postgres",
  })
})

/** Every line the process logs, through the real pino logger. */
const captured = vi.hoisted(() => ({ lines: [] as string[] }))
vi.mock("@/logger", async () => {
  const { default: pino } = await import("pino")
  return { logger: pino({ level: "trace" }, { write: (line: string) => captured.lines.push(line) }) }
})
vi.mock("@/audit/store", () => ({ writeAuditEvent: async () => {} }))

import { audit } from "@/audit"
import type { DB } from "@/db"
import { logger } from "@/logger"
import { createPostsRouter } from "@/posts/router"
import { createPostsService } from "@/posts/service"
import { flushTelemetry, metricsHandler, shutdown, startTelemetry } from "@/telemetry"
import { DISABLED } from "@/telemetry/config"
import { traceHttp } from "@/telemetry/http"
import { type Context, createTRPCRouter, policy } from "@/trpc"

// Distinctive values that must never leave through telemetry.
const SEED = {
  token: "eyJSEEDTOKENq7Zx.payload.signature",
  cookie: "pn_session=SEEDCOOKIE9f3a",
  ip: "203.0.113.177",
  mail: "seed.person.4471@example.invalid",
  actorSub: "usr_SEEDACTOR8812",
  telegramId: "987650004321",
  invite: "https://t.me/+SEEDINVITEk2Lp",
  query: "SEEDQUERYSTRING",
  search: "SEEDSEARCHTERM ingegneria",
  searchContext: "SEEDCONTEXTcourse-404",
  sql: "SEEDSQLVALUE-'; drop table--",
  raw: "SEEDRAWINPUT-free-text",
  ciphertext: "v2:SEEDCIPHERTEXTaGVsbG8=",
  plaintext: "SEEDPLAINTEXT message body",
  previewToken: "SEEDPREVIEWTOKENq8Rk3n0Zt5Vw7Yb2Ld4Mf6Hj9Pc1Xs",
  tracestate: "vendor=SEEDTRACESTATE",
  baggage: "user=SEEDBAGGAGE",
  userAgent: "SEEDUSERAGENT/1.0",
}

const SCOPE = "backend:admin"
const user: Actor = { kind: "user", client: "admin-dashboard", sub: SEED.actorSub, telegramId: SEED.telegramId }
const auth: RequestAuth = { kind: "token", actor: user, scopes: new Set([SCOPE]) }
/** Enough for the public reads; `denied` asks for more. */
const access: Context["access"] = {
  has: (_, permission) => permission === "admin:access",
  current: () => null,
  subjectBySub: () => undefined,
  subjectByTelegramId: () => undefined,
  status: () => ({ lastSyncAt: 1, fresh: true, generation: 1, subjects: 1 }),
}
const p = policy({ user: { scope: SCOPE } })
const anyInput = (value: unknown) => value as Record<string, string>

/** The blog's real procedures on a database that fails with everything it was asked. */
const brokenDb = {
  transaction: async (work: (tx: unknown) => Promise<unknown>) => {
    const { drizzle } = await import("drizzle-orm/pg-proxy")
    return work(
      drizzle(async (sql, params) => {
        previewQueries.push(params)
        throw new Error(`cannot run ${sql} with ${params.join()} for ${SEED.previewToken}`)
      })
    )
  },
} as unknown as typeof DB
const previewQueries: unknown[][] = []
const posts = createPostsRouter(
  createPostsService({
    db: brokenDb,
    accounts: {
      resolve: async (sub) => sub,
      former: async () => [],
      name: async () => null,
      currentName: async () => null,
    },
    images: { reserve: async () => true, store: async () => "", remove: async () => {} },
    website: "https://polinetwork.example",
  })
)

const router = createTRPCRouter({
  posts,
  search: p.input(anyInput).query(() => {
    try {
      throw new Error(`select * from groups where name ilike '%${SEED.search}%' and ctx = '${SEED.searchContext}'`)
    } catch {
      return { error: "INTERNAL_SERVER_ERROR" as const }
    }
  }),
  sqlFails: p.input(anyInput).query(() => {
    const cause = Object.assign(new Error(`duplicate key (email)=(${SEED.mail}) value '${SEED.sql}'`), {
      code: "23505",
      query: `insert into users values ('${SEED.mail}')`,
      parameters: [SEED.mail, SEED.sql],
    })
    throw new Error(`failed for ${SEED.actorSub} at ${SEED.ip}`, { cause })
  }),
  decrypt: p.input(anyInput).query(() => {
    throw new TypeError(`cannot decrypt ${SEED.ciphertext} into ${SEED.plaintext}`)
  }),
  invite: p.input(anyInput).query(() => ({ error: SEED.invite })),
  echo: p.input(anyInput).query(async ({ input }) => {
    await new Promise((resolve) => setTimeout(resolve, 5))
    return { echoed: input, invite: SEED.invite }
  }),
  denied: policy({ user: { scope: SCOPE, permission: "tg:audit:read" } }).query(() => SEED.plaintext),
  create: p
    .meta(audit.full({ fields: ["title"] }))
    .input(anyInput)
    .mutation(({ input }) => ({ id: 1, title: input.title, body: SEED.plaintext })),
})

const app = new Hono()
app.use("/api/trpc/*", traceHttp("/api/trpc/{procedures}"))
app.use(
  "/api/trpc/*",
  trpcServer({
    router,
    endpoint: "/api/trpc",
    createContext: () => ({ auth, access, requestId: crypto.randomUUID() }),
  })
)

const headers = {
  authorization: `Bearer ${SEED.token}`,
  cookie: SEED.cookie,
  "x-forwarded-for": SEED.ip,
  "cf-connecting-ip": SEED.ip,
  "x-pn-actor": SEED.telegramId,
  "user-agent": SEED.userAgent,
  traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
  tracestate: SEED.tracestate,
  baggage: SEED.baggage,
  referer: `https://admin.polinetwork.org/search?q=${SEED.query}`,
}

const input = {
  query: SEED.search,
  context: SEED.searchContext,
  mail: SEED.mail,
  invite: SEED.invite,
  sql: SEED.sql,
  raw: SEED.raw,
  ciphertext: SEED.ciphertext,
  plaintext: SEED.plaintext,
  actor: SEED.actorSub,
  token: SEED.previewToken,
}

let server: Server
let collectorUrl = ""
const received: Array<{ url: string; body: string; status: number }> = []
const METRICS_TOKEN = "s".repeat(40)

beforeAll(async () => {
  let otlpRequests = 0
  server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk: Buffer) => chunks.push(chunk))
    req.on("end", () => {
      // The first trace export fails, so the retry's bytes are inspected too.
      const status = req.url === "/v1/traces" && otlpRequests++ === 0 ? 503 : 200
      received.push({ url: req.url ?? "", body: Buffer.concat(chunks).toString("utf8"), status })
      res.statusCode = status
      res.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  collectorUrl = `127.0.0.1:${(server.address() as AddressInfo).port}`
  await startTelemetry({
    config: {
      ...DISABLED,
      metrics: { enabled: true, token: METRICS_TOKEN },
      traces: { url: `http://${collectorUrl}/v1/traces`, headers: {}, sampleRatio: 1, maxQueue: 2048 },
      sentryDsn: `http://publickey@${collectorUrl}/5`,
      slowCallMs: 1,
      release: "privacy-test",
      environment: "test",
    },
    logger,
    processMetrics: false,
  })
})

afterAll(async () => {
  await shutdown()
  await new Promise((resolve) => server.close(resolve))
})

describe("telemetry privacy", () => {
  it("keeps every seeded value out of logs, spans, metrics, error events and export bytes", async () => {
    const queries = ["search", "sqlFails", "decrypt", "invite", "echo", "denied", "posts.preview"]
    const batch = Object.fromEntries(queries.map((_, i) => [i, { json: input }]))
    const url = `http://backend/api/trpc/${queries.join(",")}?batch=1&input=${encodeURIComponent(JSON.stringify(batch))}&q=${SEED.query}`
    const response = await app.request(url, { headers })
    const body = await response.text()
    // The response itself carries the inputs back: the seeds did reach the handlers.
    expect(body).toContain(SEED.raw)
    // So did the preview link's token, of which the database only gets the hash.
    expect(previewQueries.flat()).toContain(createHash("sha256").update(SEED.previewToken).digest("hex"))

    const mutation = await app.request("http://backend/api/trpc/create?batch=1", {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ 0: { json: { ...input, title: "Seeded title" } } }),
    })
    expect(mutation.status).toBe(200)

    await flushTelemetry()
    await new Promise((resolve) => setTimeout(resolve, 700))
    await flushTelemetry()

    const metrics = await metricsHandler(
      new Request("http://backend/internal/metrics", { headers: { authorization: `Bearer ${METRICS_TOKEN}` } })
    ).text()

    const traces = received.filter((r) => r.url === "/v1/traces")
    const envelopes = received.filter((r) => r.url === "/api/5/envelope/")
    // The pipeline really ran: spans (one failed export and its retry), Sentry events, metrics and log lines.
    expect(traces.length).toBeGreaterThanOrEqual(2)
    expect(traces[0]?.status).toBe(503)
    expect(traces[1]?.body).toBe(traces[0]?.body)
    expect(envelopes.length).toBeGreaterThanOrEqual(2)
    expect(metrics).toContain('procedure="sqlFails"')
    expect(metrics).toContain('procedure="posts.preview"')
    expect(captured.lines.some((line) => line.includes('"event":"unexpected_error"'))).toBe(true)
    expect(captured.lines.some((line) => line.includes('"event":"slow_call"'))).toBe(true)
    expect(traces.map((t) => t.body).join("")).toContain('"pn.caller"')

    const surfaces = {
      logs: captured.lines.join("\n"),
      exports: received.map((r) => r.body).join("\n"),
      metrics,
    }
    for (const [surface, text] of Object.entries(surfaces))
      for (const [name, value] of Object.entries(SEED)) {
        expect(text.includes(value), `${name} leaked into ${surface}`).toBe(false)
        // Also the distinctive core of each seed, in case a value was cut, encoded or escaped.
        const core = /SEED[A-Z]+/.exec(value)?.[0]
        if (core) expect(text.includes(core), `${name} (${core}) leaked into ${surface}`).toBe(false)
      }
    for (const text of Object.values(surfaces)) {
      expect(text).not.toContain(SEED.mail.split("@")[0])
      expect(text).not.toContain(SEED.telegramId)
      expect(text).not.toContain("Seeded title")
    }
  })
})
