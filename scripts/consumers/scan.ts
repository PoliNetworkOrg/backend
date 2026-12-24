import { readdir, readFile } from "node:fs/promises"
import { join, relative } from "node:path"
import type { Procedure, ProcedureKind } from "./contract"

/**
 * A deliberately small source scan of a consumer: the calls that bypass `AppRouter`'s types, which a typecheck cannot
 * see. Lane A10's contract inventory covers the backend side; this reads only what a consumer's own code does.
 */

export interface StringCall {
  file: string
  line: number
  /** dotted procedure path, or null when the scan could not resolve it */
  path: string | null
  kind: ProcedureKind
  /** `literal`: `client.query("a.b")`; `helper`: a local helper prefixing `a.${path}`; `dynamic`: unresolved */
  via: "literal" | "helper" | "dynamic"
}

export interface ClientCast {
  file: string
  line: number
  /** the cast as written, whitespace collapsed: `trpc as unknown as UpcomingEventsClient` */
  expression: string
}

export interface TypedCall {
  file: string
  line: number
  path: string
}

export interface SourceScan {
  stringCalls: StringCall[]
  casts: ClientCast[]
  typedCalls: TypedCall[]
}

const UNTYPED_METHOD: Record<string, ProcedureKind> = {
  query: "query",
  mutation: "mutation",
  subscription: "subscription",
}

function lineAt(text: string, index: number) {
  let line = 1
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line++
  return line
}

