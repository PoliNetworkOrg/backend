import { appendFile, mkdir, readFile } from "node:fs/promises"
import { cpus, totalmem } from "node:os"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { startPg } from "./pg"
import { parseTrialRecords, type TrialRecord } from "./record"
import { compareRecords, formatReport } from "./report"
import {
  type Arrival,
  type Checkout,
  currentCheckout,
  prepareTemplate,
  runTrial,
  type TrialOptions,
  worktreeCheckout,
} from "./runner"
import { datasetShape, SCENARIO_NAMES, type ScenarioOptions, type Size, scenario } from "./scenarios"

const USAGE = `Usage: bun run bench -- <command> [options]

  run [--variant NAME]       measure this working tree (dirty state is recorded)
  ab <revA> <revB>           build both revisions in temporary worktrees and alternate AB/BA rounds
  compare <file.jsonl>...    report records; two files are compared as A (first) and B (second)

Options for run and ab:
  --scenario LIST            comma-separated, or "all" (default): ${SCENARIO_NAMES.join(", ")}
  --size smoke|full          data and call defaults (default smoke: seconds per trial)
  --scale N                  multiply data sizes, e.g. 10 for the 10x data run
  --calls N                  measured calls per trial (default: scenario's smoke count / 2 for ab, full: 200)
  --rounds N                 rounds; ab alternates AB and BA (default smoke 2 for ab and 1 for run, full 6)
  --concurrency LIST         calls in flight, e.g. 1,4,16,32 (default: the scenario's, as in the study)
  --arrival burst|closed|rate:N   groups of N at once (default), N closed-loop workers, or open loop at N/s
  --churn N                  background writes per second (search: label churn, history: bot ingestion)
  --skew                     history: Zipf-distributed (popular) authors
  --overview auto|lists|counts    Admin overview procedures (default auto: A6 counts where all exist)
  --warmup N                 warm-up rounds per trial (default: the scenario's)
  --seed N                   call-schedule seed (default 1)
  --timeout-ms N             per-call timeout (default 30000)
  --out DIR                  results directory (default .bench/results/<run id>)
  --pg-name NAME             PostgreSQL container (default pn-bench-pg-<pid>; an existing one is reused)
  --pg-image IMAGE           default postgres:18-alpine
  --pg-cpus N --pg-memory M  container limits (default 2 and 1g)
  --no-artifacts             skip EXPLAIN plans and statement profiles

Timing on a shared machine is noise: run ab HEAD HEAD first to measure it.`

