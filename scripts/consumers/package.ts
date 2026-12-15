import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, readdir, readFile, rm, symlink } from "node:fs/promises"
import { builtinModules } from "node:module"
import { join, resolve } from "node:path"
import { runOrThrow } from "./exec"

/** The client package `bun run build:npm` writes and `npm pack` publishes. */
export const PACKAGE_NAME = "@polinetwork/backend"

export interface Tarball {
  file: string
  /** `name@version` from the packed package.json (the source version: release automation assigns the published one) */
  id: string
  version: string
  sha256: string
  /** npm's `sha512-…` integrity, as a lockfile records it */
  integrity: string
  bytes: number
}

export async function hashTarball(file: string) {
  const bytes = await readFile(file)
  return {
    sha256: createHash("sha256").update(bytes).digest("hex"),
    integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
    bytes: bytes.length,
  }
}

/** `bun run build:npm`, then `npm pack --ignore-scripts` from `package/` into `outDir`. */
export async function buildTarball(
  root: string,
  outDir: string,
  options: { skipBuild?: boolean; echo?: boolean } = {}
) {
  if (!options.skipBuild) {
    await runOrThrow(["bun", "run", "build:npm"], { cwd: root, echo: options.echo, timeoutMs: 15 * 60_000 })
  }
  await mkdir(outDir, { recursive: true })
  const packed = await runOrThrow(["npm", "pack", "--ignore-scripts", "--json", "--pack-destination", outDir], {
    cwd: join(root, "package"),
  })
  const [info] = parseNpmPackJson(packed.output)
  if (!info) throw new Error(`npm pack printed no result:\n${packed.output}`)
  return describeTarball(join(outDir, info.filename))
}

/** Downloads a published version with `npm pack <name>@<version>`: the baseline the candidate is compared with. */
export async function fetchPublishedTarball(version: string, outDir: string) {
  await mkdir(outDir, { recursive: true })
  const packed = await runOrThrow(
    ["npm", "pack", `${PACKAGE_NAME}@${version}`, "--ignore-scripts", "--json", "--pack-destination", outDir],
    { cwd: outDir }
  )
  const [info] = parseNpmPackJson(packed.output)
  if (!info) throw new Error(`npm pack printed no result:\n${packed.output}`)
  return describeTarball(join(outDir, info.filename))
}

/** npm prints notices before the JSON array; read from the first line that opens it. */
export function parseNpmPackJson(output: string): { filename: string; name: string; version: string }[] {
  const start = output.search(/^\[/m)
  if (start === -1) return []
  const end = output.lastIndexOf("]")
  return JSON.parse(output.slice(start, end + 1))
}

export async function describeTarball(file: string): Promise<Tarball> {
  const absolute = resolve(file)
  const listing = await runOrThrow(["tar", "-xOzf", absolute, "package/package.json"], { cwd: "/" })
  const manifest = JSON.parse(listing.output) as { name: string; version: string }
  return {
    file: absolute,
    id: `${manifest.name}@${manifest.version}`,
    version: manifest.version,
    ...(await hashTarball(absolute)),
  }
}

/**
 * Extracts the tarball into `dir`/package and returns that directory. With `modules`, `dir`/node_modules links to it,
 * so the declarations resolve their peers (the backend's own copies) the way a consumer's install would.
 */
export async function extractTarball(file: string, dir: string, modules?: string) {
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  await runOrThrow(["tar", "-xzf", file, "-C", dir], { cwd: dir })
  if (modules) await symlink(modules, join(dir, "node_modules"), "dir")
  return join(dir, "package")
}

// ---------------------------------------------------------------------------------------------------------------------
// Inspection

export type LeakKind = "effect" | "server-module" | "node-builtin" | "unlisted-import" | "relative-import"

export interface Leak {
  file: string
  kind: LeakKind
  specifier: string
  detail: string
}

/**
 * Modules of the server that must never reach the client's declarations or runtime: importing one in an emitted `.d.ts`
 * either fails for the consumer or, with `skipLibCheck`, silently turns the affected types into `any`.
 */
export const SERVER_MODULES = [
  "effect",
  "@effect/",
  "drizzle-orm",
  "pg",
  "postgres",
  "hono",
  "@hono/",
  "redis",
  "nodemailer",
  "@azure/",
  "@microsoft/",
  "octokit",
  "@octokit/",
  "sharp",
  "socket.io",
  "@socket.io/",
  "@hocuspocus/",
  "pino",
  "croner",
  "pdf-lib",
  "@pdf-lib/",
  "yjs",
  "react-email",
  "@react-email/",
  "@anthropic-ai/",
  "@t3-oss/",
  "bun",
  "bun:",
]

const NODE_BUILTINS = new Set(builtinModules)

/** Bare and relative module specifiers a declaration or bundle file refers to. */
export function moduleSpecifiers(text: string) {
  const found = new Set<string>()
  const patterns = [
    /\bfrom\s*["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\bimport\s+["']([^"']+)["']/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\/\/\/\s*<reference\s+(?:types|path)\s*=\s*["']([^"']+)["']/g,
  ]
  for (const pattern of patterns) for (const match of text.matchAll(pattern)) if (match[1]) found.add(match[1])
  return [...found].sort()
}

