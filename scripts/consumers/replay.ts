import { existsSync } from "node:fs"
import { copyFile, mkdir, readdir, readFile, realpath, rm, unlink, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { type RunResult, run, runOrThrow, tail } from "./exec"
import { PACKAGE_NAME } from "./package"

export interface ConsumerPin {
  name: string
  repo: string
  branch: string
  sha: string
  packageManager: "pnpm"
  typecheck: string[]
  /** `cheap` builds run by default; the others only with `--build all` */
  build?: { command: string[]; cheap: boolean }
  sourceDirs: string[]
  /** the website and the bot: an output change of a procedure they call fails until it is listed as reviewed */
  reviewOutputChanges?: boolean
  reviewed: {
    stringCalls: string[]
    casts: string[]
    missingAllowed: Record<string, string>
  }
  notes?: string
}

export interface TscError {
  file: string
  line: number
  code: string
  message: string
}

/** Parses `file(1,2): error TS1234: …` (tsc) and `file:1:2 - error TS1234: …` (pretty tsc, tsgo). */
export function parseTscErrors(output: string): TscError[] {
  const errors: TscError[] = []
  const seen = new Set<string>()
  const patterns = [
    /^(.+?)\((\d+),\d+\):\s+error\s+(TS\d+):\s+(.*)$/,
    /^(.+?):(\d+):\d+\s+-\s+error\s+(TS\d+):\s+(.*)$/,
    /^()()error\s+(TS\d+):\s+(.*)$/,
  ]
  for (const raw of output.split("\n")) {
    const line = raw.trim()
    for (const pattern of patterns) {
      const match = pattern.exec(line)
      if (!match) continue
      const error = {
        file: match[1] || "-",
        line: Number(match[2] || 0),
        code: match[3] ?? "",
        message: match[4] ?? "",
      }
      const key = errorKey(error)
      if (!seen.has(key)) errors.push(error)
      seen.add(key)
      break
    }
  }
  return errors
}

/** Lines stay stable across modes because the consumer's source is the same checkout. */
export const errorKey = (error: TscError) => `${error.file}:${error.line} ${error.code}`

export function newErrors(baseline: TscError[], candidate: TscError[]) {
  const known = new Set(baseline.map(errorKey))
  return candidate.filter((error) => !known.has(errorKey(error)))
}

export interface StepResult {
  ok: boolean
  durationMs: number
  command: string
  /** tail of the output when the step failed */
  tail?: string
}

export interface TypecheckResult extends StepResult {
  errors: TscError[]
}

function step(result: RunResult): StepResult {
  const ok = result.code === 0
  return {
    ok,
    durationMs: result.durationMs,
    command: result.command,
    ...(ok ? {} : { tail: tail(result.output, 40) }),
  }
}

export async function typecheck(dir: string, command: string[], echo = false): Promise<TypecheckResult> {
  const result = await run(command, { cwd: dir, echo, timeoutMs: 20 * 60_000 })
  const errors = parseTscErrors(result.output)
  return { ...step(result), errors }
}

/** A bare clone shared by every run, so a disposable copy needs no network once the pinned commit is fetched. */
export async function ensureMirror(pin: ConsumerPin, cacheDir: string) {
  const mirror = join(cacheDir, `${pin.name}.git`)
  if (!existsSync(mirror)) {
    await mkdir(cacheDir, { recursive: true })
    await runOrThrow(["git", "clone", "--quiet", "--bare", pin.repo, mirror], { cwd: cacheDir, timeoutMs: 10 * 60_000 })
  }
  const has = await run(["git", "cat-file", "-e", `${pin.sha}^{commit}`], { cwd: mirror })
  if (has.code !== 0) {
    await runOrThrow(["git", "fetch", "--quiet", "origin", pin.sha], { cwd: mirror, timeoutMs: 10 * 60_000 })
  }
  return mirror
}

/** A fresh checkout of the pinned commit; nothing in it outlives the run. */
export async function checkoutCopy(pin: ConsumerPin, mirror: string, workDir: string) {
  const dir = join(workDir, pin.name)
  await rm(dir, { recursive: true, force: true })
  await mkdir(workDir, { recursive: true })
  await runOrThrow(["git", "clone", "--quiet", "--shared", "--no-checkout", mirror, dir], { cwd: workDir })
  await runOrThrow(["git", "checkout", "--quiet", "--detach", pin.sha], { cwd: dir })
  return dir
}

export async function frozenInstall(pin: ConsumerPin, dir: string, echo = false) {
  if (pin.packageManager !== "pnpm") throw new Error(`${pin.name}: only pnpm consumers are supported`)
  return step(await run(["pnpm", "install", "--frozen-lockfile"], { cwd: dir, echo, timeoutMs: 20 * 60_000 }))
}

/** The installed client package's directory, through pnpm's symlink. */
export async function installedPackageDir(dir: string) {
  const link = join(dir, "node_modules", PACKAGE_NAME)
  if (!existsSync(link)) return null
  return realpath(link)
}

export async function installedVersion(dir: string) {
  const packageDir = await installedPackageDir(dir)
  if (!packageDir) return null
  return (JSON.parse(await readFile(join(packageDir, "package.json"), "utf8")) as { version: string }).version
}

export interface ResolvedPeer {
  wanted: string
  resolved: string | null
  optional: boolean
}

/** The version of each peer the installed client package resolves, looked up the way Node would from its directory. */
export async function resolvedPeers(dir: string) {
  const packageDir = await installedPackageDir(dir)
  if (!packageDir) return {}
  const manifest = JSON.parse(await readFile(join(packageDir, "package.json"), "utf8")) as {
    peerDependencies?: Record<string, string>
    peerDependenciesMeta?: Record<string, { optional?: boolean }>
  }
  const peers: Record<string, ResolvedPeer> = {}
  for (const [name, wanted] of Object.entries(manifest.peerDependencies ?? {})) {
    let resolved: string | null = null
    for (let at = packageDir; at !== dirname(at); at = dirname(at)) {
      const candidate = join(at, "node_modules", name, "package.json")
      if (existsSync(candidate)) {
        resolved = (JSON.parse(await readFile(candidate, "utf8")) as { version: string }).version
        break
      }
    }
    peers[name] = { wanted, resolved, optional: manifest.peerDependenciesMeta?.[name]?.optional === true }
  }
  return peers
}

/**
 * Replaces the installed package's declarations with the candidate's and keeps everything else, peers included: the
 * comparison isolates type changes. The old file is unlinked first, because pnpm hard-links it from its global store.
 */
export async function swapDeclarations(dir: string, candidatePackageDir: string) {
  const packageDir = await installedPackageDir(dir)
  if (!packageDir) throw new Error(`${dir} has no ${PACKAGE_NAME} installed`)
  const source = join(candidatePackageDir, "dist")
  const target = join(packageDir, "dist")
  const swapped: string[] = []
  for (const name of await readdir(source)) {
    if (!/\.d\.[cm]?ts$/.test(name)) continue
    const destination = join(target, name)
    await unlink(destination).catch(() => undefined)
    await copyFile(join(source, name), destination)
    swapped.push(name)
  }
  return swapped
}

/** pnpm's peer warnings, as printed after an install. */
export function peerWarnings(output: string) {
  const lines = output.split("\n")
  const start = lines.findIndex((line) => /Issues with peer dependencies/i.test(line))
  const warnings = lines
    .filter((line) => /unmet peer|missing peer|incorrect peer/i.test(line))
    .map((line) => line.trim())
  if (start === -1) return warnings
  const section = lines.slice(start + 1).filter((line) => /^\s*[│├└]/.test(line) || /✕|missing|unmet/i.test(line))
  return [...new Set([...warnings, ...section.map((line) => line.trim())])]
}

/** Installs the actual tarball in the copy: the dependency points to the file and pnpm resolves its peers afresh. */
export async function installTarball(dir: string, tarball: string, echo = false) {
  const manifestFile = join(dir, "package.json")
  const manifest = JSON.parse(await readFile(manifestFile, "utf8")) as Record<string, Record<string, string>>
  const section = manifest.devDependencies?.[PACKAGE_NAME] ? "devDependencies" : "dependencies"
  manifest[section] = { ...manifest[section], [PACKAGE_NAME]: `file:${tarball}` }
  await writeFile(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`)
  const result = await run(["pnpm", "install", "--no-frozen-lockfile"], { cwd: dir, echo, timeoutMs: 20 * 60_000 })
  return { ...step(result), peerWarnings: peerWarnings(result.output) }
}

export async function build(dir: string, command: string[], echo = false) {
  return step(await run(command, { cwd: dir, echo, timeoutMs: 30 * 60_000 }))
}
