import { spawnSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, relative } from "node:path"
import { type ConsumerPin, type ConsumerScan, scanConsumer } from "./contract/consumers"
import {
  buildManifest,
  type Difference,
  diffManifests,
  invariantProblems,
  type Manifest,
  type Problem,
  stringifyManifest,
} from "./contract/inventory"
import { parseArgs } from "./lib/cli"
import { repoRoot } from "./lib/git"

/**
 * `bun run contract:check`: the tRPC contract against its reviewed baseline.
 *
 *   (no arguments)            fail on a procedure without a policy, a mutation without an audit option, or any
 *                             difference from scripts/agents/contract/baseline.json
 *   --update                  write the current manifest to the baseline; commit it with the change for review
 *   --write <file>            write the current manifest to <file>
 *   diff <a.json> <b.json>    compare two manifests
 *   --path <file>             the procedures a source file defines, with policy, audit option, callers and tests
 *   --consumers <dir>         also scan the pinned consumers from local clones in <dir>/<name> (git objects only)
 *   --json                    one JSON object instead of text
 */
const USAGE = `usage: bun run contract:check [--update] [--write <file>] [--path <file>] [--consumers <dir>] [--json]
       bun run contract:check diff <a.json> <b.json>`

export const BASELINE = "scripts/agents/contract/baseline.json"
/** The consumer pins `bun run consumers:check` replays (scripts/consumers/README.md): one file for both tools. */
export const PINS = "scripts/consumers/consumers.json"

/** The pins of `PINS`, as the source scan reads them: each consumer's commit and source directories. */
export function readPins(text: string): ConsumerPin[] {
  const { consumers } = JSON.parse(text) as {
    consumers: Array<{ name: string; repo: string; sha: string; sourceDirs: string[] }>
  }
  return consumers.map(({ name, repo, sha, sourceDirs }) => ({ name, repo, sha, include: sourceDirs }))
}

export type CheckResult = {
  ok: boolean
  problems: Problem[]
  differences: Difference[]
  consumers?: Array<ConsumerScan | { name: string; error: string }>
}

/** Fails on invariant problems, unreviewed differences and consumer uses of procedures that no longer exist. */
export function check(baseline: Manifest | null, current: Manifest): CheckResult {
  const problems = invariantProblems(current)
  const differences = baseline
    ? diffManifests(baseline, current)
    : [{ path: "(baseline)", kind: "added-procedure" as const, detail: `${BASELINE} is missing: run with --update` }]
  return { ok: problems.length === 0 && differences.length === 0, problems, differences }
}

export function formatResult(result: CheckResult): string {
  const out: string[] = []
  for (const problem of result.problems) out.push(`  ${problem.kind}: ${problem.message}`)
  for (const difference of result.differences)
    out.push(`  ${difference.kind}: ${difference.path}: ${difference.detail}`)
  if (result.differences.length && !result.problems.length)
    out.push("", "  Review the differences, then run `bun run contract:check -- --update` and commit the baseline.")
  for (const consumer of result.consumers ?? []) {
    if ("error" in consumer) {
      out.push(`  consumer ${consumer.name}: skipped (${consumer.error})`)
      continue
    }
    out.push(
      `  consumer ${consumer.name}@${consumer.sha.slice(0, 7)}: ${Object.keys(consumer.resolved).length} procedures used, ` +
        `${consumer.unresolved.length} to review, ${consumer.missing.length} missing`
    )
    for (const use of consumer.missing) out.push(`    missing ${use.procedure} at ${use.file}:${use.line}`)
  }
  out.unshift(result.ok ? "contract:check: passed" : "contract:check: FAILED")
  return out.join("\n")
}

/**
 * Procedures a source file defines: keys declared in it that end a manifest path under the file's router
 * (`src/routers/tg/users.ts` defines `tg.users.*`). Files whose router is mounted under another name, such as
 * `src/associations/router.ts`, fall back to matching the keys alone.
 */
export function proceduresInFile(source: string, file: string, manifest: Manifest): string[] {
  const keys = new Set([...source.matchAll(/^\s*([A-Za-z_$][\w$]*)\s*:/gm)].map((match) => match[1] as string))
  const prefix = file
    .replace(/^src\/(?:routers\/)?/, "")
    .replace(/\/(?:index|router)\.ts$|\.ts$/, "")
    .replaceAll("/", ".")
  const candidates = Object.keys(manifest.procedures).filter((path) => keys.has(path.split(".").at(-1) as string))
  const strict = candidates.filter((path) => `${path}`.startsWith(`${prefix}.`))
  return strict.length ? strict : candidates
}

function testsNaming(root: string, path: string): string[] {
  const last = path.split(".").at(-1) as string
  const parent = path.split(".").at(-2) as string
  return readdirSync(join(root, "tests"))
    .filter((name) => /\.test\.tsx?$/.test(name))
    .filter((name) => {
      const source = readFileSync(join(root, "tests", name), "utf8")
      return (
        source.includes(`"${path}"`) || source.includes(`${parent}.${last}(`) || source.includes(`.${parent}.${last}`)
      )
    })
    .map((name) => `tests/${name}`)
}

