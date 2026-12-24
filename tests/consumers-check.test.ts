import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { parseCli } from "../scripts/consumers/cli"
import { breakingChanges, diffContracts, type Procedure, readContract } from "../scripts/consumers/contract"
import { acceptScan, type ConsumerPin } from "../scripts/consumers/index"
import { exportedNames, inspectModuleText, inspectPackageDir } from "../scripts/consumers/package"
import { newErrors, parseTscErrors, peerWarnings, swapDeclarations } from "../scripts/consumers/replay"
import { judgeScan, scanSource, scanText, usedProcedures } from "../scripts/consumers/scan"

const ROOT = join(import.meta.dirname, "..")
const FIXTURE = join(ROOT, "tests/fixtures/consumers/router.d.ts")
const PEERS = ["@polinetwork/auth-kit", "@trpc/server", "socket.io-client", "zod"]

const temps: string[] = []
async function temp() {
  const dir = await mkdtemp(join(tmpdir(), "consumers-check-"))
  temps.push(dir)
  return dir
}
afterEach(async () => {
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe("package inspection", () => {
  it("accepts declarations that import only the peers", () => {
    const text = `import * as _trpc_server from '@trpc/server';\nimport { z } from 'zod';\nimport { Socket } from 'socket.io-client';`
    expect(inspectModuleText("dist/index.d.ts", text, PEERS).leaks).toEqual([])
  })

  it("flags Effect, server modules, Node built-ins and unlisted modules in declarations", () => {
    const text = [
      `import { Effect } from "effect";`,
      `import type { PgTable } from "drizzle-orm/pg-core";`,
      `type Db = import("pg").Pool;`,
      `import { Readable } from "node:stream";`,
      `import type { Dayjs } from "dayjs";`,
      `declare function load(): Effect.Effect<number, never, never>;`,
      `export * from "./missing";`,
    ].join("\n")
    const leaks = inspectModuleText("dist/index.d.ts", text, PEERS, new Set(["dist/index.d.ts"])).leaks
    expect(leaks.map((leak) => `${leak.kind} ${leak.specifier}`).sort()).toEqual([
      "effect Effect.Effect",
      "effect effect",
      "node-builtin node:stream",
      "relative-import ./missing",
      "server-module drizzle-orm/pg-core",
      "server-module pg",
      "unlisted-import dayjs",
    ])
  })

  it("does not take a peer's name prefix for the peer", () => {
    const leaks = inspectModuleText("dist/index.js", `import "socket.io"; import "zodiac";`, PEERS).leaks
    expect(leaks.map((leak) => leak.specifier)).toEqual(["socket.io", "zodiac"])
  })

  it("reads exported names from a bundle and a declaration entry", () => {
    expect(
      exportedNames(
        `export { type AppRouter, type Identity as PeopleIdentity, TRPC_PATH };\nexport declare const X: 1;`
      )
    ).toEqual(["AppRouter", "PeopleIdentity", "TRPC_PATH", "X"])
  })

  it("reports export targets missing from the tarball and a leaked import", async () => {
    const dir = await temp()
    await mkdir(join(dir, "dist"))
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({
        name: "@polinetwork/backend",
        version: "0.0.0",
        main: "dist/index.cjs",
        types: "dist/index.d.ts",
        exports: { ".": { import: "./dist/index.js", types: "./dist/index.d.ts" } },
        peerDependencies: { zod: "^4" },
      })
    )
    await writeFile(join(dir, "dist/index.js"), `var TRPC_PATH = "/api/trpc";\nexport { TRPC_PATH };`)
    await writeFile(join(dir, "dist/index.d.ts"), `import { Pool } from "pg";\nexport { type AppRouter, TRPC_PATH };`)
    const inspection = await inspectPackageDir(dir)
    expect(inspection.ok).toBe(false)
    expect(inspection.problems).toEqual([
      "main points to missing dist/index.cjs",
      "dist/index.d.ts: server-module pg (imports a server-only module)",
    ])
    expect(inspection.typeExports).toEqual(["AppRouter", "TRPC_PATH"])
  })
})

describe("contract", () => {
  it("reads every procedure of an emitted AppRouter with its kind and output fields", () => {
    const contract = readContract(FIXTURE)
    expect(contract.diagnostics).toEqual([])
    expect(contract.procedures.map(({ path, kind, outputFields }) => ({ path, kind, outputFields }))).toEqual([
      { path: "tg.groups.count", kind: "query", outputFields: ["count"] },
      { path: "tg.groups.getAll", kind: "query", outputFields: ["link", "telegramId", "title"] },
      { path: "web.reports.resolve", kind: "mutation", outputFields: ["at", "error", "resolved"] },
    ])
  })

  it("fingerprints structurally, so a field added to a list's element changes the output", async () => {
    const dir = await temp()
    await symlink(join(ROOT, "node_modules"), join(dir, "node_modules"), "dir")
    const fixture = await readFile(FIXTURE, "utf8")
    const changed = fixture
      .replace("link: string | null }[]", "link: string | null; hide: boolean }[]")
      .replace("count: _trpc_server.TRPCQueryProcedure", "count: _trpc_server.TRPCMutationProcedure")
      .replace(/ {8}resolve: [\s\S]*?\}>\n/, "")
    await writeFile(join(dir, "router.d.ts"), changed)
    const before = readContract(FIXTURE).procedures
    const after = readContract(join(dir, "router.d.ts")).procedures
    const diff = diffContracts(before, after)
    expect(diff).toEqual({
      added: [],
      removed: ["web.reports.resolve"],
      kindChanged: [{ path: "tg.groups.count", before: "query", after: "mutation" }],
      inputChanged: [],
      outputChanged: [{ path: "tg.groups.getAll", fieldsAdded: ["hide"], fieldsRemoved: [] }],
    })
    expect(breakingChanges(diff)).toEqual([
      "removed web.reports.resolve",
      "tg.groups.count changed from query to mutation",
    ])
    expect(diffContracts(before, readContract(FIXTURE).procedures).outputChanged).toEqual([])
  })
})

