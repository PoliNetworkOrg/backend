import { git } from "../lib/git"

/** A consumer repository pinned to the revision whose source the inventory scans. */
export type ConsumerPin = { name: string; repo: string; sha: string; include: string[] }

export type ConsumerUse = { file: string; line: number; text: string; procedure?: string; why?: string }
export type ConsumerScan = {
  name: string
  sha: string
  /** How many typed calls or string paths reach each procedure. */
  resolved: Record<string, number>
  /** Calls the scanner could not tie to a procedure, or that hide the type: review each one. */
  unresolved: ConsumerUse[]
  /** Resolved uses of procedures the backend no longer has. */
  missing: ConsumerUse[]
}

const CALL =
  /\.((?:[A-Za-z_$][\w$]*\.)+)(query|mutate|queryOptions|mutationOptions|infiniteQueryOptions|queryKey|pathKey|useQuery|useSuspenseQuery|useInfiniteQuery|useMutation|subscribe|subscriptionOptions)\s*\(/g
const STRING_PATH = /["'`]([a-z][\w]*(?:\.[A-Za-z_][\w]*){1,4})["'`]/g
const TRPC_NAME = /\b(?:trpc|api|backend|client|caller)\b/i
const DYNAMIC = /\b(?:trpc|api|backend|client)\w*\s*\[/i
const CAST = /\bas\s+(?:any|unknown\s+as\b)/

/**
 * Finds the procedures a consumer's source uses: typed calls (`x.tg.users.get.query(...)`), string paths
 * (`"tg.users.get"`), and the uses a type checker cannot vouch for (computed access, casts near a client).
 */
export function scanSource(
  file: string,
  source: string,
  procedures: ReadonlySet<string>,
  prefixes: ReadonlySet<string>
) {
  const resolved: string[] = []
  const unresolved: ConsumerUse[] = []
  const missing: ConsumerUse[] = []
  const lines = source.split("\n")
  lines.forEach((text, index) => {
    const line = index + 1
    const trimmed = text.trim().slice(0, 200)
    for (const match of text.matchAll(CALL)) {
      const segments = (match[1] as string).slice(0, -1).split(".")
      let found: string | undefined
      for (let start = 0; start < segments.length && !found; start++) {
        const candidate = segments.slice(start).join(".")
        if (procedures.has(candidate)) found = candidate
      }
      if (found) resolved.push(found)
      else {
        // A chain under a known router whose procedure is gone is a missing use; anything else is for review.
        const area = segments.findIndex((segment) => prefixes.has(segment))
        if (area >= 0) missing.push({ file, line, text: trimmed, procedure: segments.slice(area).join(".") })
        else if (TRPC_NAME.test(text))
          unresolved.push({ file, line, text: trimmed, why: "call the scanner cannot resolve" })
      }
    }
    for (const match of text.matchAll(STRING_PATH)) {
      const candidate = match[1] as string
      if (procedures.has(candidate)) resolved.push(candidate)
    }
    if (DYNAMIC.test(text)) unresolved.push({ file, line, text: trimmed, why: "computed access on a client" })
    if (CAST.test(text) && TRPC_NAME.test(text))
      unresolved.push({ file, line, text: trimmed, why: "cast near a client" })
  })
  return { resolved, unresolved, missing }
}

const SOURCE = /\.(?:[cm]?[jt]sx?)$/

/** Scans a consumer at its pinned revision from a local clone, reading git objects only: the checkout is untouched. */
export function scanConsumer(
  pin: ConsumerPin,
  clone: string,
  procedures: ReadonlySet<string>
): ConsumerScan | { name: string; error: string } {
  const has = git(clone, ["cat-file", "-e", `${pin.sha}^{commit}`])
  if (has.code !== 0) return { name: pin.name, error: `${clone} does not have ${pin.sha}; fetch it or refresh the pin` }
  const listing = git(clone, ["ls-tree", "-r", "-z", "--name-only", pin.sha, "--", ...pin.include])
  if (listing.code !== 0) return { name: pin.name, error: listing.stderr.trim() }
  const prefixes = new Set([...procedures].map((path) => path.split(".")[0] as string))
  const scan: ConsumerScan = { name: pin.name, sha: pin.sha, resolved: {}, unresolved: [], missing: [] }
  for (const file of listing.stdout
    .split("\0")
    .filter((path) => SOURCE.test(path) && !path.includes("node_modules/"))) {
    const shown = git(clone, ["show", `${pin.sha}:${file}`])
    if (shown.code !== 0) continue
    const result = scanSource(file, shown.stdout, procedures, prefixes)
    for (const path of result.resolved) scan.resolved[path] = (scan.resolved[path] ?? 0) + 1
    scan.unresolved.push(...result.unresolved)
    scan.missing.push(...result.missing)
  }
  scan.resolved = Object.fromEntries(Object.entries(scan.resolved).sort(([a], [b]) => a.localeCompare(b)))
  return scan
}
