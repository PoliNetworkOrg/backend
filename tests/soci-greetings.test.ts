import { createElement } from "react"
import { describe, expect, it } from "vitest"
import { renderEmail } from "@/emails/render"
import SeasonGreetingsEmail from "@/emails/templates/season-greetings"
import { greetingsSeason } from "@/soci/greetings"
import { harness } from "./soci-fixtures"

const first = { retry: false }
const again = { retry: true }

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
    expect(await h.service.greetings()).toBeNull()
    await expect(h.service.sendGreetings(first)).rejects.toMatchObject({ code: "PRECONDITION_FAILED" })
    expect(h.outbox.size).toBe(0)

    h.setNow("2026-12-27")
    expect(await h.service.greetings()).toEqual({ season: 2026, status: "unsent", error: null })
    const clicks = await Promise.allSettled([h.service.sendGreetings(first), h.service.sendGreetings(first)])
    expect(clicks.map((click) => click.status).sort()).toEqual(["fulfilled", "rejected"])
    expect(await h.service.greetings()).toEqual({ season: 2026, status: "queued", error: null })
    await h.service.deliverPending()
    expect(h.send).toHaveBeenCalledWith(
      expect.objectContaining({ id: "greetings:2026", kind: "greetings", to: "soci@polinetwork.org", memberId: null })
    )

    h.setNow("2027-01-02")
    expect(await h.service.greetings()).toEqual({ season: 2026, status: "sent", error: null })
    await expect(h.service.sendGreetings(first)).rejects.toMatchObject({ code: "CONFLICT" })
    await expect(h.service.sendGreetings(again)).rejects.toMatchObject({ code: "CONFLICT" })
    await h.service.deliverPending()
    expect(h.send).toHaveBeenCalledTimes(1)

    h.setNow("2027-12-24")
    expect(await h.service.sendGreetings(first)).toEqual({ season: 2027, status: "queued", error: null })
  })

  it("go again after a failure only when asked to", async () => {
    const h = harness()
    h.setNow("2026-12-27")
    await expect(h.service.sendGreetings(again)).rejects.toMatchObject({ code: "CONFLICT" })
    h.send.mockRejectedValueOnce(new Error("Graph is down"))
    await h.service.sendGreetings(first)
    await h.service.deliverPending()
    expect(await h.service.greetings()).toEqual({ season: 2026, status: "failed", error: "Graph is down" })

    await expect(h.service.sendGreetings(first)).rejects.toMatchObject({ code: "CONFLICT" })
    await h.service.deliverPending()
    expect(h.send).toHaveBeenCalledTimes(1)

    expect(await h.service.sendGreetings(again)).toEqual({ season: 2026, status: "queued", error: null })
    await h.service.deliverPending()
    expect(h.send).toHaveBeenCalledTimes(2)
    expect((await h.service.greetings())?.status).toBe("sent")
  })

  it("carry their header inline and the Direttivo's address", async () => {
    const { html, text, inlineImages } = await renderEmail(createElement(SeasonGreetingsEmail))
    expect(inlineImages.map((image) => image.filename)).toEqual(["season-greetings-testata.png"])
    expect(html).toContain("mailto:direttivo@polinetwork.org")
    expect(text).toContain("Care Socie e Cari Soci,")
    expect(text).toContain("auguri di Buone Feste e di un sereno anno nuovo.")
  })
})
