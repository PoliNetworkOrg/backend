import { type ChildProcess, execFileSync, spawn } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

/**
 * The telemetry pipeline inside a production Bun bundle (`bun build --production --target bun`, as `bun run build`),
 * run in a subprocess: AsyncLocalStorage context across a batch, OTLP export, the token-guarded and scrape-only
 * metrics endpoints, and the shutdown flush on SIGTERM.
 */
const hasBun = (() => {
  try {
    execFileSync("bun", ["--version"], { stdio: "ignore" })
    return true
  } catch {
    return false
  }
})()

const TOKEN = "b".repeat(40)
let outDir = ""
let collector: Server
let collectorPort = 0
const exported: string[] = []
let child: ChildProcess
let port = 0
let metricsPort = 0
let output = ""

async function freePort() {
  const probe = createServer()
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve))
  const { port } = probe.address() as AddressInfo
  await new Promise((resolve) => probe.close(resolve))
  return port
}

describe.skipIf(!hasBun)("telemetry in the production bundle", () => {
  beforeAll(async () => {
    outDir = mkdtempSync(join(tmpdir(), "pn-telemetry-bundle-"))
    execFileSync(
      "bun",
      ["build", "./tests/fixtures/telemetry-bundle-entry.ts", "--production", "--target", "bun", "--outdir", outDir],
      { stdio: "pipe" }
    )
    collector = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on("data", (chunk: Buffer) => chunks.push(chunk))
      req.on("end", () => {
        exported.push(Buffer.concat(chunks).toString("utf8"))
        res.end()
      })
    })
    await new Promise<void>((resolve) => collector.listen(0, "127.0.0.1", resolve))
    collectorPort = (collector.address() as AddressInfo).port
    metricsPort = await freePort()

    child = spawn("bun", [join(outDir, "telemetry-bundle-entry.js")], {
      env: {
        PATH: process.env.PATH,
        NODE_ENV: "production",
        LOG_LEVEL: "info",
        ENCRYPTION_KEY: "0".repeat(64),
        DB_HOST: "localhost",
        DB_USER: "u",
        DB_PASS: "p",
        TELEMETRY_METRICS: "on",
        METRICS_TOKEN: TOKEN,
        METRICS_PORT: String(metricsPort),
        TELEMETRY_TRACES: "otlp",
        OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${collectorPort}`,
        TELEMETRY_RELEASE: "bundle-test",
      },
      stdio: ["ignore", "pipe", "pipe"],
    })
    child.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString()
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      output += chunk.toString()
    })
    const started = Date.now()
    while (!/READY (\d+)/.test(output)) {
      if (Date.now() - started > 15_000 || child.exitCode !== null) throw new Error(`bundle did not start:\n${output}`)
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    port = Number(/READY (\d+)/.exec(output)?.[1])
  }, 60_000)

  afterAll(async () => {
    if (child && child.exitCode === null) child.kill("SIGKILL")
    await new Promise((resolve) => collector?.close(resolve))
    if (outDir) rmSync(outDir, { recursive: true, force: true })
  })

  it("traces a concurrent mixed batch, serves guarded metrics and flushes on SIGTERM", async () => {
    const base = `http://127.0.0.1:${port}`
    const batch = (i: number) => {
      const input = { 0: { json: null }, 1: { json: null }, 2: { json: null }, 3: { json: (i * 7) % 20 } }
      return fetch(`${base}/api/trpc/ok,outage,boom,wait?batch=1&input=${encodeURIComponent(JSON.stringify(input))}`, {
        headers: { traceparent: `00-${i.toString(16).padStart(32, "c")}-${"d".repeat(16)}-01` },
      })
    }
    const responses = await Promise.all(Array.from({ length: 10 }, (_, i) => batch(i)))
    for (const response of responses) expect([200, 207, 500]).toContain(response.status)

    expect((await fetch(`${base}/readyz`)).status).toBe(200)
    expect((await fetch(`${base}/internal/metrics`)).status).toBe(401)
    const guarded = await fetch(`${base}/internal/metrics`, { headers: { authorization: `Bearer ${TOKEN}` } })
    const text = await guarded.text()
    expect(text).toContain(
      'pn_rpc_calls_total{procedure="outage",caller="bundle-test",outcome="error",variant="default",release="bundle-test"} 10'
    )
    expect(text).toContain('pn_rpc_calls_total{procedure="boom",caller="bundle-test",outcome="error"')
    expect(text).toMatch(/pn_build_info\{runtime="bun-[\d.]+/)
    expect(text).toContain("process_resident_memory_bytes")
    const scrapeOnly = await fetch(`http://127.0.0.1:${metricsPort}/metrics`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    expect(scrapeOnly.status).toBe(200)
    expect((await fetch(`http://127.0.0.1:${metricsPort}/api/trpc/ok`)).status).toBe(404)

    child.kill("SIGTERM")
    const exitCode = await new Promise<number | null>((resolve) => child.on("exit", resolve))
    expect(exitCode).toBe(0)
    expect(output).toContain("STOPPED")

    const spans = exported.flatMap(
      (body) =>
        JSON.parse(body).resourceSpans[0].scopeSpans.flatMap((scope: { spans: unknown[] }) => scope.spans) as Array<{
          traceId: string
          spanId: string
          parentSpanId?: string
          kind: number
          name: string
        }>
    )
    const servers = spans.filter((span) => span.kind === 2)
    expect(servers).toHaveLength(10)
    for (const server of servers) {
      const children = spans.filter((span) => span.parentSpanId === server.spanId)
      expect(children.map((span) => span.name).sort()).toEqual(["boom", "ok", "outage", "wait"])
      for (const span of children) expect(span.traceId).toBe(server.traceId)
    }
    const unexpected = output.split("\n").filter((line) => line.includes('"event":"unexpected_error"'))
    expect(unexpected.length).toBeGreaterThanOrEqual(20)
    const boom = unexpected.map((line) => JSON.parse(line)).find((event) => event.procedure === "boom")
    expect(boom.errorClass).toBe("RangeError")
    expect(boom.frames[0]).toMatch(/telemetry-bundle-entry\.js:\d+:\d+$/)
    expect(output).not.toContain("synthetic throw for source maps")
  }, 60_000)
})
