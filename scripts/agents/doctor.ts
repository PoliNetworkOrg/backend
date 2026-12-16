import { spawnSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { parseArgs } from "./lib/cli"
import { defaultTarget, git, repoRoot, resolveBase } from "./lib/git"
import { SHARED_PORTS } from "./lib/test-db"

/**
 * `bun run agent:doctor`: what this checkout can run. Required tools fail the command; optional ones only explain
 * which suites will skip. It reads no secret values.
 */
export type Check = { name: string; status: "ok" | "missing" | "warn"; required: boolean; detail: string }

type Probe = (command: string, args: readonly string[]) => { code: number; stdout: string }

const probe: Probe = (command, args) => {
  const result = spawnSync(command, args, { encoding: "utf8", timeout: 10_000 })
  return {
    code: result.error ? 127 : (result.status ?? 1),
    stdout: `${result.stdout ?? ""}${result.stderr ?? ""}`.trim(),
  }
}

function versionAtLeast(found: string, wanted: string): boolean {
  const a = found.split(".").map(Number)
  const b = wanted.split(".").map(Number)
  for (let index = 0; index < 3; index++) {
    if ((a[index] ?? 0) !== (b[index] ?? 0)) return (a[index] ?? 0) > (b[index] ?? 0)
  }
  return true
}

export function runChecks(root: string, env: NodeJS.ProcessEnv, run: Probe = probe): Check[] {
  const checks: Check[] = []
  const tool = (name: string, args: string[], required: boolean, why: string) => {
    const result = run(name, args)
    const version = (result.stdout.split("\n")[0] ?? "").slice(0, 60)
    checks.push({
      name,
      status: result.code === 0 ? "ok" : required ? "missing" : "warn",
      required,
      detail: result.code === 0 ? version : why,
    })
    return result.code === 0 ? version : null
  }
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { engines?: { bun?: string } }
  const wanted = manifest.engines?.bun?.replace(/^[^\d]*/, "") ?? "0.0.0"
  const bun = tool("bun", ["--version"], true, "install Bun")
  if (bun && !versionAtLeast(bun, wanted)) {
    const last = checks.at(-1) as Check
    last.status = "missing"
    last.detail = `${bun}, package.json needs >= ${wanted}`
  }
  tool("git", ["--version"], true, "install git")
  tool("node", ["--version"], true, "Vitest runs on Node")
  const dockerOk = tool(
    "docker",
    ["info", "--format", "{{.ServerVersion}}"],
    false,
    "no Docker daemon: PostgreSQL suites and agent:test-db cannot run"
  )
  if (dockerOk && env.DOCKER_HOST && !/^unix:\/\//.test(env.DOCKER_HOST))
    checks.push({
      name: "docker host",
      status: "warn",
      required: false,
      detail: `DOCKER_HOST=${env.DOCKER_HOST}: agent:test-db refuses non-local daemons`,
    })
  tool("openssl", ["version"], false, "needed to generate ENCRYPTION_KEY for a local server")
  tool("curl", ["--version"], false, "needed for the stand-in smoke check")
  tool("xelatex", ["--version"], false, "regulations PDF compile tests skip")

  checks.push({
    name: "dependencies",
    status: existsSync(join(root, "node_modules", ".bin", "vitest")) ? "ok" : "missing",
    required: true,
    detail: existsSync(join(root, "node_modules", ".bin", "vitest"))
      ? "installed"
      : "run bun install --frozen-lockfile",
  })
  const base = resolveBase(root, defaultTarget(env))
  checks.push({
    name: "comparison base",
    status: base.ok ? "ok" : "warn",
    required: false,
    detail: base.ok
      ? `${base.ref} at ${base.sha.slice(0, 12)}`
      : `${base.reason}: check:changed will run everything (git fetch origin)`,
  })
  for (const variable of ["SEED_TEST_DB_PORT", "FRESHMAN_TEST_DB_PORT"]) {
    const value = env[variable]
    const port = Number(value)
    checks.push({
      name: variable,
      status: !value ? "warn" : SHARED_PORTS.has(port) && variable !== "SEED_TEST_DB_PORT" ? "warn" : "ok",
      required: false,
      detail: !value
        ? "unset: database suites skip; bun run agent:test-db provides one"
        : SHARED_PORTS.has(port)
          ? `port ${port} looks shared; use a disposable instance`
          : `port ${port}`,
    })
  }
  // Secrets of the local stand-in and of .env must stay out of commits.
  for (const path of [".env", ".dev-idp/keys.json"]) {
    const ignored = git(root, ["check-ignore", "-q", path]).code === 0
    checks.push({
      name: `ignored ${path}`,
      status: ignored ? "ok" : "missing",
      required: true,
      detail: ignored ? "git ignores it" : "add it to .gitignore before generating keys",
    })
  }
  return checks
}

export function main(argv: readonly string[], write = (text: string) => process.stdout.write(`${text}\n`)): number {
  const { flags } = parseArgs(argv, { booleans: ["json"], values: [] })
  const checks = runChecks(repoRoot(), process.env)
  const ok = checks.every((check) => !check.required || check.status === "ok")
  if (flags.json) write(JSON.stringify({ ok, checks }, null, 2))
  else
    write(
      [
        ...checks.map((check) => `  ${check.status.padEnd(7)} ${check.name.padEnd(24)} ${check.detail}`),
        ok ? "agent:doctor: ready" : "agent:doctor: fix the missing items above",
      ].join("\n")
    )
  return ok ? 0 : 1
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