function matchesModule(specifier: string, name: string) {
  if (name.endsWith("/") || name.endsWith(":")) return specifier.startsWith(name)
  return specifier === name || specifier.startsWith(`${name}/`)
}

/** Effect's types spelled out in a declaration (a `Effect.Effect<…>` return type survives even without an import). */
const EFFECT_TYPES =
  /\b(?:Effect\.Effect|Layer\.Layer|Context\.Tag|Context\.Reference|Stream\.Stream|Schema\.Schema)\s*</g

/**
 * Classifies every module a file of the package refers to. `allowed` are the package's peer and regular dependencies:
 * anything else is resolved by chance, or not at all, in the consumer.
 */
export function inspectModuleText(file: string, text: string, allowed: string[], present: Set<string> = new Set()) {
  const leaks: Leak[] = []
  const specifiers = moduleSpecifiers(text)
  for (const specifier of specifiers) {
    if (specifier.startsWith(".")) {
      const target = join(file, "..", specifier).replace(/\\/g, "/")
      const candidates = [target, `${target}.d.ts`, `${target}.d.cts`, `${target}.js`, `${target}.cjs`]
      const known = candidates.some((candidate) => present.has(candidate)) || target.endsWith(".map")
      if (!known)
        leaks.push({ file, kind: "relative-import", specifier, detail: "refers to a file outside the tarball" })
      continue
    }
    if (allowed.some((name) => matchesModule(specifier, name))) continue
    const server = SERVER_MODULES.find((name) => matchesModule(specifier, name))
    if (server === "effect" || server === "@effect/") {
      leaks.push({ file, kind: "effect", specifier, detail: "imports Effect: its types must stay inside the server" })
    } else if (server) {
      leaks.push({ file, kind: "server-module", specifier, detail: "imports a server-only module" })
    } else if (specifier.startsWith("node:") || NODE_BUILTINS.has(specifier)) {
      leaks.push({ file, kind: "node-builtin", specifier, detail: "imports a Node built-in into the client package" })
    } else {
      leaks.push({
        file,
        kind: "unlisted-import",
        specifier,
        detail: "imports a module the package does not depend on",
      })
    }
  }
  if (file.endsWith(".d.ts") || file.endsWith(".d.cts") || file.endsWith(".d.mts")) {
    const effect = new Set<string>()
    for (const match of text.matchAll(EFFECT_TYPES)) effect.add(match[0].replace(/\s*<$/, ""))
    for (const name of effect) leaks.push({ file, kind: "effect", specifier: name, detail: "declares an Effect type" })
  }
  return { specifiers, leaks }
}

/** Names a module exports: `export { a, type B as C }` and `export const/function/class/type/interface X`. */
export function exportedNames(text: string) {
  const names = new Set<string>()
  for (const match of text.matchAll(/\bexport\s*(?:type\s*)?\{([^}]*)\}/g)) {
    for (const part of (match[1] ?? "").split(",")) {
      const clean = part.trim().replace(/^type\s+/, "")
      if (!clean) continue
      const alias = clean
        .split(/\s+as\s+/)
        .at(-1)
        ?.trim()
      if (alias) names.add(alias)
    }
  }
  for (const match of text.matchAll(
    /\bexport\s+(?:declare\s+)?(?:const|let|var|function|class|type|interface|enum)\s+([A-Za-z_$][\w$]*)/g
  )) {
    if (match[1]) names.add(match[1])
  }
  return [...names].sort()
}

export interface ExportTarget {
  condition: string
  path: string
  present: boolean
}

