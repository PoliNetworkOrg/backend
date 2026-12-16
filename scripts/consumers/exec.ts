import { spawn } from "node:child_process"

export interface RunResult {
  command: string
  code: number | null
  /** stdout and stderr interleaved, ANSI colours removed, capped at the last `OUTPUT_CAP` characters */
  output: string
  durationMs: number
  timedOut: boolean
}

const OUTPUT_CAP = 4_000_000
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, "g")

export function stripAnsi(text: string) {
  return text.replace(ANSI, "")
}

export interface RunOptions {
  cwd: string
  env?: Record<string, string | undefined>
  timeoutMs?: number
  /** Echo the output to stderr as it arrives. */
  echo?: boolean
}

/** Runs a command without a shell. Never rejects: a missing binary or a timeout is a failed `RunResult`. */
export function run(argv: string[], options: RunOptions): Promise<RunResult> {
  const [bin, ...args] = argv
  if (!bin) throw new Error("run: empty command")
  const started = performance.now()
  const command = argv.join(" ")
  return new Promise((resolve) => {
    let output = ""
    let timedOut = false
    const child = spawn(bin, args, {
      cwd: options.cwd,
      env: { ...process.env, CI: "1", FORCE_COLOR: "0", NO_COLOR: "1", ...options.env },
      stdio: ["ignore", "pipe", "pipe"],
    })
    const append = (chunk: Buffer) => {
      const text = chunk.toString("utf8")
      if (options.echo) process.stderr.write(text)
      output += text
      if (output.length > OUTPUT_CAP) output = output.slice(-OUTPUT_CAP)
    }
    child.stdout.on("data", append)
    child.stderr.on("data", append)
    const timer = options.timeoutMs
      ? setTimeout(() => {
          timedOut = true
          child.kill("SIGTERM")
        }, options.timeoutMs)
      : undefined
    const finish = (code: number | null) => {
      if (timer) clearTimeout(timer)
      resolve({
        command,
        code,
        output: stripAnsi(output),
        durationMs: Math.round(performance.now() - started),
        timedOut,
      })
    }
    child.on("error", (error) => {
      output += `\n${error.message}`
      finish(null)
    })
    child.on("close", (code) => finish(code))
  })
}

/** Like `run`, but throws with the tail of the output when the command fails. */
export async function runOrThrow(argv: string[], options: RunOptions): Promise<RunResult> {
  const result = await run(argv, options)
  if (result.code !== 0) {
    throw new Error(
      `${result.command} failed (${result.timedOut ? "timeout" : `exit ${result.code}`}):\n${tail(result.output)}`
    )
  }
  return result
}

export function tail(text: string, lines = 30) {
  return text.trimEnd().split("\n").slice(-lines).join("\n")
}
