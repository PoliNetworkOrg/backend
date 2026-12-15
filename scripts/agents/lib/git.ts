import { spawnSync } from "node:child_process"

export type ChangeStatus = "added" | "modified" | "deleted" | "renamed" | "copied" | "typechange" | "untracked"

/** One changed path since the base. A rename lists its new path with the old one in `from`. */
export type Change = { path: string; status: ChangeStatus; from?: string }

export type GitResult = { code: number; stdout: string; stderr: string }

/** Runs git without a shell. `core.quotePath=false` keeps non-ASCII paths readable; `-z` output keeps spaces intact. */
export function git(root: string, args: readonly string[]): GitResult {
  const result = spawnSync("git", ["-c", "core.quotePath=false", ...args], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
  if (result.error) throw result.error
  return { code: result.status ?? 1, stdout: result.stdout, stderr: result.stderr }
}

function gitOrThrow(root: string, args: readonly string[]): string {
  const result = git(root, args)
  if (result.code !== 0) throw new Error(`git ${args.join(" ")} exited with ${result.code}: ${result.stderr.trim()}`)
  return result.stdout
}

export type Base =
  | { ok: true; ref: string; sha: string }
  /** No usable base: the caller runs broad checks and says why. */
  | { ok: false; ref: string; reason: string }

/** The default comparison target: `CHECK_CHANGED_BASE`, else `origin/main`. */
export function defaultTarget(env: NodeJS.ProcessEnv = process.env): string {
  return env.CHECK_CHANGED_BASE?.trim() || "origin/main"
}

/** The merge base of HEAD and `target`. Never throws: a missing ref or unrelated history is a missing base. */
export function resolveBase(root: string, target: string): Base {
  const verified = git(root, ["rev-parse", "--verify", "--quiet", `${target}^{commit}`])
  if (verified.code !== 0) return { ok: false, ref: target, reason: `${target} does not name a commit here` }
  const base = git(root, ["merge-base", "HEAD", target])
  if (base.code !== 0) return { ok: false, ref: target, reason: `HEAD has no merge base with ${target}` }
  return { ok: true, ref: target, sha: base.stdout.trim() }
}

const STATUS: Record<string, ChangeStatus> = {
  A: "added",
  M: "modified",
  D: "deleted",
  R: "renamed",
  C: "copied",
  T: "typechange",
}

/** Parses `git diff -z --name-status` output. Renames and copies carry two paths: source, then destination. */
export function parseNameStatus(output: string): Change[] {
  const tokens = output.split("\0")
  const changes: Change[] = []
  for (let index = 0; index < tokens.length; ) {
    const code = tokens[index++]
    if (!code) continue
    const status = STATUS[code[0] as string] ?? "modified"
    if (status === "renamed" || status === "copied") {
      const from = tokens[index++] as string
      const path = tokens[index++] as string
      changes.push({ path, status, from })
    } else changes.push({ path: tokens[index++] as string, status })
  }
  return changes
}

/**
 * Every path that differs from `base` in the working tree: committed, staged and unstaged edits, renames, deletions,
 * and untracked files that are not ignored.
 */
export function listChanges(root: string, base: string): Change[] {
  const tracked = parseNameStatus(gitOrThrow(root, ["diff", "-z", "--name-status", "-M", "--no-ext-diff", base, "--"]))
  const untracked = gitOrThrow(root, ["ls-files", "-z", "--others", "--exclude-standard"])
    .split("\0")
    .filter(Boolean)
    .map((path): Change => ({ path, status: "untracked" }))
  const byPath = new Map<string, Change>()
  for (const change of [...tracked, ...untracked]) byPath.set(change.path, change)
  return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path))
}

/** Every path a change touches: a rename counts for both its old and its new path. */
export function touchedPaths(changes: readonly Change[]): string[] {
  return [...new Set(changes.flatMap((change) => (change.from ? [change.from, change.path] : [change.path])))].sort()
}

export function repoRoot(cwd: string = process.cwd()): string {
  return gitOrThrow(cwd, ["rev-parse", "--show-toplevel"]).trim()
}
