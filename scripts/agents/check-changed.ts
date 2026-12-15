import { existsSync } from "node:fs"
import { availableParallelism } from "node:os"
import { join, relative } from "node:path"
import { parseArgs, positiveInt } from "./lib/cli"
import { type Base, type Change, defaultTarget, listChanges, repoRoot, resolveBase } from "./lib/git"
import { defaultConcurrency, runSteps, type Step, type StepResult } from "./lib/run"
import { loadTests, type Plan, planChecks } from "./lib/suites"

/**
 * `bun run check:changed`: the checks this branch's changes need, against the merge base with the target branch.
 *
 *   --base <ref>          compare against <ref> (default: CHECK_CHANGED_BASE or origin/main)
 *   --explain             print the plan and why, without running anything
 *   --json                print one JSON object instead of text
 *   --broad               run every check whatever changed
 *   --concurrency <n>     steps at once (default 2, or CHECK_CHANGED_CONCURRENCY)
 *   --max-workers <n>     Vitest workers per run (default 2)
 *   --timeout <seconds>   per step (default 900)
 *   --allow-missing-db    report PostgreSQL suites as skipped instead of failing when no test DB is set
 */
const USAGE = `usage: bun run check:changed [--base <ref>] [--explain] [--json] [--broad] [--concurrency <n>]
       [--max-workers <n>] [--timeout <seconds>] [--allow-missing-db]`

export type Report = {
  ok: boolean
  base: { ref: string; sha: string | null; missing?: string }
  mode: Plan["mode"]
  broadBecause: string[]
  changes: Change[]
  reasons: Plan["reasons"]
  steps: Array<StepResult | (Step & { status: "planned" })>
  skippedSuites: string[]
  logDir: string | null
}

export type Options = {
  root: string
  base: Base
  changes: Change[]
  env: NodeJS.ProcessEnv
  broad?: boolean
  maxWorkers: number
  allowMissingDb?: boolean
}

const ARCHITECTURE = "scripts/agents/architecture-check.ts"

/** Relative to the repository root, the steps' working directory, so plans and logs stay short. */
const BIN = (_root: string, name: string) => join("node_modules", ".bin", name)

/**
 * The steps for a plan. Without a test database the PostgreSQL suites still run their other cases, and a pass is
 * reported as `missing-db` (a failure) or, with --allow-missing-db, `skipped`.
 */
export function buildSteps(
  plan: Plan,
  options: Pick<Options, "root" | "env" | "maxWorkers" | "allowMissingDb">
): Step[] {
  if (plan.mode === "none") return []
  const vitest = (tests: readonly string[]) => [
    BIN(options.root, "vitest"),
    "run",
    `--maxWorkers=${options.maxWorkers}`,
    ...tests,
  ]
  const steps: Step[] = [{ name: "typecheck", command: ["bun", "run", "typecheck"] }]
  if (plan.mode === "broad") steps.push({ name: "biome", command: [BIN(options.root, "biome"), "ci", "."] })
  else if (plan.lintFiles.length)
    steps.push({
      name: "biome",
      command: [BIN(options.root, "biome"), "check", "--no-errors-on-unmatched", ...plan.lintFiles],
    })
  if (plan.contract) steps.push({ name: "contract", command: ["bun", "scripts/agents/contract-check.ts"] })
  if (
    (plan.architectureFiles.length || plan.mode === "broad") &&
    existsSync(join(import.meta.dirname, "architecture-check.ts"))
  )
    steps.push({
      name: "architecture",
      command: ["bun", ARCHITECTURE, ...(plan.mode === "broad" ? [] : plan.architectureFiles)],
    })
  if (plan.tests.length) steps.push({ name: "vitest", command: vitest(plan.tests), group: "vitest" })

  const missing = (variable: string, suites: readonly string[]): Step["degrade"] =>
    options.allowMissingDb
      ? { status: "skipped", note: `PostgreSQL cases skipped (--allow-missing-db, no ${variable})` }
      : {
          status: "missing-db",
          note:
            `${suites.length} suite(s) need ${variable}: ${suites.join(", ")}. Their other cases ran. ` +
            "Rerun with a database: `bun run agent:test-db -- --run bun run check:changed`.",
        }
  // The seed suite truncates tables: CI runs it on its own, before the other PostgreSQL suites.
  const seed = plan.seedDbTests.filter((test) => test === "tests/seed-db.test.ts")
  const otherDb = plan.seedDbTests.filter((test) => test !== "tests/seed-db.test.ts")
  for (const [name, suites] of [
    ["vitest-seed", seed],
    ["vitest-db", otherDb],
  ] as const) {
    if (!suites.length) continue
    steps.push({
      name,
      command: vitest(suites),
      group: "vitest",
      ...(options.env.SEED_TEST_DB_PORT ? {} : { degrade: missing("SEED_TEST_DB_PORT", suites) }),
    })
  }
  if (plan.freshmanDbTests.length)
    steps.push({
      name: "vitest-freshman",
      command: vitest(plan.freshmanDbTests),
      group: "vitest",
      ...(options.env.FRESHMAN_TEST_DB_PORT ? {} : { degrade: missing("FRESHMAN_TEST_DB_PORT", plan.freshmanDbTests) }),
    })
  return steps
}

