import { cp, mkdir, readFile, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import SuperJSON from "superjson"
import { buildHost } from "./build"
import {
  createDatabase,
  databaseOid,
  dropDatabase,
  explain,
  type Pg,
  readStatements,
  resetStatements,
  withDatabase,
} from "./pg"
import { TRIAL_RECORD_VERSION, type TrialRecord } from "./record"
import {
  type Call,
  type DatasetShape,
  scenario as findScenario,
  type Scenario,
  type ScenarioOptions,
} from "./scenarios"

/** A built revision: its directory, the commit, and the bundled host. */
export type Checkout = { label: string; dir: string; revision: string; bundle: string; cleanup: () => Promise<void> }

export type Arrival = { kind: "burst" } | { kind: "closed" } | { kind: "rate"; perSecond: number }

export type TrialOptions = {
  runId: string
  scenario: Scenario
  variant: string
  round: number
  order: number
  concurrency: number
  calls: number
  warmup: number
  arrival: Arrival
  /** Background writes per second during the measured calls; 0 for none. */
  churn: number
  timeoutMs: number
  seed: number
  shape: DatasetShape
  size: string
  scale: number
  options: ScenarioOptions
  /** Directory for raw artifacts (plans, statements); null to skip them. */
  artifacts: string | null
  env: Record<string, unknown>
}

const REPO = resolve(import.meta.dir, "../..")

async function git(args: string[], cwd = REPO) {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed: ${err.trim()}`)
  return out.trim()
}

/** The working tree itself, as it is (dirty state recorded in the revision). */
export async function currentCheckout(): Promise<Checkout> {
  const sha = await git(["rev-parse", "HEAD"])
  const dirty = (await git(["status", "--porcelain", "--untracked-files=no"])).length > 0
  return {
    label: "current",
    dir: REPO,
    revision: dirty ? `${sha}-dirty` : sha,
    bundle: await buildHost(REPO),
    cleanup: async () => {},
  }
}

/**
 * A detached worktree of `rev`, with this harness copied in (so old revisions can be measured) and its host bundled.
 * Shares this checkout's node_modules when the lockfiles match, otherwise installs the revision's frozen lockfile.
 * `cleanup` removes the worktree.
 */
export async function worktreeCheckout(rev: string, label: string, runId: string): Promise<Checkout> {
  const sha = await git(["rev-parse", "--verify", `${rev}^{commit}`])
  const root = process.env.BENCH_WORKTREE_ROOT ?? join(tmpdir(), "pn-bench-worktrees")
  await mkdir(root, { recursive: true })
  const dir = join(root, `${runId}-${label}`)
  await git(["worktree", "add", "--detach", dir, sha])
  const cleanup = async () => {
    await git(["worktree", "remove", "--force", dir]).catch(() => rm(dir, { recursive: true, force: true }))
    await git(["worktree", "prune"]).catch(() => {})
  }
  try {
    const harness = join(dir, ".bench/harness")
    await cp(import.meta.dir, harness, { recursive: true })
    const [mine, theirs] = await Promise.all([
      readFile(join(REPO, "bun.lock"), "utf8"),
      readFile(join(dir, "bun.lock"), "utf8").catch(() => ""),
    ])
    if (mine === theirs) await symlink(join(REPO, "node_modules"), join(dir, "node_modules"), "dir")
    else {
      const install = Bun.spawn(["bun", "install", "--frozen-lockfile"], {
        cwd: dir,
        stdout: "ignore",
        stderr: "inherit",
      })
      if ((await install.exited) !== 0) throw new Error(`bun install --frozen-lockfile failed for ${sha}`)
    }
    return { label, dir, revision: sha, bundle: await buildHost(dir, join(harness, "host.ts")), cleanup }
  } catch (error) {
    await cleanup()
    throw error
  }
}

function hostEnv(pg: Pg, database: string, encryptionKey: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    TZ: "UTC",
    NODE_ENV: "production",
    LOG_LEVEL: "error",
    DB_HOST: pg.host,
    DB_PORT: String(pg.port),
    DB_USER: pg.appUser,
    DB_PASS: pg.appPassword,
    DB_NAME: database,
    ENCRYPTION_KEY: encryptionKey,
  }
}

/** Creates and fills the template database of one data set for one checkout, and returns its row counts. */
export async function prepareTemplate(
  pg: Pg,
  checkout: Checkout,
  name: string,
  scenario: Scenario,
  shape: DatasetShape,
  encryptionKey: string
): Promise<Record<string, number>> {
  await createDatabase(pg, name)
  const proc = Bun.spawn(
    ["bun", "--no-env-file", checkout.bundle, "prepare", scenario.dataset, JSON.stringify(shape)],
    {
      cwd: checkout.dir,
      env: hostEnv(pg, name, encryptionKey),
      stdout: "inherit",
      stderr: "inherit",
    }
  )
  if ((await proc.exited) !== 0) throw new Error(`Seeding ${scenario.dataset} for ${checkout.revision} failed`)
  return withDatabase(pg, name, async (sql) => {
    await sql.unsafe("VACUUM (ANALYZE)")
    await sql.unsafe("CHECKPOINT")
    const rows: Record<string, number> = {}
    for (const table of scenario.tables) {
      const [row] = await sql.unsafe(`SELECT count(*)::int AS n FROM ${table}`)
      rows[table] = row.n
    }
    return rows
  })
}

type Host = { base: string; pid: number; procedures: Set<string>; startupMs: number; stop: () => Promise<void> }

async function startHost(pg: Pg, checkout: Checkout, database: string, encryptionKey: string): Promise<Host> {
  const started = performance.now()
  const proc = Bun.spawn(["bun", "--no-env-file", checkout.bundle, "serve"], {
    cwd: checkout.dir,
    env: hostEnv(pg, database, encryptionKey),
    stdout: "pipe",
    stderr: "inherit",
  })
  const stop = async () => {
    proc.kill("SIGTERM")
    const timer = setTimeout(() => proc.kill("SIGKILL"), 5000)
    await proc.exited
    clearTimeout(timer)
  }
  const reader = proc.stdout.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  const deadline = setTimeout(() => proc.kill("SIGKILL"), 60_000)
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) throw new Error("The benchmark host exited before it was ready")
      buffer += decoder.decode(value, { stream: true })
      for (const line of buffer.split("\n")) {
        if (!line.includes('"bench":"ready"')) continue
        const ready = JSON.parse(line) as { port: number; procedures: string[] }
        // Keep draining stdout so the host never blocks on a full pipe.
        void (async () => {
          while (!(await reader.read()).done) {}
        })().catch(() => {})
        return {
          base: `http://127.0.0.1:${ready.port}`,
          pid: proc.pid,
          procedures: new Set(ready.procedures),
          startupMs: performance.now() - started,
          stop,
        }
      }
    }
  } catch (error) {
    await stop()
    throw error
  } finally {
    clearTimeout(deadline)
  }
}