export interface Inspection {
  id: string
  files: string[]
  exportTargets: ExportTarget[]
  /** names of the declaration entry, i.e. what `import { … } from "@polinetwork/backend"` can name */
  typeExports: string[]
  /** names of the runtime entry */
  valueExports: string[]
  allowedModules: string[]
  declarationModules: string[]
  runtimeModules: string[]
  leaks: Leak[]
  ok: boolean
  problems: string[]
}

interface PackageManifest {
  name: string
  version: string
  main?: string
  module?: string
  types?: string
  exports?: unknown
  dependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
}

function exportTargets(manifest: PackageManifest) {
  const targets: { condition: string; path: string }[] = []
  for (const field of ["main", "module", "types"] as const) {
    const value = manifest[field]
    if (value) targets.push({ condition: field, path: value })
  }
  const walk = (value: unknown, condition: string) => {
    if (typeof value === "string") targets.push({ condition, path: value })
    else if (value && typeof value === "object") {
      for (const [key, inner] of Object.entries(value)) walk(inner, condition ? `${condition}.${key}` : key)
    }
  }
  walk(manifest.exports, "exports")
  return targets
}

async function listFiles(dir: string, prefix = ""): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true })
  const files: string[] = []
  for (const entry of entries) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) files.push(...(await listFiles(join(dir, entry.name), path)))
    else files.push(path)
  }
  return files.sort()
}

/** Reads an extracted package: its export targets, public names and every module its emitted files import. */
export async function inspectPackageDir(packageDir: string): Promise<Inspection> {
  const manifest = JSON.parse(await readFile(join(packageDir, "package.json"), "utf8")) as PackageManifest
  const files = await listFiles(packageDir)
  const present = new Set(files)
  const allowedModules = [
    ...Object.keys(manifest.peerDependencies ?? {}),
    ...Object.keys(manifest.dependencies ?? {}),
  ].sort()
  const problems: string[] = []
  const targets = exportTargets(manifest).map((target) => ({
    ...target,
    present: present.has(target.path.replace(/^\.\//, "")),
  }))
  for (const target of targets)
    if (!target.present) problems.push(`${target.condition} points to missing ${target.path}`)

  const leaks: Leak[] = []
  const declarationModules = new Set<string>()
  const runtimeModules = new Set<string>()
  for (const file of files) {
    const isDeclaration = /\.d\.[cm]?ts$/.test(file)
    const isRuntime = !isDeclaration && /\.[cm]?js$/.test(file)
    if (!isDeclaration && !isRuntime) continue
    const text = await readFile(join(packageDir, file), "utf8")
    const result = inspectModuleText(file, text, allowedModules, present)
    for (const specifier of result.specifiers) (isDeclaration ? declarationModules : runtimeModules).add(specifier)
    leaks.push(...result.leaks)
  }
  for (const leak of leaks) problems.push(`${leak.file}: ${leak.kind} ${leak.specifier} (${leak.detail})`)

  const typesEntry = targets.find((target) => target.condition === "types" && target.present)
  const runtimeEntry = targets.find((target) => target.condition === "module" && target.present)
  const typeExports = typesEntry ? exportedNames(await readFile(join(packageDir, typesEntry.path), "utf8")) : []
  const valueExports = runtimeEntry ? exportedNames(await readFile(join(packageDir, runtimeEntry.path), "utf8")) : []
  if (typeExports.length === 0) problems.push("the declaration entry exports nothing")
  if (!typeExports.includes("AppRouter")) problems.push("the declaration entry does not export AppRouter")

  return {
    id: `${manifest.name}@${manifest.version}`,
    files,
    exportTargets: targets,
    typeExports,
    valueExports,
    allowedModules,
    declarationModules: [...declarationModules].sort(),
    runtimeModules: [...runtimeModules].sort(),
    leaks,
    ok: problems.length === 0,
    problems,
  }
}

/** The declaration entry of an extracted package, as its `types` field names it. */
export async function declarationEntry(packageDir: string) {
  const manifest = JSON.parse(await readFile(join(packageDir, "package.json"), "utf8")) as PackageManifest
  const entry = join(packageDir, manifest.types ?? "dist/index.d.ts")
  if (!existsSync(entry)) throw new Error(`${packageDir} has no declaration entry ${manifest.types}`)
  return entry
}

export interface ExportDiff {
  added: string[]
  removed: string[]
}

export function diffNames(before: string[], after: string[]): ExportDiff {
  const old = new Set(before)
  const next = new Set(after)
  return { added: after.filter((name) => !old.has(name)), removed: before.filter((name) => !next.has(name)) }
}
