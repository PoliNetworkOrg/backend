import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { checkTrialRecord } from "../scripts/agents/lib/trial-record"

const fixture = JSON.parse(readFileSync(new URL("./fixtures/agent-kit/trial-record.json", import.meta.url), "utf8"))

describe("benchmark trial record", () => {
  it("accepts the reference record", () => {
    expect(checkTrialRecord(fixture)).toEqual([])
  })

  it("rejects missing fields, unknown fields and samples that do not match the calls", () => {
    const { peakRssBytes: _, ...missing } = fixture
    expect(checkTrialRecord(missing)).toEqual([expect.stringMatching(/^peakRssBytes:/)])
    expect(checkTrialRecord({ ...fixture, payload: "x" })).toEqual([expect.stringMatching(/payload/)])
    expect(checkTrialRecord({ ...fixture, callCount: 9 })).toEqual(["durationsMs has 4 samples for 9 calls"])
  })
})