const PROCEDURES: Procedure[] = [
  { path: "people.persons.list", kind: "query", input: "", output: "", outputFields: [] },
  { path: "people.persons.update", kind: "mutation", input: "", output: "", outputFields: [] },
  { path: "web.acknowledgements.list", kind: "query", input: "", output: "", outputFields: [] },
  { path: "tg.groups.getAll", kind: "query", input: "", output: "", outputFields: [] },
]
const PATHS = new Set(PROCEDURES.map((procedure) => procedure.path))

describe("consumer scan", () => {
  it("finds literal and helper string calls, typed calls and client casts", () => {
    const text = `
const client = createUntypedBackendClient(token)
const query = async <T, I>(path: string, input: I, schema: z.ZodType<T>) =>
  schema.parse(await client.query(\`people.\${path}\`, input))
const mutate = async <I>(path: string, input?: I) => {
  await client.mutation(\`people.\${path}\`, input)
}
export const api = {
  list: () => query("persons.list", undefined, rows),
  update: (input) => mutate("persons.update", input),
  thanks: async () => schema.parse(await client.query("web.acknowledgements.list", undefined)),
  groups: () => context.backend.tg.groups.getAll.query(),
  legacy: () => (trpc as unknown as LegacyClient).tg.groups.old.query(),
  history: () => (backend.tg.users as UsersWithHistory).getCreationHistory.query(),
}
const label = "a" as const
`
    const scan = scanText("src/api.ts", text, PATHS)
    expect(scan.stringCalls.map((call) => `${call.via} ${call.kind} ${call.path}`)).toEqual([
      "literal query web.acknowledgements.list",
      "helper query people.persons.list",
      "helper mutation people.persons.update",
    ])
    expect(scan.typedCalls.map((call) => call.path)).toEqual(["tg.groups.getAll"])
    expect(scan.casts.map((cast) => cast.expression)).toEqual([
      "trpc as unknown as LegacyClient",
      "backend.tg.users as UsersWithHistory",
    ])
  })

  it("follows a path helper another file exports", async () => {
    const dir = await temp()
    await mkdir(join(dir, "src/lib"), { recursive: true })
    await writeFile(
      join(dir, "src/lib/backend.server.ts"),
      `const untyped = createTRPCUntypedClient({ links })\nexport function callBackend(path: string) {\n  return untyped.query(path)\n}\n`
    )
    await writeFile(join(dir, "src/thanks.ts"), `export const load = () => callBackend("web.acknowledgements.list")\n`)
    await writeFile(join(dir, "src/thanks.test.ts"), `callBackend("not.scanned")\n`)
    const scan = await scanSource(dir, ["src"], PATHS)
    expect(scan.stringCalls).toEqual([
      { file: "src/thanks.ts", line: 1, path: "web.acknowledgements.list", kind: "query", via: "helper" },
    ])
  })

  it("reports a template call it cannot resolve as dynamic", () => {
    const scan = scanText("src/x.ts", `client.mutation(\`people.\${segments.join(".")}\`)\n`, PATHS)
    expect(scan.stringCalls).toEqual([])
    const unresolved = scanText("src/x.ts", `await client.mutation(\`people.\${path}\`, input)\n`, PATHS)
    expect(unresolved.stringCalls).toEqual([
      { file: "src/x.ts", line: 1, path: null, kind: "mutation", via: "dynamic" },
    ])
  })

  it("judges calls against the candidate and the reviewed inventory", () => {
    const text = [
      `client.query("people.persons.list")`,
      `client.query("people.persons.update")`,
      `client.query("web.events.list")`,
      `client.query("web.future.list")`,
      `trpc as unknown as FutureClient`,
    ].join("\n")
    const scan = scanText("src/a.ts", text, PATHS)
    const verdict = judgeScan(scan, PROCEDURES, {
      stringCalls: ["query people.persons.list", "query web.future.list", "query gone.call"],
      casts: [],
      missingAllowed: { "web.future.list": "feature-detected: NOT_FOUND falls back" },
    })
    expect(verdict.missing).toEqual([
      { key: "query people.persons.update", at: "src/a.ts:2", reason: "the candidate declares a mutation" },
      { key: "query web.events.list", at: "src/a.ts:3", reason: "the candidate has no such procedure" },
    ])
    expect(verdict.unreviewedCalls).toEqual(["query people.persons.update", "query web.events.list"])
    expect(verdict.unreviewedCasts).toEqual(["src/a.ts: trpc as unknown as FutureClient"])
    expect(verdict.stale).toEqual(["query gone.call"])
    expect(verdict.typable).toEqual(["query people.persons.list"])
    expect([...usedProcedures(scan)].sort()).toEqual([
      "people.persons.list",
      "people.persons.update",
      "web.events.list",
      "web.future.list",
    ])
  })

  it("writes the scan into a pin's reviewed inventory", () => {
    const pin = { reviewed: { stringCalls: [], casts: [], missingAllowed: {} } } as unknown as ConsumerPin
    acceptScan(pin, scanText("src/a.ts", `client.query("tg.groups.getAll")\nclient as any`, PATHS))
    expect(pin.reviewed).toEqual({
      stringCalls: ["query tg.groups.getAll"],
      casts: ["src/a.ts: client as any"],
      missingAllowed: {},
    })
  })
})