function escapeRegExp(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/** The procedure a typed chain like `context.backend.esign.jobs.statuses` ends in, if any. */
export function procedureOfChain(chain: string, procedures: Set<string>) {
  const segments = chain.split(".")
  for (let start = 0; start < segments.length; start++) {
    const path = segments.slice(start).join(".")
    if (procedures.has(path)) return path
  }
  return null
}

/** A local function that forwards its first parameter, maybe prefixed, as an untyped call's path. */
export interface PathHelper {
  file: string
  name: string
  prefix: string
  kind: ProcedureKind
  exported: boolean
}

/** The nearest declaration before `index` whose first parameter is `variable`: `const query = async <T>(path` … */
function enclosingHelper(text: string, index: number, variable: string) {
  const name = escapeRegExp(variable)
  const pattern = new RegExp(
    `(export\\s+)?(?:(?:const|let|var)\\s+([\\w$]+)\\s*=\\s*(?:async\\s*)?(?:<[^>]*>\\s*)?|(?:async\\s+)?function\\s+([\\w$]+)\\s*(?:<[^>]*>\\s*)?)\\(\\s*${name}\\b`,
    "g"
  )
  const found = [...text.slice(0, index).matchAll(pattern)].at(-1)
  const helper = found?.[2] ?? found?.[3]
  return helper ? { name: helper, exported: !!found?.[1] } : null
}

/**
 * Finds the path helpers of a file: `client.query(\`people.${path}\`)` and `untyped.query(path)` inside a function
 * whose first parameter is `path`. A template with no such function is returned as a dynamic call.
 */
export function findHelpers(file: string, text: string, procedures: Set<string>) {
  const helpers: PathHelper[] = []
  const dynamic: StringCall[] = []
  const pattern =
    /([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\.(query|mutation|subscription)\(\s*(?:`([\w$.]*)\$\{\s*([\w$]+)\s*\}`|([A-Za-z_$][\w$]*)\s*[,)])/g
  for (const match of text.matchAll(pattern)) {
    if (procedureOfChain(match[1] ?? "", procedures)) continue
    const kind = UNTYPED_METHOD[match[2] ?? ""]
    const variable = match[4] ?? match[5]
    if (!kind || !variable) continue
    const helper = enclosingHelper(text, match.index, variable)
    if (helper) helpers.push({ file, name: helper.name, prefix: match[3] ?? "", kind, exported: helper.exported })
    else if (match[4]) dynamic.push({ file, line: lineAt(text, match.index), path: null, kind, via: "dynamic" })
  }
  return { helpers, dynamic }
}

/**
 * Scans one file. `procedures` are the candidate's paths: they tell a typed call (`trpc.tg.groups.getAll.query()`)
 * from an untyped one (`client.query("tg.groups.getAll")`), whose first argument is a string. `helpers` are the
 * path helpers this file can call: its own and those other files export.
 */
export function scanText(
  file: string,
  text: string,
  procedures: Set<string>,
  helpers: PathHelper[] = findHelpers(file, text, procedures).helpers
): SourceScan {
  const stringCalls: StringCall[] = []
  const casts: ClientCast[] = []
  const typedCalls: TypedCall[] = []

  // Typed calls: a chain ending in a known procedure, then .query( / .mutate( / .subscribe(
  for (const match of text.matchAll(/([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+)\.(?:query|mutate|subscribe)\(/g)) {
    const path = procedureOfChain(match[1] ?? "", procedures)
    if (path) typedCalls.push({ file, line: lineAt(text, match.index), path })
  }

  // Untyped calls with a literal path: client.query("web.acknowledgements.list", …)
  for (const match of text.matchAll(
    /([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\.(query|mutation|subscription)\(\s*(["'`])([A-Za-z_$][\w$]*(?:\.[\w$]+)+)\3/g
  )) {
    if (procedureOfChain(match[1] ?? "", procedures)) continue
    const kind = UNTYPED_METHOD[match[2] ?? ""]
    if (kind) stringCalls.push({ file, line: lineAt(text, match.index), path: match[4] ?? null, kind, via: "literal" })
  }

  // Untyped calls through a helper: query("persons.list", …) → people.persons.list
  const own = findHelpers(file, text, procedures)
  stringCalls.push(...own.dynamic)
  for (const helper of helpers) {
    if (helper.file !== file && !helper.exported) continue
    const calls = text.matchAll(new RegExp(`(?<![\\w$.])${escapeRegExp(helper.name)}\\(\\s*(["'])([\\w$.]+)\\1`, "g"))
    for (const call of calls) {
      const path = `${helper.prefix}${call[2]}`
      stringCalls.push({ file, line: lineAt(text, call.index), path, kind: helper.kind, via: "helper" })
    }
  }

  // Casts of a client: `trpc as unknown as SomeClient`, `client as any`, `backend.tg.users as UsersWithHistory`
  for (const match of text.matchAll(
    /\b([A-Za-z_$][\w$]*(?:\.[\w$]+)*)\s+as\s+(any\b|unknown\s+as\s+[\w$.]+|[A-Z][\w$.]*)/g
  )) {
    const subject = match[1] ?? ""
    const target = match[2] ?? ""
    const root = subject.split(".")[0] ?? ""
    if (!/trpc|backend|client|untyped|^api$/i.test(root) && !/(Client|Router)$/.test(target)) continue
    casts.push({ file, line: lineAt(text, match.index), expression: match[0].replace(/\s+/g, " ") })
  }

  return { stringCalls, casts, typedCalls }
}

const SKIP_FILE = /(\.test\.|\.spec\.|\.gen\.|\.d\.ts$)/
const SOURCE_FILE = /\.(ts|tsx|mts|cts)$/

async function sourceFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  const files: string[] = []
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...(await sourceFiles(path)))
    else if (SOURCE_FILE.test(entry.name) && !SKIP_FILE.test(entry.name)) files.push(path)
  }
  return files.sort()
}

export async function scanSource(root: string, dirs: string[], procedures: Set<string>): Promise<SourceScan> {
  const result: SourceScan = { stringCalls: [], casts: [], typedCalls: [] }
  const files: { file: string; text: string }[] = []
  for (const dir of dirs) {
    for (const path of await sourceFiles(join(root, dir))) {
      files.push({ file: relative(root, path), text: await readFile(path, "utf8") })
    }
  }
  const helpers = files.flatMap(({ file, text }) => findHelpers(file, text, procedures).helpers)
  for (const { file, text } of files) {
    const scan = scanText(file, text, procedures, helpers)
    result.stringCalls.push(...scan.stringCalls)
    result.casts.push(...scan.casts)
    result.typedCalls.push(...scan.typedCalls)
  }
  return result
}

export interface Reviewed {
  /** `kind path`: untyped calls someone has looked at */
  stringCalls: string[]
  /** `file: expression` */
  casts: string[]
  /** paths a consumer may call although the candidate lacks them, with the reason (a feature-detected fallback) */
  missingAllowed: Record<string, string>
}

export const stringCallKey = (call: StringCall) => `${call.kind} ${call.path ?? `<dynamic ${call.file}>`}`
export const castKey = (cast: ClientCast) => `${cast.file}: ${cast.expression}`

export interface ScanVerdict {
  /** untyped calls whose path the candidate does not declare, or declares with another kind */
  missing: { key: string; at: string; reason: string }[]
  /** untyped calls and casts nobody has reviewed yet */
  unreviewedCalls: string[]
  unreviewedCasts: string[]
  /** reviewed entries the consumer no longer has: drop them on the next `--accept` */
  stale: string[]
  /** untyped calls the candidate now declares: they could become typed calls once that server is deployed */
  typable: string[]
  counts: { stringCalls: number; dynamic: number; casts: number; typedCalls: number }
}

/** Compares a scan with the candidate's procedures and the reviewed inventory. */
export function judgeScan(scan: SourceScan, procedures: Procedure[], reviewed: Reviewed): ScanVerdict {
  const byPath = new Map(procedures.map((procedure) => [procedure.path, procedure]))
  const callKeys = new Set(scan.stringCalls.map(stringCallKey))
  const castKeys = new Set(scan.casts.map(castKey))
  const missing: ScanVerdict["missing"] = []
  const typable = new Set<string>()
  for (const call of scan.stringCalls) {
    if (!call.path) continue
    const procedure = byPath.get(call.path)
    const key = stringCallKey(call)
    const at = `${call.file}:${call.line}`
    if (!procedure) {
      if (!(call.path in reviewed.missingAllowed))
        missing.push({ key, at, reason: "the candidate has no such procedure" })
    } else if (procedure.kind !== call.kind) {
      missing.push({ key, at, reason: `the candidate declares a ${procedure.kind}` })
    } else typable.add(key)
  }
  const reviewedCalls = new Set(reviewed.stringCalls)
  const reviewedCasts = new Set(reviewed.casts)
  return {
    missing,
    unreviewedCalls: [...callKeys].filter((key) => !reviewedCalls.has(key)).sort(),
    unreviewedCasts: [...castKeys].filter((key) => !reviewedCasts.has(key)).sort(),
    stale: [
      ...reviewed.stringCalls.filter((key) => !callKeys.has(key)),
      ...reviewed.casts.filter((key) => !castKeys.has(key)),
    ],
    typable: [...typable].sort(),
    counts: {
      stringCalls: callKeys.size,
      dynamic: scan.stringCalls.filter((call) => call.via === "dynamic").length,
      casts: castKeys.size,
      typedCalls: new Set(scan.typedCalls.map((call) => call.path)).size,
    },
  }
}

/** Every procedure path a consumer uses, typed or not. */
export function usedProcedures(scan: SourceScan) {
  const paths = new Set<string>()
  for (const call of scan.typedCalls) paths.add(call.path)
  for (const call of scan.stringCalls) if (call.path) paths.add(call.path)
  return paths
}
