/**
 * The backend's tRPC contract as data: every procedure's path, type, policy, audit option, input and output keys, and
 * the keys bot callers actually receive from a synthetic fixture. No values: only key names and leaf types.
 *
 * Pure helpers: they take a router object and never import the app, so tests can feed them small routers.
 */

/** Key names and leaf types. Objects map keys (`name?` when optional) to shapes; arrays are `{ "[]": shape }`. */
export type Shape = string | { [key: string]: Shape } | { anyOf: Shape[] }

export type PolicyEntry = { scope: string[]; permission: string | null }
export type ProcedureEntry = {
  type: string
  policy: Partial<Record<"service" | "telegram" | "user", PolicyEntry>> | null
  audit: { capture: string; fields?: string[]; why?: string; target?: boolean; action?: string } | null
  input: Shape | null
  output: Shape | null
  /** What a bot actor got back from a synthetic call: a shape, or the error code it got. */
  responses?: Partial<Record<"service" | "telegram", Shape | { error: string }>>
}
export type Manifest = {
  version: 1
  publicRoutes: string[]
  procedures: Record<string, ProcedureEntry>
}

type ProcedureDef = {
  _def: {
    type: string
    meta?: {
      policy?: Record<string, { scope: string | readonly string[]; permission?: string }>
      audit?: Record<string, unknown>
    }
    inputs?: unknown[]
    output?: unknown
  }
}

/** The router walker the router tests use: every procedure by dotted path. */
export function procedureEntries(router: unknown): Array<[string, ProcedureDef]> {
  const procedures = (router as { _def: { procedures: Record<string, ProcedureDef> } })._def.procedures
  return Object.entries(procedures).sort(([a], [b]) => a.localeCompare(b))
}

type ZodLike = { _zod?: { def: Record<string, unknown> } }
const WRAPPERS = new Set(["optional", "nullable", "default", "prefault", "readonly", "catch", "nonoptional", "success"])

/** The key shape of a Zod 4 schema. Unknown schemas (FormData, custom) are named by their type. */
export function schemaShape(schema: unknown, depth = 0): Shape {
  const def = (schema as ZodLike)?._zod?.def
  if (!def) return "unknown"
  if (depth > 8) return "…"
  const type = def.type as string
  if (WRAPPERS.has(type)) return schemaShape(def.innerType, depth)
  if (type === "pipe")
    return schemaShape(def.out && (def.out as ZodLike)._zod?.def.type !== "transform" ? def.out : def.in, depth)
  if (type === "lazy") return schemaShape((def.getter as () => unknown)(), depth + 1)
  if (type === "object") {
    const shape: Record<string, Shape> = {}
    for (const [key, child] of Object.entries(def.shape as Record<string, unknown>)) {
      const optional = ["optional", "default", "prefault"].includes((child as ZodLike)._zod?.def.type as string)
      shape[optional ? `${key}?` : key] = schemaShape(child, depth + 1)
    }
    return sortShape(shape)
  }
  if (type === "array") return { "[]": schemaShape(def.element, depth + 1) }
  if (type === "record") return { "{}": schemaShape(def.valueType, depth + 1) }
  if (type === "union") return { anyOf: (def.options as unknown[]).map((option) => schemaShape(option, depth + 1)) }
  if (type === "intersection") {
    const left = schemaShape(def.left, depth + 1)
    const right = schemaShape(def.right, depth + 1)
    return typeof left === "object" && typeof right === "object" && !("anyOf" in left) && !("anyOf" in right)
      ? sortShape({ ...left, ...right })
      : { anyOf: [left, right] }
  }
  if (type === "enum")
    return `enum(${Object.keys(def.entries as object)
      .sort()
      .join("|")})`
  if (type === "literal") return `literal(${(def.values as unknown[]).map((value) => JSON.stringify(value)).join("|")})`
  return type
}

/** The key shape of an actual value. Arrays take the union of their elements' keys. */
export function valueShape(value: unknown, depth = 0): Shape {
  if (value === null) return "null"
  if (value === undefined) return "undefined"
  if (value instanceof Date) return "date"
  if (depth > 8) return "…"
  if (Array.isArray(value)) {
    const merged = value.reduce<Shape | null>((acc, item) => mergeShapes(acc, valueShape(item, depth + 1)), null)
    return { "[]": merged ?? "empty" }
  }
  if (typeof value === "object") {
    const shape: Record<string, Shape> = {}
    for (const [key, child] of Object.entries(value)) shape[key] = valueShape(child, depth + 1)
    return sortShape(shape)
  }
  return typeof value
}

