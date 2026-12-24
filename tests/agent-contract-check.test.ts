import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { initTRPC } from "@trpc/server"
import { afterAll, describe, expect, it } from "vitest"
import { z } from "zod/v4"
import { scanSource } from "../scripts/agents/contract/consumers"
import {
  buildManifest,
  diffManifests,
  invariantProblems,
  type Manifest,
  schemaShape,
} from "../scripts/agents/contract/inventory"
import { collectResponses, sampleInput } from "../scripts/agents/contract/responses"
import { check, PINS, readPins } from "../scripts/agents/contract-check"

const ROOT = join(import.meta.dirname, "..")
const scratch = mkdtempSync(join(tmpdir(), "agent-contract-"))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

type Meta = { policy?: Record<string, { scope: string; permission?: string }>; audit?: Record<string, unknown> }
const t = initTRPC.meta<Meta>().create()
const bot = { policy: { service: { scope: "backend:tg:read" } } }

/** A router like the backend's; `variant` seeds one defect at a time. */
function router(variant: "good" | "no-policy" | "unrecorded" | "extra-field") {
  return t.router({
    groups: t.router({
      get: t.procedure
        .meta(bot)
        .input(z.object({ id: z.number(), tag: z.string().optional() }))
        .query(() => (variant === "extra-field" ? { id: 1, title: "a", inviteLink: "x" } : { id: 1, title: "a" })),
      hide: t.procedure
        .meta(variant === "unrecorded" ? bot : { ...bot, audit: { capture: "full", fields: ["id"] } })
        .input(z.object({ id: z.number() }))
        .mutation(() => true),
      list: (variant === "no-policy" ? t.procedure : t.procedure.meta(bot)).query(() => []),
    }),
  })
}

async function manifestOf(variant: Parameters<typeof router>[0]): Promise<Manifest> {
  const r = router(variant)
  const manifest = buildManifest(r, ["POST /public/webhooks/github"])
  await collectResponses(r as never, manifest)
  return manifest
}

describe("seeded contract failures", () => {
  it("passes the unchanged contract", async () => {
    const baseline = await manifestOf("good")
    expect(check(baseline, await manifestOf("good"))).toEqual({ ok: true, problems: [], differences: [] })
  })

  it("fails a procedure without a policy", async () => {
    const result = check(await manifestOf("good"), await manifestOf("no-policy"))
    expect(result.ok).toBe(false)
    expect(result.problems).toEqual([expect.objectContaining({ path: "groups.list", kind: "missing-policy" })])
  })

  it("fails a mutation without an audit option, whatever the baseline says", async () => {
    const unrecorded = await manifestOf("unrecorded")
    const result = check(unrecorded, unrecorded)
    expect(result.ok).toBe(false)
    expect(result.problems).toEqual([expect.objectContaining({ path: "groups.hide", kind: "unrecorded-mutation" })])
  })

  it("fails an extra field in a bot response", async () => {
    const result = check(await manifestOf("good"), await manifestOf("extra-field"))
    expect(result.ok).toBe(false)
    expect(result.differences).toEqual([
      { path: "groups.get", kind: "bot-field-added", detail: "service now receives inviteLink" },
    ])
  })
})

describe("the backend's contract", () => {
  const written = join(scratch, "current.json")
  const run = (...args: string[]) =>
    execFileSync("bun", ["scripts/agents/contract-check.ts", ...args], {
      cwd: ROOT,
      encoding: "utf8",
      env: { PATH: process.env.PATH },
    })

  it("matches the reviewed baseline", { timeout: 60_000 }, () => {
    const result = JSON.parse(run("--json", "--write", written))
    expect(result).toMatchObject({ ok: true, problems: [], differences: [] })
  })

  it("fails the same three seeded defects on the real manifest", { timeout: 60_000 }, () => {
    const current = JSON.parse(readFileSync(written, "utf8")) as Manifest
    const seeded = structuredClone(current)
    const query = Object.entries(seeded.procedures).find(([, entry]) => entry.type === "query")?.[0] as string
    const mutation = Object.entries(seeded.procedures).find(
      ([, entry]) => entry.type === "mutation" && entry.audit?.capture === "full"
    )?.[0] as string
    const botRead = Object.entries(seeded.procedures).find(
      ([, entry]) => typeof (entry.responses?.service as Record<string, unknown> | undefined)?.["[]"] === "object"
    )?.[0] as string
    ;(seeded.procedures[query] as { policy: unknown }).policy = null
    ;(seeded.procedures[mutation] as { audit: unknown }).audit = null
    const response = seeded.procedures[botRead]?.responses?.service as { "[]": Record<string, string> }
    response["[]"] = { ...response["[]"], extraField: "string" }

    const kinds = new Set([
      ...invariantProblems(seeded).map((problem) => problem.kind),
      ...diffManifests(current, seeded).map((difference) => difference.kind),
    ])
    expect(kinds).toEqual(
      new Set(["missing-policy", "unrecorded-mutation", "changed-policy", "changed-audit", "bot-field-added"])
    )
    expect(check(current, seeded).ok).toBe(false)
  })
})

describe("inventory helpers", () => {
  it("reads the consumer pins that consumers:check replays", () => {
    const pins = readPins(readFileSync(join(ROOT, PINS), "utf8"))
    expect(pins.map((pin) => pin.name)).toEqual(["admin", "web", "telegram"])
    for (const pin of pins) {
      expect(pin.sha).toMatch(/^[0-9a-f]{40}$/)
      expect(pin.include).toEqual(["src"])
    }
  })

  it("describes Zod schemas by key and leaf type", () => {
    const schema = z.object({
      id: z.number(),
      tags: z.array(z.string()).optional(),
      kind: z.enum(["a", "b"]),
      nested: z.object({ at: z.date().nullable() }),
    })
    expect(schemaShape(schema)).toEqual({
      id: "number",
      kind: "enum(a|b)",
      nested: { at: "date" },
      "tags?": { "[]": "string" },
    })
    expect(sampleInput(schema)).toEqual({ id: 1, kind: "a", nested: { at: new Date(0) } })
    expect(z.object({ email: z.email() }).parse(sampleInput(z.object({ email: z.email() })))).toBeTruthy()
  })

  it("finds typed calls, string paths, missing procedures and uses to review in consumer source", () => {
    const procedures = new Set(["tg.users.get", "web.faqs.getAllFaqs"])
    const source = [
      "const user = await trpc.tg.users.get.query({ telegramId })",
      'const faqs = await client.query("web.faqs.getAllFaqs")',
      "await api.tg.users.removed.mutate({})",
      "const anyClient = trpc as any",
      "const result = await backend[path].query()",
    ].join("\n")
    const result = scanSource("src/x.ts", source, procedures, new Set(["tg", "web"]))
    expect(result.resolved).toEqual(["tg.users.get", "web.faqs.getAllFaqs"])
    expect(result.missing).toEqual([expect.objectContaining({ line: 3, procedure: "tg.users.removed" })])
    expect(result.unresolved.map((use) => [use.line, use.why])).toEqual([
      [4, "cast near a client"],
      [5, "computed access on a client"],
    ])
  })
})