describe("replay", () => {
  it("parses tsc and tsgo errors and keeps only the new ones", () => {
    const baseline = parseTscErrors(
      "src/a.ts(3,5): error TS2322: Type 'string' is not assignable to type 'number'.\nFound 1 error."
    )
    const candidate = parseTscErrors(
      [
        "src/a.ts(3,5): error TS2322: Type 'string' is not assignable to type 'number'.",
        "src/features/audit-log/audit-labels.ts:15:14 - error TS2739: Type '{ tg: string; }' is missing the following properties",
        "error TS5083: Cannot read file 'tsconfig.base.json'.",
      ].join("\n")
    )
    expect(candidate.map((error) => `${error.file}:${error.line} ${error.code}`)).toEqual([
      "src/a.ts:3 TS2322",
      "src/features/audit-log/audit-labels.ts:15 TS2739",
      "-:0 TS5083",
    ])
    expect(newErrors(baseline, candidate).map((error) => error.code)).toEqual(["TS2739", "TS5083"])
  })

  it("collects pnpm's peer warnings", () => {
    const output = [
      "Progress: resolved 1, reused 0",
      " WARN  Issues with peer dependencies found",
      ".",
      "└─┬ @polinetwork/backend 0.18.1",
      "  └── ✕ unmet peer zod@^4.1.11: found 3.25.0",
      "Done in 2s",
    ].join("\n")
    expect(peerWarnings(output)).toEqual([
      "└── ✕ unmet peer zod@^4.1.11: found 3.25.0",
      "└─┬ @polinetwork/backend 0.18.1",
    ])
  })

  it("swaps declarations without writing through pnpm's hard links into its store", async () => {
    const dir = await temp()
    const store = join(dir, "store")
    const installed = join(
      dir,
      "consumer/node_modules/.pnpm/@polinetwork+backend@13.3.0/node_modules/@polinetwork/backend"
    )
    const candidate = join(dir, "candidate/package")
    await mkdir(store, { recursive: true })
    await mkdir(join(installed, "dist"), { recursive: true })
    await mkdir(join(candidate, "dist"), { recursive: true })
    await mkdir(join(dir, "consumer/node_modules/@polinetwork"), { recursive: true })
    await symlink(installed, join(dir, "consumer/node_modules/@polinetwork/backend"), "dir")
    await writeFile(join(store, "index.d.ts"), "export type Old = 1\n")
    await link(join(store, "index.d.ts"), join(installed, "dist/index.d.ts"))
    await writeFile(join(installed, "dist/index.js"), "export {}\n")
    await writeFile(join(candidate, "dist/index.d.ts"), "export type New = 2\n")
    await writeFile(join(candidate, "dist/index.js"), "export const changed = true\n")

    expect(await swapDeclarations(join(dir, "consumer"), candidate)).toEqual(["index.d.ts"])
    expect(await readFile(join(installed, "dist/index.d.ts"), "utf8")).toBe("export type New = 2\n")
    expect(await readFile(join(store, "index.d.ts"), "utf8")).toBe("export type Old = 1\n")
    expect(await readFile(join(installed, "dist/index.js"), "utf8")).toBe("export {}\n")
  })
})

describe("cli", () => {
  it("defaults to both modes and cheap builds", () => {
    const parsed = parseCli([])
    expect(parsed.command).toBe("check")
    expect(parsed.modes).toEqual(["declarations", "tarball"])
    expect(parsed.build).toBe("cheap")
    expect(parseCli(["inspect", "--mode", "declarations"]).modes).toEqual(["declarations"])
    expect(() => parseCli(["--mode", "wrong"])).toThrow("unknown mode")
    expect(() => parseCli(["deploy"])).toThrow("unknown command")
  })
})
