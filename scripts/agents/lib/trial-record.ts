import { z } from "zod/v4"

/**
 * One benchmark trial, as plan lanes A9 (writer) and A10 (checker) agreed: enough to recompute every summary from raw
 * samples. Values are synthetic measurements, never request payloads.
 */
export const trialRecord = z.strictObject({
  scenario: z.string().min(1),
  /** The commit measured, and whether the tree had local changes. */
  revision: z.strictObject({ sha: z.string().regex(/^[0-9a-f]{7,40}$/), dirty: z.boolean() }),
  seed: z.number().int(),
  variant: z.string().min(1),
  concurrency: z.number().int().positive(),
  callCount: z.number().int().nonnegative(),
  errors: z.number().int().nonnegative(),
  /** Every call's duration, in milliseconds, in completion order. */
  durationsMs: z.array(z.number().nonnegative()),
  bytes: z.number().int().nonnegative(),
  queryCount: z.number().int().nonnegative(),
  peakRssBytes: z.number().int().positive(),
})

export type TrialRecord = z.infer<typeof trialRecord>

/** Problems with one record, or none. Counts must agree with the samples. */
export function checkTrialRecord(value: unknown): string[] {
  const parsed = trialRecord.safeParse(value)
  if (!parsed.success)
    return parsed.error.issues.map((issue) => `${issue.path.join(".") || "(record)"}: ${issue.message}`)
  const record = parsed.data
  return record.durationsMs.length + record.errors === record.callCount ||
    record.durationsMs.length === record.callCount
    ? []
    : [`durationsMs has ${record.durationsMs.length} samples for ${record.callCount} calls`]
}
