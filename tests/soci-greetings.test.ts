import { createElement } from "react"
import { describe, expect, it } from "vitest"
import { renderEmail } from "@/emails/render"
import SeasonGreetingsEmail from "@/emails/templates/season-greetings"
import { greetingsSeason } from "@/soci/greetings"
import { harness } from "./soci-fixtures"

describe("season's greetings", () => {
  it("belong to the December their season starts in", () => {
    expect(greetingsSeason("2026-12-23")).toBeNull()
    expect(greetingsSeason("2026-12-24")).toBe(2026)
    expect(greetingsSeason("2026-12-31")).toBe(2026)
    expect(greetingsSeason("2027-01-01")).toBe(2026)
    expect(greetingsSeason("2027-01-06")).toBe(2026)
    expect(greetingsSeason("2027-01-07")).toBeNull()
  })

  it("go once a season to the Soci group", async () => {
    const h = harness()
    h.setNow("2026-12-23")
    expect(await h.service.sendGreetings()).toBe(false)
    h.setNow("2026-12-27")
    expect(await h.service.sendGreetings()).toBe(true)
    expect(await h.service.sendGreetings()).toBe(false)
    await h.service.deliverPending()
    h.setNow("2027-01-02")
    expect(await h.service.sendGreetings()).toBe(false)
    await h.service.deliverPending()
    expect(h.send).toHaveBeenCalledTimes(1)
    expect(h.send).toHaveBeenCalledWith(
      expect.objectContaining({ id: "greetings:2026", kind: "greetings", to: "soci@polinetwork.org", memberId: null })
    )
    expect(h.outbox.get("greetings:2026")?.status).toBe("sent")

    h.setNow("2027-12-24")
    expect(await h.service.sendGreetings()).toBe(true)
  })

  it("don't go again by themselves when the delivery fails", async () => {
    const h = harness()
    h.setNow("2026-12-27")
    h.send.mockRejectedValueOnce(new Error("Graph is down"))
    await h.service.sendGreetings()
    await h.service.deliverPending()
    expect(h.outbox.get("greetings:2026")).toMatchObject({ status: "failed", error: "Graph is down" })
    expect(await h.service.sendGreetings()).toBe(false)
    await h.service.deliverPending()
    expect(h.send).toHaveBeenCalledTimes(1)
  })

  it("carry their header inline and the Direttivo's address", async () => {
    const { html, text, inlineImages } = await renderEmail(createElement(SeasonGreetingsEmail))
    expect(inlineImages.map((image) => image.filename)).toEqual(["season-greetings-testata.png"])
    expect(html).toContain("mailto:direttivo@polinetwork.org")
    expect(text).toContain("Care Socie e Cari Soci,")
    expect(text).toContain("auguri di Buone Feste e di un sereno anno nuovo.")
  })
})
