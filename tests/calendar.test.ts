import { describe, expect, it } from "vitest"
import { addDays, addMonths, everyMonth, firstOfDays, monthEnds, romeDay, romeMonths } from "@/utils/calendar"

describe("calendar", () => {
  it("names the day in Rome, across midnight and the clock changes", () => {
    expect(romeDay(new Date("2026-12-31T22:59:59Z"))).toBe("2026-12-31")
    expect(romeDay(new Date("2026-12-31T23:00:00Z"))).toBe("2027-01-01")
    expect(romeDay(new Date("2026-06-30T22:00:00Z"))).toBe("2026-07-01")
    expect(addDays("2026-03-28", 2)).toBe("2026-03-30")
    expect(addDays("2024-03-01", -1)).toBe("2024-02-29")
    expect(firstOfDays(new Date("2026-10-26T12:00:00Z"), 1)).toBe("2026-10-26")
    expect(firstOfDays(new Date("2026-10-26T12:00:00Z"), 3)).toBe("2026-10-24")
  })

  it("lists months across years, the coming ones included", () => {
    const now = new Date("2026-12-31T23:30:00Z") // Already January in Rome.
    expect(romeMonths(now, 3)).toEqual(["2026-11", "2026-12", "2027-01"])
    expect(romeMonths(now, 3, 2)).toEqual(["2027-01", "2027-02", "2027-03"])
    expect(addMonths("2026-01", -1)).toBe("2025-12")
  })

  it("measures past months on their last day and the current one today", () => {
    const now = new Date("2024-03-10T12:00:00Z")
    expect(monthEnds(now, romeMonths(now, 3))).toEqual(["2024-01-31", "2024-02-29", "2024-03-10"])
  })

  it("fills the months without rows", () => {
    expect(everyMonth(["2026-01", "2026-02"], [{ month: "2026-02", count: 3 }])).toEqual([
      { month: "2026-01", count: 0 },
      { month: "2026-02", count: 3 },
    ])
  })
})
