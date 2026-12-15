import { z } from "zod"

/**
 * One JSON record per trial: the interface frozen between A9 (benchmarks) and A10 (agent checks) in plan.md. A trial is
 * one variant of one scenario at one concurrency, run once against a fresh copy of the seeded database. Keep the
 * required fields stable; add new data under `meta`, which consumers must tolerate.
 */
export const TRIAL_RECORD_VERSION = 1

const count = z.number().int().nonnegative()

export const trialRecordSchema = z.object({
  schemaVersion: z.literal(TRIAL_RECORD_VERSION),
  /** A scenario name from `scripts/bench/scenarios.ts`, e.g. `search.web`. */
  scenario: z.string().min(1),
  /** The commit the variant was built from (full SHA), with `-dirty` when the tree had local changes. */
  revision: z.string().min(1),
  /** Seed of the synthetic data generator; the same seed and size give the same rows. */
  seed: z.number().int(),
  /** The arm: `A`/`B` in an A/B run, or a label given to `run`. */
  variant: z.string().min(1),
  /** Calls in flight at once (closed loop), or the cap on calls in flight (open loop). */
  concurrency: z.number().int().positive(),
  /** Measured calls, after warm-up. */
  callCount: count,
  /** Measured calls that failed: HTTP or tRPC error, a failed result value, a failed check or a timeout. */
  errors: count,
  /** Client-observed time of each measured call, from start through decode, in milliseconds, in completion order. */
  durationsMs: z.array(z.number().nonnegative().finite()),
  /** Response bytes of each measured call (body as received); `null` where the call never produced a response. */
  bytes: z.array(count.nullable()),
  /** SQL statements the server ran for the measured calls (pg_stat_statements, the app role, this database). */
  queryCount: count.nullable(),
  /** Peak resident set size of the server process over the whole trial, in bytes. */
  peakRssBytes: count.nullable(),
  /** Everything else: environment, row counts, arrival mode, throughput, writes, statement profile. */
  meta: z.record(z.string(), z.unknown()).default({}),
})

export type TrialRecord = z.infer<typeof trialRecordSchema>

/** Parses JSON Lines into records, naming the line of the first invalid one. */
export function parseTrialRecords(text: string): TrialRecord[] {
  const records: TrialRecord[] = []
  for (const [index, line] of text.split("\n").entries()) {
    if (!line.trim()) continue
    const parsed = trialRecordSchema.safeParse(JSON.parse(line))
    if (!parsed.success) throw new Error(`line ${index + 1}: ${z.prettifyError(parsed.error)}`)
    records.push(parsed.data)
  }
  return records
}

/**
 * Problems with one record, or none: the schema, no unknown top-level field (extra data goes under `meta`), and counts
 * that agree with the samples. Every measured call has a `bytes` entry; only a call that failed has no duration.
 */
export function checkTrialRecord(value: unknown): string[] {
  const parsed = trialRecordSchema.safeParse(value)
  if (!parsed.success)
    return parsed.error.issues.map((issue) => `${issue.path.join(".") || "(record)"}: ${issue.message}`)
  const unknown = Object.keys(value as object).filter((key) => !(key in trialRecordSchema.shape))
  if (unknown.length) return unknown.map((key) => `${key}: unknown field, put it under meta`)
  const { callCount, errors, durationsMs, bytes } = parsed.data
  const problems: string[] = []
  if (bytes.length !== callCount) problems.push(`bytes has ${bytes.length} entries for ${callCount} calls`)
  if (durationsMs.length > callCount || durationsMs.length < callCount - errors)
    problems.push(`durationsMs has ${durationsMs.length} samples for ${callCount} calls with ${errors} errors`)
  return problems
}

/** Path of the tiny checked-in example record, for schema checks (lane A10). */
export const TRIAL_RECORD_FIXTURE = new URL("./fixtures/trial-record.json", import.meta.url)