export function makePlan(options: Options): Plan {
  const tests = loadTests(options.root)
  const plan = planChecks(options.changes, tests, options.base)
  if (!options.broad || plan.mode === "broad") return plan
  return planChecks(options.changes, tests, { ok: false, ref: options.base.ref, reason: "--broad" })
}

export function okStatus(status: string): boolean {
  return status === "pass" || status === "skipped"
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`
}

export function formatPlan(report: Report, explain: boolean): string {
  const out: string[] = []
  const base = report.base.sha
    ? `${report.base.sha.slice(0, 12)} (${report.base.ref})`
    : `no base (${report.base.missing})`
  out.push(`check:changed: ${report.changes.length} changed path(s) since ${base}: ${report.mode}`)
  if (report.mode === "broad") for (const why of report.broadBecause.slice(0, 5)) out.push(`  broad: ${why}`)
  if (explain) {
    out.push("", "changes:")
    for (const change of report.changes)
      out.push(`  ${change.status.padEnd(9)} ${change.from ? `${change.from} -> ` : ""}${change.path}`)
    out.push("", "why:")
    for (const reason of report.reasons) out.push(`  ${reason.effect.padEnd(8)} ${reason.path}  (${reason.rule})`)
    out.push("", "steps:")
    for (const step of report.steps) {
      const note = "note" in step && step.note ? `  [${step.status}: ${step.note}]` : ""
      out.push(
        `  ${step.name}: ${step.command.map((part) => (/\s/.test(part) ? JSON.stringify(part) : part)).join(" ")}${note}`
      )
    }
    out.push("", `skipped suites (${report.skippedSuites.length}):`)
    for (const suite of report.skippedSuites) out.push(`  ${suite}`)
  } else {
    out.push(`  steps: ${report.steps.map((step) => step.name).join(", ") || "none"}`)
    out.push(`  skipped: ${report.skippedSuites.length} suite(s) not affected (--explain lists them)`)
  }
  return out.join("\n")
}

export function formatResults(report: Report, root: string): string {
  const out = ["", "results:"]
  for (const step of report.steps) {
    if (step.status === "planned") continue
    const result = step as StepResult
    // Passing steps were already printed as they finished.
    if (okStatus(result.status) && !result.note) continue
    out.push(`  ${result.status.toUpperCase().padEnd(11)} ${result.name}  ${seconds(result.durationMs)}`)
    if (!okStatus(result.status)) {
      out.push(
        `      command: ${result.command.map((part) => (/\s/.test(part) ? JSON.stringify(part) : part)).join(" ")}`
      )
      if (result.diagnostic) out.push(`      first diagnostic: ${result.diagnostic}`)
      if (result.note) out.push(`      ${result.note}`)
      if (result.log) out.push(`      full log: ${relative(root, result.log)}`)
    } else if (result.note) out.push(`      ${result.note}`)
  }
  out.push(report.ok ? "check:changed: passed" : "check:changed: FAILED")
  return out.join("\n")
}

export async function main(
  argv: readonly string[],
  io: { root?: string; env?: NodeJS.ProcessEnv; write?: (text: string) => void; signal?: AbortSignal } = {}
): Promise<number> {
  const write = io.write ?? ((text: string) => process.stdout.write(`${text}\n`))
  const env = io.env ?? process.env
  let parsed: ReturnType<typeof parseArgs>
  let concurrency: number
  let maxWorkers: number
  let timeoutMs: number
  try {
    parsed = parseArgs(argv, {
      booleans: ["explain", "json", "broad", "allow-missing-db", "help"],
      values: ["base", "concurrency", "max-workers", "timeout"],
    })
    concurrency =
      positiveInt("--concurrency", parsed.flags.concurrency ?? env.CHECK_CHANGED_CONCURRENCY) ??
      defaultConcurrency(availableParallelism())
    maxWorkers = positiveInt("--max-workers", parsed.flags["max-workers"]) ?? 2
    timeoutMs = (positiveInt("--timeout", parsed.flags.timeout) ?? 900) * 1000
  } catch (error) {
    write(`check:changed: ${(error as Error).message}\n${USAGE}`)
    return 2
  }
  if (parsed.flags.help) {
    write(USAGE)
    return 0
  }
  const root = io.root ?? repoRoot()
  const target = (parsed.flags.base as string | undefined) ?? parsed.positionals[0] ?? defaultTarget(env)
  const base = resolveBase(root, target)
  // Without a base, list what differs from HEAD so the report still names the local edits.
  const changes = listChanges(root, base.ok ? base.sha : "HEAD")
  const options: Options = {
    root,
    base,
    changes,
    env,
    broad: parsed.flags.broad === true,
    maxWorkers,
    allowMissingDb: parsed.flags["allow-missing-db"] === true,
  }
  const plan = makePlan(options)
  const steps = buildSteps(plan, options)
  const report: Report = {
    ok: true,
    base: base.ok ? { ref: base.ref, sha: base.sha } : { ref: base.ref, sha: null, missing: base.reason },
    mode: plan.mode,
    broadBecause: plan.broadBecause,
    changes,
    reasons: plan.reasons,
    steps: steps.map((step) =>
      step.degrade
        ? { ...step, status: step.degrade.status, note: step.degrade.note }
        : { ...step, status: "planned" as const }
    ) as Report["steps"],
    skippedSuites: plan.skipped,
    logDir: null,
  }
  report.ok = report.steps.every((step) => step.status === "planned" || okStatus(step.status))

  if (parsed.flags.explain) {
    write(parsed.flags.json ? JSON.stringify(report, null, 2) : formatPlan(report, true))
    return report.ok ? 0 : 1
  }
  if (!parsed.flags.json) write(formatPlan(report, false))
  const logDir = join(
    root,
    "node_modules",
    ".cache",
    "agent-kit",
    "check-changed",
    new Date().toISOString().replace(/[:.]/g, "-")
  )
  const results = await runSteps(steps, {
    cwd: root,
    logDir,
    concurrency,
    timeoutMs,
    signal: io.signal,
    onResult: parsed.flags.json
      ? undefined
      : (result) => write(`  ${result.status.padEnd(11)} ${result.name}  ${seconds(result.durationMs)}`),
  })
  report.steps = results
  report.logDir = steps.length ? logDir : null
  report.ok = results.every((result) => okStatus(result.status))
  write(parsed.flags.json ? JSON.stringify(report, null, 2) : formatResults(report, root))
  if (results.some((result) => result.status === "interrupted")) return 130
  return report.ok ? 0 : 1
}

if (import.meta.main) {
  const controller = new AbortController()
  const interrupt = () => controller.abort()
  process.once("SIGINT", interrupt)
  process.once("SIGTERM", interrupt)
  process.exitCode = await main(process.argv.slice(2), { signal: controller.signal })
}
