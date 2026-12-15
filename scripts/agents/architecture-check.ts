import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { checkSource, type Exception, type Finding, judge, RULE_HELP } from "./architecture/rules"
import { parseArgs } from "./lib/cli"
import { repoRoot } from "./lib/git"

/**
 * `bun scripts/agents/architecture-check.ts [files...]`: the architecture rules on the given files, or on every file
 * under src/ and scripts/ without arguments. Findings beyond scripts/agents/architecture/exceptions.json fail.
 *
 *   --json            one JSON object instead of text
 *   --declarations    also check the built npm declarations (package/dist) for Effect types
 */
export const EXCEPTIONS = "scripts/agents/architecture/exceptions.json"

function allFiles(root: string): string[] {
  const files: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const path = `${dir}/${entry.name}`
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && !entry.name.startsWith(".")) walk(path)
      } else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith(".d.ts")) files.push(path)
    }
  }
  walk("src")
  walk("scripts")
  return files.sort()
}

export function run(root: string, files: readonly string[] | null, exceptions: readonly Exception[]) {
  const targets = (files ?? allFiles(root)).filter((file) => /\.tsx?$/.test(file) && existsSync(join(root, file)))
  const findings: Finding[] = targets.flatMap((file) => checkSource(file, readFileSync(join(root, file), "utf8")))
  return { checked: targets.length, findings, ...judge(findings, exceptions, new Set(targets)) }
}

export function main(argv: readonly string[], write = (text: string) => process.stdout.write(`${text}\n`)): number {
  const { flags, positionals } = parseArgs(argv, { booleans: ["json", "declarations"], values: [] })
  const root = repoRoot()
  const exceptions = JSON.parse(readFileSync(join(root, EXCEPTIONS), "utf8")) as Exception[]
  const result = run(root, positionals.length ? positionals : null, exceptions)
  const declarationProblems: string[] = []
  if (flags.declarations) {
    const dist = join(root, "package", "dist")
    if (!existsSync(dist)) declarationProblems.push("package/dist is missing: run `bun run build:npm` first")
    else
      for (const name of readdirSync(dist).filter((file) => /\.d\.[cm]?ts$/.test(file)))
        if (/from ["'](?:effect|@effect\/)/.test(readFileSync(join(dist, name), "utf8")))
          declarationProblems.push(`package/dist/${name} imports Effect`)
  }
  const ok = result.added.length === 0 && declarationProblems.length === 0
  if (flags.json) write(JSON.stringify({ ok, ...result, declarationProblems }, null, 2))
  else {
    const out = [`architecture: ${result.checked} file(s), ${ok ? "passed" : "FAILED"}`]
    for (const finding of result.added)
      out.push(`  ${finding.file}:${finding.line} ${finding.rule}: ${finding.text}`, `      ${RULE_HELP[finding.rule]}`)
    for (const problem of declarationProblems) out.push(`  ${problem}`)
    for (const stale of result.stale)
      out.push(
        `  note: ${stale.file} has ${stale.now} ${stale.rule} finding(s), ${stale.count} recorded: lower the exception`
      )
    write(out.join("\n"))
  }
  return ok ? 0 : 1
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
