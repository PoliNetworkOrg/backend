import { type ChildProcess, spawn } from "node:child_process"
import { createWriteStream, mkdirSync } from "node:fs"
import { join } from "node:path"

export type StepStatus = "pass" | "fail" | "timeout" | "interrupted" | "skipped" | "missing-db"

export type Step = {
  name: string
  command: readonly string[]
  env?: Record<string, string>
  /** Steps in the same group run one after another, e.g. Vitest runs that share a cache or a database. */
  group?: string
  /** Set when the step must not run; the status and note go into the report as they are. */
  preset?: { status: Exclude<StepStatus, "pass" | "fail" | "timeout" | "interrupted">; note: string }
}

export type StepResult = {
  name: string
  command: readonly string[]
  status: StepStatus
  durationMs: number
  /** Full output, kept on disk. */
  log?: string
  /** The first line worth reading in a failure. */
  diagnostic?: string
  note?: string
}

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g")
const PRIMARY = /(?:^|\s)(?:FAIL\b|×\s|✕\s|✗\s|error\s+TS\d+:|error:|AssertionError|✖)/
const FALLBACK = /(?:Error:|SyntaxError|TypeError|ReferenceError|ERR_[A-Z0-9_]+|failed|FAILED)/

/** The first actionable line of a failing step's output, or its last non-empty line. */
export function firstDiagnostic(output: string): string | undefined {
  const lines = output
    .replace(ANSI, "")
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim())
  const line = lines.find((candidate) => PRIMARY.test(candidate)) ?? lines.find((candidate) => FALLBACK.test(candidate))
  return (line ?? lines.at(-1))?.trim().slice(0, 300)
}

/** Default parallelism: two steps, or one on a machine with four cores or fewer. The VM is shared. */
export function defaultConcurrency(cores: number): number {
  return Math.max(1, Math.min(2, Math.floor(cores / 4)))
}

type Running = { child: ChildProcess; stop: (signal: NodeJS.Signals) => void }

/**
 * Runs steps with at most `concurrency` at once, each in its own process group so a timeout or an interruption stops
 * its whole tree. Output goes to `<logDir>/<step>.log`; the result keeps only the first diagnostic.
 */
export async function runSteps(
  steps: readonly Step[],
  options: {
    cwd: string
    logDir: string
    concurrency: number
    timeoutMs: number
    signal?: AbortSignal
    onResult?: (result: StepResult) => void
  }
): Promise<StepResult[]> {
  mkdirSync(options.logDir, { recursive: true })
  const running = new Set<Running>()
  const groups = new Map<string, Promise<unknown>>()
  let active = 0
  const waiting: Array<() => void> = []
  const acquire = () =>
    active < options.concurrency
      ? Promise.resolve(void active++)
      : new Promise<void>((resolve) => waiting.push(() => resolve(void active++)))
  const release = () => {
    active--
    waiting.shift()?.()
  }
  const onAbort = () => {
    for (const process of running) process.stop("SIGTERM")
  }
  options.signal?.addEventListener("abort", onAbort, { once: true })

  const runOne = async (step: Step): Promise<StepResult> => {
    if (step.preset)
      return {
        name: step.name,
        command: step.command,
        status: step.preset.status,
        durationMs: 0,
        note: step.preset.note,
      }
    if (options.signal?.aborted)
      return { name: step.name, command: step.command, status: "interrupted", durationMs: 0, note: "not started" }
    await acquire()
    const started = performance.now()
    const log = join(options.logDir, `${step.name.replace(/[^\w.-]+/g, "_")}.log`)
    try {
      const outcome = await new Promise<{ status: StepStatus; output: string }>((resolve) => {
        const file = createWriteStream(log)
        file.write(`$ ${step.command.join(" ")}\n`)
        const [command, ...args] = step.command as [string, ...string[]]
        const child = spawn(command, args, {
          cwd: options.cwd,
          env: { ...process.env, ...step.env },
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
        })
        let output = ""
        let timedOut = false
        const append = (chunk: Buffer) => {
          file.write(chunk)
          // Keep the start, where Vitest and tsc print the first failure, and a bounded tail.
          output = output.length < 2_000_000 ? output + chunk.toString() : output
        }
        child.stdout?.on("data", append)
        child.stderr?.on("data", append)
        const entry: Running = {
          child,
          stop: (signal) => {
            try {
              if (child.pid) process.kill(-child.pid, signal)
            } catch {}
            setTimeout(() => {
              try {
                if (child.pid && child.exitCode === null) process.kill(-child.pid, "SIGKILL")
              } catch {}
            }, 5_000).unref()
          },
        }
        running.add(entry)
        const timer = setTimeout(() => {
          timedOut = true
          entry.stop("SIGTERM")
        }, options.timeoutMs)
        const finish = (status: StepStatus) => {
          clearTimeout(timer)
          running.delete(entry)
          file.end()
          resolve({ status, output })
        }
        child.on("error", (error) => {
          append(Buffer.from(`\n${error.message}\n`))
          finish("fail")
        })
        child.on("close", (code) => {
          if (timedOut) finish("timeout")
          else if (options.signal?.aborted) finish("interrupted")
          else finish(code === 0 ? "pass" : "fail")
        })
      })
      const result: StepResult = {
        name: step.name,
        command: step.command,
        status: outcome.status,
        durationMs: Math.round(performance.now() - started),
        log,
      }
      if (outcome.status !== "pass") result.diagnostic = firstDiagnostic(outcome.output)
      return result
    } finally {
      release()
    }
  }

  try {
    return await Promise.all(
      steps.map((step) => {
        const previous = step.group ? (groups.get(step.group) ?? Promise.resolve()) : Promise.resolve()
        const result = previous.then(() => runOne(step))
        if (step.group)
          groups.set(
            step.group,
            result.catch(() => undefined)
          )
        return result.then((value) => {
          options.onResult?.(value)
          return value
        })
      })
    )
  } finally {
    options.signal?.removeEventListener("abort", onAbort)
  }
}