/** Resident set size of a process from /proc (Linux), without asking the process; null elsewhere. */
async function rssOf(pid: number): Promise<number | null> {
  try {
    const status = await Bun.file(`/proc/${pid}/status`).text()
    const kb = /^VmRSS:\s+(\d+) kB/m.exec(status)?.[1]
    return kb ? Number(kb) * 1024 : null
  } catch {
    return null
  }
}

const MUTATIONS = new Set(["tg.messages.add"])

export type CallResult = { ms: number | null; bytes: number | null; error: string | null; hash: string | null }

/** Sends one logical call as the tRPC HTTP batch link would, and times it from start through decode. */
export async function send(base: string, call: Call, timeoutMs: number): Promise<CallResult> {
  const paths = call.procedures.map((p) => p.path).join(",")
  const input = JSON.stringify(Object.fromEntries(call.procedures.map((p, i) => [i, SuperJSON.serialize(p.input)])))
  const mutation = call.procedures.some((p) => MUTATIONS.has(p.path))
  const url = `${base}/rpc/${paths}?batch=1${mutation ? "" : `&input=${encodeURIComponent(input)}`}`
  const start = performance.now()
  try {
    const response = await fetch(url, {
      method: mutation ? "POST" : "GET",
      body: mutation ? input : undefined,
      headers: { "x-bench-actor": call.actor, ...(mutation ? { "content-type": "application/json" } : {}) },
      signal: AbortSignal.timeout(timeoutMs),
    })
    const body = await response.bytes()
    const text = new TextDecoder().decode(body)
    const items = JSON.parse(text) as Array<{ result?: { data: unknown }; error?: { json?: { message?: string } } }>
    let error: string | null = null
    for (const item of items) {
      if (item.error) {
        error ??= item.error.json?.message ?? "tRPC error"
        continue
      }
      const value = SuperJSON.deserialize(item.result?.data as never) as unknown
      if (value === false) error ??= "returned false"
      else if (value && typeof value === "object") {
        const v = value as { error?: unknown; success?: unknown }
        if (v.success === false) error ??= "success: false"
        else if (v.error != null) error ??= `error: ${String(v.error)}`
      }
    }
    const ms = performance.now() - start
    const hash = Bun.hash(JSON.stringify(items.map((item) => item.result?.data ?? null))).toString(16)
    return { ms, bytes: body.length, error: response.ok ? error : (error ?? `HTTP ${response.status}`), hash }
  } catch (e) {
    const timedOut = e instanceof DOMException && e.name === "TimeoutError"
    return { ms: null, bytes: null, error: timedOut ? "timeout" : String(e), hash: null }
  }
}