function mergeShapes(a: Shape | null, b: Shape): Shape {
  if (a === null) return b
  if (typeof a === "object" && typeof b === "object" && !("anyOf" in a) && !("anyOf" in b)) {
    const merged: Record<string, Shape> = { ...a }
    for (const [key, value] of Object.entries(b))
      merged[key] = key in merged ? mergeShapes(merged[key] as Shape, value) : value
    return sortShape(merged)
  }
  return JSON.stringify(a) === JSON.stringify(b) ? a : a
}

function sortShape(shape: Record<string, Shape>): Record<string, Shape> {
  return Object.fromEntries(Object.entries(shape).sort(([a], [b]) => a.localeCompare(b)))
}

export function describeProcedure(def: ProcedureDef): ProcedureEntry {
  const meta = def._def.meta
  const policy = meta?.policy
    ? Object.fromEntries(
        Object.entries(meta.policy)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([kind, rule]) => [
            kind,
            {
              scope: (typeof rule.scope === "string" ? [rule.scope] : [...rule.scope]).sort(),
              permission: rule.permission ?? null,
            },
          ])
      )
    : null
  const option = meta?.audit
  const audit = option
    ? {
        capture: String(option.capture),
        ...(Array.isArray(option.fields) ? { fields: [...(option.fields as string[])].sort() } : {}),
        ...(typeof option.why === "string" ? { why: option.why } : {}),
        ...(typeof option.target === "function" ? { target: true } : {}),
        ...(typeof option.action === "string" ? { action: option.action } : {}),
      }
    : null
  const inputs = def._def.inputs ?? []
  return {
    type: def._def.type,
    policy,
    audit,
    input:
      inputs.length === 0
        ? null
        : inputs.length === 1
          ? schemaShape(inputs[0])
          : { anyOf: inputs.map((input) => schemaShape(input)) },
    output: def._def.output ? schemaShape(def._def.output) : null,
  }
}

/**
 * The manifest keeps policies and audit options for every procedure, and wire shapes only where a bot or the website
 * calls: dashboard-only shapes reach Admin through the package's declarations, which its typecheck already compares.
 */
export function buildManifest(router: unknown, publicRoutes: readonly string[] = []): Manifest {
  const procedures = procedureEntries(router).map(([path, def]): [string, ProcedureEntry] => {
    const entry = describeProcedure(def)
    if (entry.policy && !entry.policy.service && !entry.policy.telegram)
      return [path, { ...entry, input: null, output: null }]
    return [path, entry]
  })
  return { version: 1, publicRoutes: [...publicRoutes].sort(), procedures: Object.fromEntries(procedures) }
}

export type Problem = {
  path: string
  kind: "missing-policy" | "unrecorded-mutation" | "unexplained-none"
  message: string
}

/** Rules no baseline can waive: every procedure has a policy, every mutation an audit option, `none` says why. */
export function invariantProblems(manifest: Manifest): Problem[] {
  const problems: Problem[] = []
  for (const [path, entry] of Object.entries(manifest.procedures)) {
    if (!entry.policy || Object.keys(entry.policy).length === 0)
      problems.push({
        path,
        kind: "missing-policy",
        message: `${path} has no policy: build it with policy(...) from src/trpc.ts`,
      })
    if (entry.type === "mutation" && !entry.audit)
      problems.push({
        path,
        kind: "unrecorded-mutation",
        message: `${path} is a mutation without an audit option: add audit.full(), audit.minimal() or audit.none(why)`,
      })
    if (entry.audit?.capture === "none" && !entry.audit.why?.trim())
      problems.push({ path, kind: "unexplained-none", message: `${path} uses audit.none without a reason` })
  }
  return problems
}

export type Difference = {
  path: string
  kind:
    | "added-procedure"
    | "removed-procedure"
    | "changed-type"
    | "changed-policy"
    | "changed-audit"
    | "changed-input"
    | "changed-output"
    | "bot-field-added"
    | "bot-field-removed"
    | "changed-bot-response"
    | "changed-public-routes"
  detail: string
}

