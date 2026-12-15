import { describe, expect, it } from "vitest"
import { parseAssociationDeliveryMode } from "@/associations/delivery/mode"

describe("ASSOCIATION_DELIVERY_MODE", () => {
  it("defaults to the legacy outbox when unset or empty", () => {
    expect(parseAssociationDeliveryMode(undefined)).toEqual({ mode: "legacy", valid: true })
    expect(parseAssociationDeliveryMode("  ")).toEqual({ mode: "legacy", valid: true })
  })

  it("accepts the three modes, ignoring case and spaces", () => {
    expect(parseAssociationDeliveryMode("legacy").mode).toBe("legacy")
    expect(parseAssociationDeliveryMode(" Paused ").mode).toBe("paused")
    expect(parseAssociationDeliveryMode("EFFECT").mode).toBe("effect")
  })

  it("pauses on any other value, so that a typo never starts a second sender", () => {
    expect(parseAssociationDeliveryMode("efect")).toEqual({ mode: "paused", valid: false })
    expect(parseAssociationDeliveryMode("both")).toEqual({ mode: "paused", valid: false })
  })
})