type Measured = {
  results: Array<CallResult & { key: string }>
  wallMs: number
  offered: number
  dropped: number
  maxInFlight: number
  lateMs: number[]
}

async function measure(
  base: string,
  plan: (index: number) => Call,
  count: number,
  concurrency: number,
  arrival: Arrival,
  timeoutMs: number,
  first = 0
): Promise<Measured> {
  const results: Measured["results"] = []
  let inFlight = 0
  let maxInFlight = 0
  const one = async (index: number) => {
    const call = plan(first + index)
    inFlight++
    maxInFlight = Math.max(maxInFlight, inFlight)
    const result = await send(base, call, timeoutMs)
    inFlight--
    results.push({ ...result, key: call.key })
  }
  const started = performance.now()
  let dropped = 0
  const lateMs: number[] = []
  if (arrival.kind === "burst") {
    for (let i = 0; i < count; i += concurrency)
      await Promise.all(Array.from({ length: Math.min(concurrency, count - i) }, (_, j) => one(i + j)))
  } else if (arrival.kind === "closed") {
    let next = 0
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (next < count) await one(next++)
      })
    )
  } else {
    // Open loop: call i is offered at i / rate; when `concurrency` calls are already in flight it is dropped.
    const pending: Promise<void>[] = []
    for (let i = 0; i < count; i++) {
      const due = started + (i * 1000) / arrival.perSecond
      const wait = due - performance.now()
      if (wait > 0) await Bun.sleep(wait)
      lateMs.push(Math.max(0, performance.now() - due))
      if (inFlight >= concurrency) {
        dropped++
        continue
      }
      pending.push(one(i))
    }
    await Promise.all(pending)
  }
  return { results, wallMs: performance.now() - started, offered: count, dropped, maxInFlight, lateMs }
}

/** Runs background writes at `perSecond` until `stop` resolves; returns how many ran and failed. */
async function churn(
  pg: Pg,
  database: string,
  base: string,
  scenario: Scenario,
  shape: DatasetShape,
  perSecond: number,
  timeoutMs: number,
  stop: Promise<void>
) {
  const make = scenario.churn
  if (!make || perSecond <= 0) return null
  let done = false
  void stop.then(() => {
    done = true
  })
  let ops = 0
  let failed = 0
  await withDatabase(pg, database, async (sql) => {
    const started = performance.now()
    while (!done) {
      const op = make(ops, shape)
      ops++
      try {
        if ("sql" in op) await sql.unsafe(op.sql)
        else if ((await send(base, op.call, timeoutMs)).error) failed++
      } catch {
        failed++
      }
      const wait = started + (ops * 1000) / perSecond - performance.now()
      if (wait > 0) await Promise.race([Bun.sleep(wait), stop])
    }
  })
  return { ops, failed, perSecond }
}

