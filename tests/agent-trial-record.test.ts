import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { checkTrialRecord, TRIAL_RECORD_FIXTURE } from "../scripts/bench/record"

// The record `bun run bench` writes (scripts/bench/record.ts), checked as the agent kit uses it.
const fixture = JSON.parse(readFileSync(TRIAL_RECORD_FIXTURE, "utf8"))

describe("benchmark trial record", () => {
  it("accepts the reference record", () => {
    expect(checkTrialRecord(fixture)).toEqual([])
  })

  it("rejects missing fields, unknown fields and samples that do not match the calls", () => {
    const { peakRssBytes: _, ...missing } = fixture
    expect(checkTrialRecord(missing)).toEqual([expect.stringMatching(/^peakRssBytes:/)])
    expect(checkTrialRecord({ ...fixture, payload: "x" })).toEqual(["payload: unknown field, put it under meta"])
    expect(checkTrialRecord({ ...fixture, callCount: 9 })).toEqual([
      "bytes has 4 entries for 9 calls",
      "durationsMs has 4 samples for 9 calls with 0 errors",
    ])
    // A timed-out call is an error without a duration.
    expect(checkTrialRecord({ ...fixture, errors: 1, durationsMs: fixture.durationsMs.slice(1) })).toEqual([])
  })
})
