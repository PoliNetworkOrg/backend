import { execFileSync } from "node:child_process"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { checkSource, judge } from "../scripts/agents/architecture/rules"

const ROOT = join(import.meta.dirname, "..")
const rules = (file: string, source: string) => checkSource(file, source).map((finding) => finding.rule)

describe("architecture rules", () => {
  it("rejects server entry imports in domain code, and allows them in the entry points", () => {
    expect(rules("src/routers/tg/x.ts", 'import { WSS } from "@/server"')).toEqual(["server-entry-import"])
    expect(rules("src/people/x.ts", 'import { app } from "../server"')).toEqual(["server-entry-import"])
    expect(rules("src/people/x.ts", 'import { WSS } from "@/websocket/registry"')).toEqual([])
    expect(rules("src/server.ts", 'import { appRouter } from "./routers"')).toEqual([])
  })

  it("keeps Effect runtimes at host boundaries", () => {
    const run = 'import * as Effect from "effect/Effect"\nawait Effect.runPromise(program)'
    expect(rules("src/associations/delivery.ts", run)).toEqual(["runtime-outside-host"])
    expect(rules("src/associations/delivery.ts", "const rt = ManagedRuntime.make(layer)")).toEqual([
      "runtime-outside-host",
    ])
    expect(rules("src/runtime/index.ts", run)).toEqual([])
    expect(rules("src/server.ts", run)).toEqual([])
    expect(rules("tests/x.test.ts", run)).toEqual([])
  })

  it("keeps Effect out of what the npm declarations are built from", () => {
    expect(rules("src/routers/tg/users.ts", 'import type * as Effect from "effect/Effect"')).toEqual([
      "effect-in-public-surface",
    ])
    expect(rules("src/people/contract.ts", 'import { Schema } from "effect"')).toEqual(["effect-in-public-surface"])
    expect(rules("src/runtime/delivery.ts", 'import * as Effect from "effect/Effect"')).toEqual([])
  })

  it("rejects raw causes in telemetry, and accepts bounded codes", () => {
    expect(rules("src/x.ts", 'span.setAttribute("error", error.message)')).toEqual(["raw-cause-in-telemetry"])
    expect(rules("src/x.ts", "observeCall({ procedure, outcome, cause: err })")).toEqual(["raw-cause-in-telemetry"])
    expect(rules("src/x.ts", 'span.setAttribute("error.class", errorClass(error.name))')).toEqual([])
    expect(rules("src/x.ts", 'store.addEvent({ type: "failed", data: { error } })')).toEqual([])
  })

  it("rejects unbounded retries and retries around writes", () => {
    expect(rules("src/x.ts", "program.pipe(Effect.retry(Schedule.exponential(10)))")).toEqual(["unbounded-retry"])
    expect(rules("src/x.ts", "read.pipe(Effect.retry({ times: 3 }))")).toEqual([])
    expect(rules("src/x.ts", "db.insert(rows).pipe(Effect.retry({ times: 3 }))")).toEqual(["retry-around-write"])
    expect(rules("src/x.ts", "Effect.retry(sendMail(message), { times: 2 })")).toEqual(["retry-around-write"])
  })
})

describe("exceptions", () => {
  const finding = (line: number) => ({ rule: "server-entry-import" as const, file: "src/a.ts", line, text: "" })
  const exception = { rule: "server-entry-import" as const, file: "src/a.ts", count: 1, owner: "A6", why: "legacy" }

  it("allows the recorded count and fails growth", () => {
    expect(judge([finding(1)], [exception]).added).toEqual([])
    expect(judge([finding(1), finding(9)], [exception]).added).toEqual([finding(9)])
    expect(judge([finding(1)], []).added).toEqual([finding(1)])
  })

  it("reports exceptions to lower", () => {
    expect(judge([], [exception]).stale).toEqual([{ ...exception, now: 0 }])
    expect(judge([], [exception], new Set(["src/other.ts"])).stale).toEqual([])
  })

  it("passes on the repository with its recorded exceptions", { timeout: 60_000 }, () => {
    const out = JSON.parse(
      execFileSync("bun", ["scripts/agents/architecture-check.ts", "--json"], { cwd: ROOT, encoding: "utf8" })
    )
    expect(out.ok).toBe(true)
    expect(out.checked).toBeGreaterThan(200)
  })
})
