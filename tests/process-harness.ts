import { type ChildProcess, execFile, spawn } from "node:child_process"
import { mkdtemp } from "node:fs/promises"
import { connect, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

/** Builds `entry` the way `bun run build` builds the server: a production bundle for Bun, with linked source maps. */
export async function buildBundle(entry: string, extra: string[] = []) {
  const outdir = await mkdtemp(join(tmpdir(), "pn-bundle-"))
  await promisify(execFile)(
    "bun",
    ["build", entry, "--production", "--target", "bun", "--sourcemap=linked", "--outdir", outdir, ...extra],
    { timeout: 120_000 }
  )
  return outdir
}

export type Line = Record<string, unknown> & { msg?: string; event?: string }

/** A spawned process whose JSON stdout lines can be awaited. */
export class Running {
  readonly lines: Line[] = []
  readonly raw: string[] = []
  readonly exited: Promise<number | null>
  #waiters: { test: (line: Line) => boolean; resolve: (line: Line) => void }[] = []

  constructor(readonly child: ChildProcess) {
    let buffer = ""
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString()
      for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
        const text = buffer.slice(0, end)
        buffer = buffer.slice(end + 1)
        this.raw.push(text)
        let line: Line
        try {
          line = JSON.parse(text)
        } catch {
          continue
        }
        this.lines.push(line)
        this.#waiters = this.#waiters.filter((waiter) => {
          if (!waiter.test(line)) return true
          waiter.resolve(line)
          return false
        })
      }
    }
    child.stdout?.on("data", onData)
    child.stderr?.on("data", (chunk: Buffer) => this.raw.push(chunk.toString()))
    this.exited = new Promise((resolve) => child.on("exit", (code) => resolve(code)))
  }

  static start(args: string[], options: { cwd?: string; env: Record<string, string | undefined> }) {
    return new Running(spawn("bun", args, { cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "pipe"] }))
  }

  /** The first line, past or future, that passes `test`. */
  waitFor(test: (line: Line) => boolean, timeoutMs = 30_000): Promise<Line> {
    const seen = this.lines.find(test)
    if (seen) return Promise.resolve(seen)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`timed out waiting; output:\n${this.raw.join("\n").slice(-4000)}`)),
        timeoutMs
      )
      this.#waiters.push({
        test,
        resolve: (line) => {
          clearTimeout(timer)
          resolve(line)
        },
      })
    })
  }

  signal(signal: NodeJS.Signals) {
    this.child.kill(signal)
  }

  messages() {
    return this.lines.map((line) => line.msg ?? line.event)
  }

  /** Exit code, or a failure with the output if it does not exit in time. */
  async exit(timeoutMs = 30_000) {
    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`no exit; output:\n${this.raw.join("\n").slice(-4000)}`)), timeoutMs)
    )
    try {
      return await Promise.race([this.exited, timeout])
    } catch (error) {
      this.child.kill("SIGKILL")
      throw error
    }
  }
}

/** A plain HTTP/1.1 request on its own socket: the test controls when the body ends or the client goes away. */
export function rawRequest(port: number, head: string, body = "") {
  const socket: Socket = connect(port, "127.0.0.1")
  let data = ""
  socket.on("data", (chunk) => {
    data += chunk
  })
  socket.on("error", () => {})
  const response = new Promise<string>((resolve) => socket.on("close", () => resolve(data)))
  socket.write(`${head}\r\n\r\n${body}`)
  return { socket, response }
}

/** The status line of a GET, or the error code when the server refuses the connection. */
export async function get(port: number, path: string) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}${path}`)
    return { status: response.status, text: await response.text() }
  } catch (error) {
    return { status: 0, text: String((error as { cause?: { code?: string } }).cause?.code ?? error) }
  }
}
