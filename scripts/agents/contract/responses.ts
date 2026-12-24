import type { Manifest, Shape } from "./inventory"
import { procedureEntries, valueShape } from "./inventory"

type ZodLike = { _zod?: { def: Record<string, unknown> } }

/** A small valid value for a Zod 4 schema: required keys only, the first enum member, formats that parse. */
export function sampleInput(schema: unknown, depth = 0): unknown {
  const def = (schema as ZodLike)?._zod?.def
  if (!def || depth > 8) return undefined
  switch (def.type) {
    case "optional":
    case "default":
    case "prefault":
      return undefined
    case "nullable":
    case "readonly":
    case "catch":
    case "nonoptional":
      return sampleInput(def.innerType, depth)
    case "pipe":
      return sampleInput(def.in, depth)
    case "lazy":
      return sampleInput((def.getter as () => unknown)(), depth + 1)
    case "object": {
      const out: Record<string, unknown> = {}
      for (const [key, child] of Object.entries(def.shape as Record<string, unknown>)) {
        const value = sampleInput(child, depth + 1)
        if (value !== undefined) out[key] = value
      }
      return out
    }
    case "array":
      return []
    case "record":
      return {}
    case "union":
      return sampleInput((def.options as unknown[])[0], depth + 1)
    case "intersection":
      return { ...(sampleInput(def.left, depth + 1) as object), ...(sampleInput(def.right, depth + 1) as object) }
    case "enum":
      return Object.values(def.entries as object)[0]
    case "literal":
      return (def.values as unknown[])[0]
    case "number":
      return 1
    case "bigint":
      return 1n
    case "boolean":
      return false
    case "date":
      return new Date(0)
    case "string": {
      const format = def.format as string | undefined
      if (format === "email") return "contract@example.org"
      if (format === "uuid" || format === "guid") return "00000000-0000-4000-8000-000000000000"
      if (format === "url") return "https://example.org/"
      if (format === "datetime") return "2026-01-01T00:00:00.000Z"
      if (format === "date") return "2026-01-01"
      return "sample"
    }
    default:
      return undefined
  }
}

export type ResponseOptions = {
  /** Inputs for procedures whose generated input does not pass validation. */
  inputs?: Record<string, unknown>
  /** Per-call limit, so a handler waiting on something absent cannot stall the inventory. */
  timeoutMs?: number
  /** Called before each call, e.g. to reset fake rows. */
  beforeCall?: (path: string) => void
}

const ACTORS = {
  service: { kind: "service", client: "contract-inventory" },
  telegram: { kind: "telegram", client: "contract-inventory", sub: "usr_contract", telegramId: "1" },
} as const

/** A token context for `actor` holding the policy's scopes and every permission. */
export function botContext(kind: "service" | "telegram", scopes: readonly string[]) {
  return {
    auth: { kind: "token" as const, actor: ACTORS[kind], scopes: new Set(scopes) },
    access: {
      has: () => true,
      current: () => null,
      subjectBySub: () => undefined,
      subjectByTelegramId: () => undefined,
      status: () => ({ lastSyncAt: 1, fresh: true, generation: 1, subjects: 1 }),
    },
  }
}

/**
 * Calls every query a bot may call, once per bot actor kind in its policy, and records the shape of what came back.
 * Mutations are not called: the inventory must not depend on writes.
 */
export async function collectResponses(
  router: { createCaller: (ctx: never) => unknown },
  manifest: Manifest,
  options: ResponseOptions = {}
): Promise<void> {
  for (const [path, def] of procedureEntries(router)) {
    const entry = manifest.procedures[path]
    if (!entry || entry.type !== "query" || !entry.policy) continue
    for (const kind of ["service", "telegram"] as const) {
      const rule = entry.policy[kind]
      if (!rule) continue
      options.beforeCall?.(path)
      const caller = router.createCaller(botContext(kind, rule.scope) as never) as Record<string, unknown>
      const procedure = path.split(".").reduce<unknown>((node, key) => (node as Record<string, unknown>)?.[key], caller)
      const input = path in (options.inputs ?? {}) ? options.inputs?.[path] : sampleInput(def._def.inputs?.[0])
      let shape: Shape | { error: string }
      try {
        let timer: ReturnType<typeof setTimeout> | undefined
        const result = await Promise.race([
          (procedure as (input: unknown) => Promise<unknown>)(input),
          new Promise((_, reject) => {
            timer = setTimeout(
              () => reject(Object.assign(new Error("timeout"), { code: "TIMEOUT" })),
              options.timeoutMs ?? 2000
            )
          }),
        ]).finally(() => clearTimeout(timer))
        shape = valueShape(result)
      } catch (error) {
        shape = { error: String((error as { code?: string }).code ?? "ERROR") }
      }
      entry.responses = { ...entry.responses, [kind]: shape }
    }
  }
}
