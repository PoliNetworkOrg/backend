import ts from "typescript"
import { matchesAny } from "../lib/glob"

/**
 * Architecture rules checked on the TypeScript AST. Each finding names a rule, a file and a line. Existing findings are
 * recorded in exceptions.json with an owner; a file may not gain findings beyond its recorded count.
 */
export type Rule =
  | "server-entry-import"
  | "runtime-outside-host"
  | "effect-in-public-surface"
  | "raw-cause-in-telemetry"
  | "unbounded-retry"
  | "retry-around-write"

export type Finding = { rule: Rule; file: string; line: number; text: string }

export const RULE_HELP: Record<Rule, string> = {
  "server-entry-import":
    "Domain code imports a process entry point (src/server.ts, src/index.ts, src/collab.ts). Take the dependency as a parameter or use src/websocket/registry.ts.",
  "runtime-outside-host":
    "Effect.run*/ManagedRuntime outside a host boundary. Run effects only in src/server.ts, src/cron.ts, src/runtime/, scripts and tests.",
  "effect-in-public-surface":
    "The npm package's declarations come from src/index.ts, contracts and routers: keep Effect types out of them and map results at the boundary.",
  "raw-cause-in-telemetry":
    "A raw error, message, stack or cause reaches a span, metric or event. Record a bounded error class or code instead.",
  "unbounded-retry": "A retry without a bound (times, Schedule.recurs, upTo or a while predicate).",
  "retry-around-write":
    "A retry wraps a database write or a send. Retry only work that is idempotent or fenced, and say why beside it.",
}

