import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { parseArgs } from "./lib/cli"
import { repoRoot } from "./lib/git"

/**
 * `bun run effect:guide -- <topic>`: where to read about an Effect topic for the version this checkout installed,
 * and the local code that already uses it. It prints paths, not documentation, so the answer matches the lockfile.
 *
 *   bun run effect:guide -- Service     Context.Service: the installed source, Effect's own guides, local services
 *   --json                              one JSON object
 */
export type Guide = {
  topic: string
  installed: { version: string; root: string } | null
  /** Effect's own instructions and docs shipped in the package, where present. */
  guides: string[]
  /** Installed source files for the topic. */
  sources: string[]
  /** Local modules that use Effect and mention the topic, and the tests beside them. */
  local: string[]
  tests: string[]
  notes: string[]
}

function walk(root: string, dir: string, out: string[], filter: (path: string) => boolean, limit = 5000) {
  if (!existsSync(join(root, dir)) || out.length > limit) return
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const path = dir ? `${dir}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules" && !entry.name.startsWith(".")) walk(root, path, out, filter, limit)
    } else if (filter(path)) out.push(path)
  }
}

/** Topic aliases: the name agents ask for, and the module that defines it. */
const ALIASES: Record<string, string> = {
  service: "Context",
  layer: "Layer",
  error: "Schema",
  taggederror: "Schema",
  testclock: "TestClock",
}

export function guide(root: string, topic: string): Guide {
  const notes: string[] = []
  const packageRoot = join(root, "node_modules", "effect")
  const manifest = join(packageRoot, "package.json")
  const installed = existsSync(manifest)
    ? {
        version: (JSON.parse(readFileSync(manifest, "utf8")) as { version: string }).version,
        root: relative(root, packageRoot),
      }
    : null
  const guides: string[] = []
  const sources: string[] = []
  if (!installed) notes.push("effect is not installed here; plan lane A1 adds effect@4.2.1 to package.json")
  else {
    for (const candidate of ["AGENTS.md", "README.md", "ai-docs/src/index.md"])
      if (existsSync(join(packageRoot, candidate))) guides.push(`${installed.root}/${candidate}`)
    const module = (ALIASES[topic.toLowerCase()] ?? topic).toLowerCase()
    const found: string[] = []
    walk(
      packageRoot,
      "src",
      found,
      (path) => path.endsWith(".ts") && path.split("/").at(-1)?.toLowerCase() === `${module}.ts`
    )
    if (!found.length)
      walk(packageRoot, "dist", found, (path) => path.split("/").at(-1)?.toLowerCase() === `${module}.d.ts`)
    sources.push(...found.slice(0, 5).map((path) => `${installed.root}/${path}`))
    if (!sources.length)
      notes.push(`no ${module}.ts in ${installed.root}/src or dist; search the package for "${topic}"`)
  }
  const local: string[] = []
  walk(root, "src", local, (path) => {
    if (!/\.tsx?$/.test(path)) return false
    const source = readFileSync(join(root, path), "utf8")
    return /from ["']effect(?:\/|["'])/.test(source) && source.toLowerCase().includes(topic.toLowerCase())
  })
  const tests: string[] = []
  const stems = local.map(
    (path) =>
      path
        .split("/")
        .at(-1)
        ?.replace(/\.tsx?$/, "") ?? ""
  )
  walk(
    root,
    "tests",
    tests,
    (path) =>
      /\.test\.tsx?$/.test(path) && stems.some((stem) => stem && readFileSync(join(root, path), "utf8").includes(stem))
  )
  if (!local.length)
    notes.push(
      "no local Effect module mentions this topic yet; plan lane A2's AssociationDelivery under src/runtime/ is the reference"
    )
  return { topic, installed, guides, sources, local, tests, notes }
}

export function main(argv: readonly string[], write = (text: string) => process.stdout.write(`${text}\n`)): number {
  const { flags, positionals } = parseArgs(argv, { booleans: ["json"], values: [] })
  const topic = positionals[0]
  if (!topic) {
    write("usage: bun run effect:guide -- <topic> [--json]")
    return 2
  }
  const result = guide(repoRoot(), topic)
  if (flags.json) write(JSON.stringify(result, null, 2))
  else {
    const section = (title: string, items: string[]) =>
      items.length ? [`${title}:`, ...items.map((item) => `  ${item}`)] : []
    write(
      [
        `effect:guide ${topic}: ${result.installed ? `effect ${result.installed.version}` : "effect not installed"}`,
        ...section("read", result.guides),
        ...section("source", result.sources),
        ...section("local code", result.local),
        ...section("local tests", result.tests),
        ...result.notes.map((note) => `note: ${note}`),
      ].join("\n")
    )
  }
  return result.installed ? 0 : 1
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
