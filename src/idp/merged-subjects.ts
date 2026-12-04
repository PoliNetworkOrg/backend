import { DB, SCHEMA } from "@/db"
import { logger } from "@/logger"

/** Merges are rare and the table is small: every instance reads it whole, at most this often. */
const TTL_MS = 60_000

type Aliases = {
  /** Merged subject → the user it belongs to now. */
  into: Map<string, string>
  /** User → the subjects merged into it. */
  former: Map<string, string[]>
}

let cache: { at: number; aliases: Aliases } | null = null
let loading: Promise<Aliases> | null = null
/** Advances on each invalidation: a read that started before one is never cached. */
let generation = 0

function index(rows: { sub: string; intoSub: string }[]): Aliases {
  const into = new Map(rows.map((row) => [row.sub, row.intoSub]))
  const former = new Map<string, string[]>()
  for (const [sub, target] of into) former.set(target, [...(former.get(target) ?? []), sub])
  return { into, former }
}

async function aliases(): Promise<Aliases> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.aliases
  if (loading) return loading
  const started = generation
  const load = DB.select({ sub: SCHEMA.COMMON.mergedSubjects.sub, intoSub: SCHEMA.COMMON.mergedSubjects.intoSub })
    .from(SCHEMA.COMMON.mergedSubjects)
    .then((rows) => {
      const fresh = index(rows)
      if (started === generation) cache = { at: Date.now(), aliases: fresh }
      return fresh
    })
    .catch((error) => {
      logger.warn({ err: error }, "[IDP] cannot read merged subjects")
      const last = cache?.aliases ?? index([])
      // Keeps the last answer for a full TTL rather than asking on every call.
      if (started === generation) cache = { at: Date.now(), aliases: last }
      return last
    })
    .finally(() => {
      if (loading === load) loading = null
    })
  loading = load
  return load
}

/** Forgets the cached aliases, after this instance applied a merge. */
export function invalidateMergedSubjects() {
  generation += 1
  cache = null
  loading = null
}

/** The user a subject belongs to now: itself, unless it was merged into another. */
export async function resolveSubject(sub: string): Promise<string> {
  return (await aliases()).into.get(sub) ?? sub
}

/** `resolveSubject` for many subjects at once. */
export async function resolveSubjects(subs: readonly string[]): Promise<Map<string, string>> {
  const { into } = await aliases()
  return new Map(subs.map((sub) => [sub, into.get(sub) ?? sub]))
}

/** The subjects merged into this user, which records of who did something may still name. */
export async function formerSubjects(sub: string): Promise<string[]> {
  return (await aliases()).former.get(sub) ?? []
}