export async function runTrial(pg: Pg, checkout: Checkout, template: string, encryptionKey: string, t: TrialOptions) {
  const database = `bench_${t.runId}_trial`
  await createDatabase(pg, database, template)
  const host = await startHost(pg, checkout, database, encryptionKey)
  try {
    const plan = t.scenario.plan({
      seed: t.seed,
      shape: t.shape,
      has: (path) => host.procedures.has(path),
      options: t.options,
    })
    // Warm-up calls use the same sequence from a far offset, and are never recorded.
    const warm = await measure(
      host.base,
      plan,
      t.warmup * t.concurrency,
      t.concurrency,
      { kind: "burst" },
      t.timeoutMs,
      1_000_000
    )
    const oid = await databaseOid(pg, database)
    await resetStatements(pg, oid)
    let stopChurn = () => {}
    const churnDone = new Promise<void>((resolve) => {
      stopChurn = resolve
    })
    const background = churn(pg, database, host.base, t.scenario, t.shape, t.churn, t.timeoutMs, churnDone)
    // The process peak includes start-up; sample the RSS of the measured calls separately.
    let measuredRss = await rssOf(host.pid)
    const sampler = setInterval(async () => {
      const rss = await rssOf(host.pid)
      if (rss !== null) measuredRss = Math.max(measuredRss ?? 0, rss)
    }, 100)
    const measured = await measure(host.base, plan, t.calls, t.concurrency, t.arrival, t.timeoutMs)
    clearInterval(sampler)
    stopChurn()
    const churned = await background
    const statements = await readStatements(pg, oid)
    const rss = (await (await fetch(`${host.base}/__bench/rss`)).json()) as { peakRssBytes: number; rssBytes: number }

    const outputs: Record<string, string> = {}
    for (const result of measured.results) {
      if (!result.hash) continue
      const seen = outputs[result.key]
      outputs[result.key] = seen === undefined || seen === result.hash ? result.hash : "varies"
    }
    const completed = measured.results.filter((r) => r.ms !== null)
    const errorSamples = [...new Set(measured.results.map((r) => r.error).filter(Boolean))].slice(0, 5)
    const sortedLate = measured.lateMs.toSorted((a, b) => a - b)

    if (t.artifacts) {
      const plans: Record<string, unknown> = {}
      for (const [name, query] of Object.entries(t.scenario.explain?.(t.shape) ?? {}))
        plans[name] = await explain(pg, database, query)
      await Bun.write(
        join(t.artifacts, `${t.scenario.name}-c${t.concurrency}-${t.variant}-r${t.round}.json`),
        JSON.stringify({ revision: checkout.revision, plans, statements: statements.top }, null, 2)
      )
    }

    const record: TrialRecord = {
      schemaVersion: TRIAL_RECORD_VERSION,
      scenario: t.scenario.name,
      revision: checkout.revision,
      seed: t.seed,
      variant: t.variant,
      concurrency: t.concurrency,
      callCount: t.calls - measured.dropped,
      errors: measured.results.filter((r) => r.error).length,
      durationsMs: completed.map((r) => Math.round((r.ms as number) * 1000) / 1000),
      bytes: measured.results.map((r) => r.bytes),
      queryCount: statements.queryCount,
      peakRssBytes: rss.peakRssBytes,
      meta: {
        runId: t.runId,
        round: t.round,
        order: t.order,
        size: t.size,
        scale: t.scale,
        arrival: t.arrival.kind === "rate" ? `rate:${t.arrival.perSecond}` : t.arrival.kind,
        warmup: t.warmup * t.concurrency,
        firstWarmupMs: warm.results[0]?.ms ?? null,
        startupMs: Math.round(host.startupMs),
        offered: measured.offered,
        dropped: measured.dropped,
        completed: completed.length,
        timedOut: measured.results.filter((r) => r.error === "timeout").length,
        maxInFlight: measured.maxInFlight,
        startLateP95Ms: sortedLate.length ? sortedLate[Math.ceil(0.95 * sortedLate.length) - 1] : null,
        wallMs: Math.round(measured.wallMs),
        throughputPerSecond: Math.round((completed.length / measured.wallMs) * 1000 * 100) / 100,
        churn: churned,
        measuredPeakRssBytes: measuredRss,
        walBytes: statements.walBytes,
        rowsTouched: statements.rows,
        sharedBlocks: statements.sharedBlksHit + statements.sharedBlksRead,
        outputs,
        errorSamples,
        options: t.options,
        env: t.env,
      },
    }
    return record
  } finally {
    await host.stop()
    await dropDatabase(pg, database)
  }
}

export { findScenario }