export async function currentManifest(): Promise<{ manifest: Manifest; router: unknown }> {
  const [{ loadAppRouter, fakeDb, syntheticRows }, { collectResponses }, publicRouter, publicRoutes] =
    await Promise.all([
      import("./contract/load-router"),
      import("./contract/responses"),
      import("@/public/router"),
      import("@/public/routes"),
    ])
  const { appRouter, tables } = await loadAppRouter()
  const routes = publicRouter.createPublicRouter(
    publicRoutes.buildPublicRoutes({
      githubWebhookSecret: "contract-inventory",
      deliveries: { claim: async () => true, forget: async () => {} },
      onGitHubEvent: async () => {},
    })
  ).routes
  const manifest = buildManifest(appRouter, routes)
  const rows = syntheticRows(tables)
  await collectResponses(appRouter as never, manifest, {
    beforeCall: () => {
      fakeDb.rows = structuredClone(rows)
    },
  })
  return { manifest, router: appRouter }
}

export async function main(argv: readonly string[], write = (text: string) => process.stdout.write(`${text}\n`)) {
  let parsed: ReturnType<typeof parseArgs>
  try {
    parsed = parseArgs(argv, { booleans: ["update", "json", "help"], values: ["write", "path", "consumers"] })
  } catch (error) {
    write(`contract:check: ${(error as Error).message}\n${USAGE}`)
    return 2
  }
  if (parsed.flags.help) {
    write(USAGE)
    return 0
  }
  const root = repoRoot()
  const json = parsed.flags.json === true
  const emit = (value: unknown, text: string) => write(json ? JSON.stringify(value, null, 2) : text)

  if (parsed.positionals[0] === "diff") {
    const [a, b] = parsed.positionals.slice(1)
    if (!a || !b) {
      write(USAGE)
      return 2
    }
    const differences = diffManifests(JSON.parse(readFileSync(a, "utf8")), JSON.parse(readFileSync(b, "utf8")))
    emit({ differences }, differences.map((d) => `${d.kind}: ${d.path}: ${d.detail}`).join("\n") || "no differences")
    return differences.length ? 1 : 0
  }

  const { manifest } = await currentManifest()
  if (typeof parsed.flags.write === "string") writeFileSync(parsed.flags.write, stringifyManifest(manifest))
  if (parsed.flags.update) {
    const problems = invariantProblems(manifest)
    if (problems.length) {
      emit(
        { ok: false, problems },
        `contract:check: not updating the baseline:\n${problems.map((p) => `  ${p.message}`).join("\n")}`
      )
      return 1
    }
    writeFileSync(join(root, BASELINE), stringifyManifest(manifest))
    // The baseline is checked in, so it follows the repository's formatting.
    spawnSync(join(root, "node_modules", ".bin", "biome"), ["format", "--write", BASELINE], {
      cwd: root,
      stdio: "ignore",
    })
    emit({ ok: true, updated: BASELINE }, `contract:check: wrote ${BASELINE}; review its diff before committing`)
    return 0
  }

  if (typeof parsed.flags.path === "string") {
    const file = relative(root, join(process.cwd(), parsed.flags.path))
    const paths = proceduresInFile(readFileSync(join(root, file), "utf8"), file, manifest)
    const rows = paths.map((path) => ({ path, ...manifest.procedures[path], tests: testsNaming(root, path) }))
    emit(
      rows,
      rows
        .map(
          (row) =>
            `${row.path} (${row.type})\n  policy: ${JSON.stringify(row.policy)}\n  audit: ${JSON.stringify(row.audit)}\n  tests: ${row.tests.join(", ") || "none name it"}`
        )
        .join("\n") || `no procedures found in ${file}`
    )
    return 0
  }

  const baselinePath = join(root, BASELINE)
  const baseline = existsSync(baselinePath) ? (JSON.parse(readFileSync(baselinePath, "utf8")) as Manifest) : null
  const result = check(baseline, manifest)
  const consumersDir = (parsed.flags.consumers as string | undefined) ?? process.env.CONTRACT_CONSUMERS_DIR
  if (consumersDir) {
    const pins = readPins(readFileSync(join(root, PINS), "utf8"))
    const procedures = new Set(Object.keys(manifest.procedures))
    result.consumers = pins.map((pin) =>
      existsSync(join(consumersDir, pin.name))
        ? scanConsumer(pin, join(consumersDir, pin.name), procedures)
        : { name: pin.name, error: `no clone at ${join(consumersDir, pin.name)}` }
    )
    if (result.consumers.some((consumer) => "missing" in consumer && consumer.missing.length)) result.ok = false
  }
  emit(result, formatResult(result))
  return result.ok ? 0 : 1
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