function flatten(shape: Shape | null | undefined, prefix = ""): Map<string, string> {
  const out = new Map<string, string>()
  if (shape === null || shape === undefined) return out
  if (typeof shape === "string") {
    out.set(prefix || "(value)", shape)
    return out
  }
  if ("anyOf" in shape && Array.isArray(shape.anyOf)) {
    out.set(prefix || "(value)", `anyOf:${JSON.stringify(shape.anyOf)}`)
    return out
  }
  for (const [key, child] of Object.entries(shape)) {
    const name = key.replace(/\?$/, "")
    const path = prefix ? `${prefix}.${name}` : name
    if (typeof child === "string") out.set(path, child)
    else for (const [nested, leaf] of flatten(child, path)) out.set(nested, leaf)
  }
  return out
}

function canonical(input: unknown): unknown {
  if (Array.isArray(input)) return input.map(canonical)
  if (!input || typeof input !== "object") return input
  return Object.fromEntries(
    Object.entries(input)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, child]) => [key, canonical(child)])
  )
}

const same = (a: unknown, b: unknown) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b))

/** Every difference between a reviewed baseline and the current manifest. Each one needs a baseline update. */
export function diffManifests(baseline: Manifest, current: Manifest): Difference[] {
  const differences: Difference[] = []
  if (!same(baseline.publicRoutes, current.publicRoutes))
    differences.push({
      path: "(public routes)",
      kind: "changed-public-routes",
      detail: `${baseline.publicRoutes.join(", ")} -> ${current.publicRoutes.join(", ")}`,
    })
  const paths = new Set([...Object.keys(baseline.procedures), ...Object.keys(current.procedures)])
  for (const path of [...paths].sort()) {
    const before = baseline.procedures[path]
    const after = current.procedures[path]
    if (!before) {
      differences.push({ path, kind: "added-procedure", detail: `new ${after?.type}` })
      continue
    }
    if (!after) {
      differences.push({
        path,
        kind: "removed-procedure",
        detail: `${before.type} removed: check the consumer inventory`,
      })
      continue
    }
    if (before.type !== after.type)
      differences.push({ path, kind: "changed-type", detail: `${before.type} -> ${after.type}` })
    if (!same(before.policy, after.policy))
      differences.push({
        path,
        kind: "changed-policy",
        detail: `${JSON.stringify(before.policy)} -> ${JSON.stringify(after.policy)}`,
      })
    if (!same(before.audit, after.audit))
      differences.push({
        path,
        kind: "changed-audit",
        detail: `${JSON.stringify(before.audit)} -> ${JSON.stringify(after.audit)}`,
      })
    if (!same(before.input, after.input))
      differences.push({ path, kind: "changed-input", detail: "input keys changed" })
    if (!same(before.output, after.output))
      differences.push({ path, kind: "changed-output", detail: "output keys changed" })
    for (const actor of ["service", "telegram"] as const) {
      const was = before.responses?.[actor]
      const now = after.responses?.[actor]
      if (same(was, now)) continue
      const isError = (shape: unknown) => typeof shape === "object" && shape !== null && "error" in shape
      if (was === undefined || now === undefined || isError(was) || isError(now)) {
        differences.push({
          path,
          kind: "changed-bot-response",
          detail: `${actor}: ${JSON.stringify(was)} -> ${JSON.stringify(now)}`,
        })
        continue
      }
      const wasKeys = flatten(was as Shape)
      const nowKeys = flatten(now as Shape)
      const added = [...nowKeys.keys()].filter((key) => !wasKeys.has(key))
      const removed = [...wasKeys.keys()].filter((key) => !nowKeys.has(key))
      if (added.length)
        differences.push({ path, kind: "bot-field-added", detail: `${actor} now receives ${added.join(", ")}` })
      if (removed.length)
        differences.push({
          path,
          kind: "bot-field-removed",
          detail: `${actor} no longer receives ${removed.join(", ")}`,
        })
      if (!added.length && !removed.length)
        differences.push({ path, kind: "changed-bot-response", detail: `${actor}: field types changed` })
    }
  }
  return differences
}

/** Stable JSON for the checked-in baseline: sorted keys. The CLI then formats it with Biome like every other file. */
export function stringifyManifest(manifest: Manifest): string {
  return `${JSON.stringify(canonical(manifest), null, 2)}\n`
}
