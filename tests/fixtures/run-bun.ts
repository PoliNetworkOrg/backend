import { type ExecFileException, execFile } from "node:child_process"

/**
 * Runs `bun <args>` and returns its stdout. On failure the error names how the child ended (its exit code, or the
 * signal its timeout sent) and carries everything it printed, so a hang or crash in CI shows where the fixture got to.
 */
export function runBun(args: string[], options: { env?: NodeJS.ProcessEnv; timeout: number }): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("bun", args, { ...options, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout)
      const { code, killed, signal } = error as ExecFileException
      const ended = killed ? `was killed with ${signal} after ${options.timeout} ms` : `exited with ${code ?? signal}`
      reject(
        new Error(`bun ${args.join(" ")} ${ended}\n--- stdout\n${stdout}\n--- stderr\n${stderr}`, { cause: error })
      )
    })
  })
}