const { values, positionals } = parseArgs({
  args: Bun.argv.slice(2),
  allowPositionals: true,
  options: {
    scenario: { type: "string", default: "all" },
    size: { type: "string", default: "smoke" },
    scale: { type: "string", default: "1" },
    calls: { type: "string" },
    rounds: { type: "string" },
    concurrency: { type: "string" },
    arrival: { type: "string", default: "burst" },
    churn: { type: "string", default: "0" },
    skew: { type: "boolean", default: false },
    overview: { type: "string", default: "auto" },
    warmup: { type: "string" },
    seed: { type: "string", default: "1" },
    "timeout-ms": { type: "string", default: "30000" },
    variant: { type: "string", default: "current" },
    out: { type: "string" },
    "pg-name": { type: "string", default: `pn-bench-pg-${process.pid}` },
    "pg-image": { type: "string", default: "postgres:18-alpine" },
    "pg-cpus": { type: "string", default: "2" },
    "pg-memory": { type: "string", default: "1g" },
    "no-artifacts": { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
})

const [command, ...rest] = positionals

function parseArrival(value: string): Arrival {
  if (value === "burst" || value === "closed") return { kind: value }
  const rate = /^rate:(\d+(?:\.\d+)?)$/.exec(value)
  if (rate) return { kind: "rate", perSecond: Number(rate[1]) }
  throw new Error(`Unknown --arrival ${value}`)
}

const int = (value: string | undefined, name: string) => {
  const n = Number(value)
  if (!Number.isInteger(n) || n < 0) throw new Error(`--${name} must be a nonnegative integer`)
  return n
}

async function measureRevisions(mode: "run" | "ab") {
  const size = values.size as Size
  if (size !== "smoke" && size !== "full") throw new Error("--size must be smoke or full")
  const scale = Number(values.scale)
  const names = values.scenario === "all" ? SCENARIO_NAMES : (values.scenario as string).split(",")
  const scenarios = names.map(scenario)
  const runId = new Date().toISOString().replace(/\D/g, "").slice(0, 14) + process.pid.toString(36)
  const out = resolve(values.out ?? join(".bench/results", runId))
  const artifacts = values["no-artifacts"] ? null : join(out, "artifacts")
  await mkdir(artifacts ?? out, { recursive: true })
  const recordsFile = join(out, "records.jsonl")
  const rounds = values.rounds ? int(values.rounds, "rounds") : size === "full" ? 6 : mode === "ab" ? 2 : 1
  const options: ScenarioOptions = { skew: values.skew, overview: values.overview as ScenarioOptions["overview"] }
  const arrival = parseArrival(values.arrival as string)
  const encryptionKey = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex")

  const checkouts: Checkout[] = []
  const pg = await startPg({
    name: values["pg-name"] as string,
    image: values["pg-image"] as string,
    cpus: values["pg-cpus"] as string,
    memory: values["pg-memory"] as string,
  })
  const templates: string[] = []
  const cleanup = async () => {
    for (const t of templates) await pg.admin.unsafe(`DROP DATABASE IF EXISTS "${t}" WITH (FORCE)`).catch(() => {})
    await pg.close().catch(() => {})
    for (const c of checkouts) await c.cleanup().catch(() => {})
  }
  const onSignal = () => {
    console.error("\nInterrupted: removing the worktrees, databases and container this run created")
    void cleanup().finally(() => process.exit(130))
  }
  process.once("SIGINT", onSignal)
  process.once("SIGTERM", onSignal)

  try {
    if (mode === "ab") {
      const [revA, revB] = rest
      if (!revA || !revB) throw new Error("ab needs two revisions")
      checkouts.push(await worktreeCheckout(revA, "a", runId))
      checkouts.push(await worktreeCheckout(revB, "b", runId))
    } else checkouts.push(await currentCheckout())
    const variants = mode === "ab" ? ["A", "B"] : [values.variant as string]
    const env = {
      bun: Bun.version,
      platform: `${process.platform}-${process.arch}`,
      cpuModel: cpus()[0]?.model ?? null,
      hostCpus: cpus().length,
      hostMemoryBytes: totalmem(),
      postgres: pg.info,
      checkouts: checkouts.map((c) => ({ label: c.label, revision: c.revision })),
      harness: (await currentCheckout().catch(() => null))?.revision ?? null,
    }
    console.error(`Run ${runId}: ${checkouts.map((c) => c.revision.slice(0, 12)).join(" vs ")} → ${out}`)
    const records: TrialRecord[] = []
    for (const s of scenarios) {
      const shape = datasetShape(size, scale)
      const rows: Record<string, number>[] = []
      const names: string[] = []
      for (const [i, checkout] of checkouts.entries()) {
        const name = `bench_${runId}_${i}_${s.dataset}`
        templates.push(name)
        names.push(name)
        rows.push(await prepareTemplate(pg, checkout, name, s, shape, encryptionKey))
      }
      if (rows.length === 2 && JSON.stringify(rows[0]) !== JSON.stringify(rows[1]))
        throw new Error(`${s.name}: the seeded rows differ between revisions: ${JSON.stringify(rows)}`)
      const concurrencies = values.concurrency
        ? (values.concurrency as string).split(",").map((c) => int(c, "concurrency"))
        : [s.defaults.concurrency]
      for (const concurrency of concurrencies)
        for (let round = 0; round < rounds; round++) {
          const order = round % 2 === 0 ? [0, 1] : [1, 0]
          for (const [position, index] of order.filter((i) => i < checkouts.length).entries()) {
            const t: TrialOptions = {
              runId,
              scenario: s,
              variant: variants[index] as string,
              round,
              order: position,
              concurrency,
              calls: values.calls
                ? int(values.calls, "calls")
                : size === "full"
                  ? 200
                  : mode === "ab"
                    ? s.defaults.calls / 2
                    : s.defaults.calls,
              warmup: values.warmup ? int(values.warmup, "warmup") : s.defaults.warmup,
              arrival,
              churn: Number(values.churn),
              timeoutMs: int(values["timeout-ms"], "timeout-ms"),
              seed: int(values.seed, "seed"),
              shape,
              size,
              scale,
              options,
              artifacts: round === 0 ? artifacts : null,
              env: { ...env, rows: rows[index] },
            }
            const record = await runTrial(pg, checkouts[index] as Checkout, names[index] as string, encryptionKey, t)
            records.push(record)
            await appendFile(recordsFile, `${JSON.stringify(record)}\n`)
            const sorted = record.durationsMs.toSorted((a, b) => a - b)
            console.error(
              `${s.name} c${concurrency} round ${round} ${t.variant}: p95 ${sorted[Math.ceil(0.95 * sorted.length) - 1]?.toFixed(2)} ms, ${record.errors} errors, ${record.queryCount} queries`
            )
          }
        }
    }
    const report = formatReport(compareRecords(records))
    await Bun.write(join(out, "report.md"), `${report}\n`)
    console.log(report)
    console.error(`\nRecords: ${recordsFile}`)
  } finally {
    process.off("SIGINT", onSignal)
    process.off("SIGTERM", onSignal)
    await cleanup()
  }
}

async function compareFiles(files: string[]) {
  if (files.length === 0) throw new Error("compare needs at least one records file")
  const sets = await Promise.all(files.map(async (f) => parseTrialRecords(await readFile(f, "utf8"))))
  // Two files are two arms: relabel them A and B, keeping each record's round for pairing.
  const records =
    sets.length === 2 ? sets.flatMap((set, i) => set.map((r) => ({ ...r, variant: i === 0 ? "A" : "B" }))) : sets.flat()
  console.log(formatReport(compareRecords(records)))
}

if (import.meta.main) {
  try {
    if (values.help || !command) console.log(USAGE)
    else if (command === "run") await measureRevisions("run")
    else if (command === "ab") await measureRevisions("ab")
    else if (command === "compare") await compareFiles(rest)
    else {
      console.error(USAGE)
      process.exitCode = 2
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}