/** Process entry points domain code must not import. */
const ENTRY_FILES = ["src/server", "src/index", "src/collab"]
/** Where running effects is allowed: process hosts, the runtime composition, scripts and tests. */
const HOSTS = ["src/server.ts", "src/cron.ts", "src/runtime/**", "src/collab.ts", "scripts/**", "tests/**"]
/** What the npm package's declarations are built from. */
const PUBLIC_SURFACE = ["src/index.ts", "src/constants.ts", "src/trpc.ts", "src/**/contract.ts", "src/routers/**"]
const TELEMETRY_CALLS = new Set([
  "setAttribute",
  "setAttributes",
  "addEvent",
  "recordException",
  "observeCall",
  "setStatus",
])
const RAW_NAMES = new Set(["error", "err", "cause", "e"])
const RAW_PROPS = new Set(["message", "stack", "cause"])
const RUN_METHODS = new Set(["runPromise", "runPromiseExit", "runSync", "runSyncExit", "runFork", "runCallback"])
const WRITE = /\.(?:insert|update|delete|execute)\s*\(|\bsend\w*\s*\(|\bsendMail\b|\bmutate\s*\(/
const BOUND = /\btimes\s*:|Schedule\.(?:recurs|upTo|intersect|compose)|\bwhile\s*:|\buntil\s*:|recurs\(/

function resolveSpecifier(file: string, specifier: string): string | undefined {
  if (specifier.startsWith("@/")) return `src/${specifier.slice(2)}`.replace(/\.(?:[cm]?[jt]sx?)$/, "")
  if (!specifier.startsWith(".")) return undefined
  const parts = file.split("/").slice(0, -1)
  for (const part of specifier.split("/")) {
    if (part === "..") parts.pop()
    else if (part !== ".") parts.push(part)
  }
  return parts.join("/").replace(/\.(?:[cm]?[jt]sx?)$/, "")
}

/** Findings in one file. `file` is the repository path; it decides which rules apply. */
export function checkSource(file: string, source: string): Finding[] {
  const findings: Finding[] = []
  const sourceFile = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  )
  const add = (rule: Rule, node: ts.Node) => {
    const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
    findings.push({ rule, file, line: line + 1, text: node.getText(sourceFile).split("\n")[0]?.slice(0, 160) ?? "" })
  }
  const isHost = matchesAny(file, HOSTS) !== undefined
  const isDomain = file.startsWith("src/") && !ENTRY_FILES.some((entry) => file.startsWith(`${entry}.`))
  const isPublic = matchesAny(file, PUBLIC_SURFACE) !== undefined

  const visit = (node: ts.Node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const specifier = node.moduleSpecifier.text
      const target = resolveSpecifier(file, specifier)
      if (isDomain && target && ENTRY_FILES.includes(target)) add("server-entry-import", node)
      if (isPublic && (specifier === "effect" || specifier.startsWith("effect/") || specifier.startsWith("@effect/")))
        add("effect-in-public-surface", node)
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression
      const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text : ""
      const owner = ts.isPropertyAccessExpression(callee) ? callee.expression.getText(sourceFile) : ""
      if (!isHost && file.startsWith("src/")) {
        if (RUN_METHODS.has(name) && /(?:^|\.)(?:Effect|runtime|Runtime)$/i.test(owner))
          add("runtime-outside-host", node)
        if (name === "make" && owner === "ManagedRuntime") add("runtime-outside-host", node)
      }
      // A span, tracer or metric call, or the shared observeCall; domain event stores have their own addEvent.
      if (
        TELEMETRY_CALLS.has(name) &&
        (name === "observeCall" || /span|trac|metric|telemetry|observ|sentry/i.test(owner))
      ) {
        const raw = node.arguments.some((argument) => {
          let found = false
          const scan = (child: ts.Node) => {
            if (ts.isIdentifier(child) && RAW_NAMES.has(child.text) && !ts.isPropertyAccessExpression(child.parent))
              found = true
            if (ts.isPropertyAccessExpression(child) && RAW_PROPS.has(child.name.text)) found = true
            if (
              ts.isPropertyAssignment(child) &&
              ts.isIdentifier(child.initializer) &&
              RAW_NAMES.has(child.initializer.text)
            )
              found = true
            if (!found) ts.forEachChild(child, scan)
          }
          scan(argument)
          return found
        })
        if (raw) add("raw-cause-in-telemetry", node)
      }
      if (/^retry(?:OrElse)?$/.test(name) && (owner === "Effect" || owner === "")) {
        const text = node.getText(sourceFile)
        const policy = node.arguments.map((argument) => argument.getText(sourceFile)).join(" ")
        if (!BOUND.test(policy)) add("unbounded-retry", node)
        // `Effect.retry(write, policy)` or `write.pipe(Effect.retry(policy))`: look at what is retried.
        const pipeOwner =
          ts.isCallExpression(node.parent) &&
          ts.isPropertyAccessExpression(node.parent.expression) &&
          node.parent.expression.name.text === "pipe"
            ? node.parent.expression.expression.getText(sourceFile)
            : ""
        if (WRITE.test(`${text} ${pipeOwner}`)) add("retry-around-write", node)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return findings
}

export type Exception = { rule: Rule; file: string; count: number; owner: string; why: string }

export type Verdict = {
  /** Findings beyond the recorded exceptions. */
  added: Finding[]
  /** Exceptions that no longer occur, or occur fewer times: lower or remove them. */
  stale: Array<Exception & { now: number }>
}

/** Compares findings with the exceptions, per rule and file: a count above the recorded one fails. */
export function judge(
  findings: readonly Finding[],
  exceptions: readonly Exception[],
  checkedFiles?: ReadonlySet<string>
): Verdict {
  const counts = new Map<string, Finding[]>()
  for (const finding of findings) {
    const key = `${finding.rule}\0${finding.file}`
    counts.set(key, [...(counts.get(key) ?? []), finding])
  }
  const added: Finding[] = []
  for (const [key, list] of counts) {
    const [rule, file] = key.split("\0")
    const allowed = exceptions.find((exception) => exception.rule === rule && exception.file === file)?.count ?? 0
    if (list.length > allowed) added.push(...list.slice(allowed))
  }
  const stale = exceptions
    .filter((exception) => !checkedFiles || checkedFiles.has(exception.file))
    .map((exception) => ({ ...exception, now: counts.get(`${exception.rule}\0${exception.file}`)?.length ?? 0 }))
    .filter((exception) => exception.now < exception.count)
  return { added, stale }
}
