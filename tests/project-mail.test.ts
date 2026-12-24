import { randomUUID } from "node:crypto"
import { parse } from "node-html-parser"
import { createElement } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { renderEmail } from "@/emails/render"
import ProjectUpdate from "@/emails/templates/project-update"
import { closedMail, decisionMail, inviteMail } from "@/projects/mail"
import { openInviteMail, sealInviteMail } from "@/projects/mail-secret"

const { request, logged } = vi.hoisted(() => ({
  request: { post: vi.fn(), middlewareOptions: vi.fn(), option: vi.fn() },
  logged: vi.fn(),
}))
const post = request.post
vi.mock("@/env", () => ({
  env: {
    NODE_ENV: "test",
    USE_DEV_MAILER: false,
    AZURE_EMAIL_SENDER: "noreply@polinetwork.org",
    ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  },
}))
vi.mock("@/logger", () => ({ logger: { info: logged, warn: logged, error: logged, debug: logged } }))
vi.mock("@/azure/client", () => ({ getAzureClient: () => ({ api: () => ({ header: () => request }) }) }))
beforeEach(() => {
  post.mockReset().mockResolvedValue({})
  request.middlewareOptions.mockReset()
  logged.mockReset()
})

const base = {
  dashboardUrl: "https://admin.example.org/",
  requestId: "11111111-1111-4111-8111-111111111111",
  requesterSub: "usr_alice",
  deciderSub: "usr_lead",
  projectId: 7,
  title: "Bot",
}

describe("Progetti portal emails", () => {
  it("emails a change's sender and its other owners once each, never the account that decided", () => {
    const mails = decisionMail({
      ...base,
      decision: { kind: "change", outcome: "approved" },
      owners: ["usr_alice", "usr_carol", "usr_lead", "usr_carol"],
    })
    expect(mails.map((m) => m.to)).toEqual([{ sub: "usr_alice" }, { sub: "usr_carol", ownerOf: 7 }])
    expect(new Set(mails.map((m) => m.id)).size).toBe(2)
    expect(mails.every((m) => m.action.url === "https://admin.example.org/dashboard/projects/7")).toBe(true)
  })

  it("tells whoever sent a change of its rejection only while they own the project, whose draft it is again", () => {
    const [rejected] = decisionMail({ ...base, decision: { kind: "change", outcome: "rejected" } })
    expect(rejected.to).toEqual({ sub: "usr_alice", ownerOf: 7 })
    expect(rejected.text).toContain("tornata una bozza")
  })

  it("points everyone who hears of a rejected change to the project's requests, and of an approved one to the project", () => {
    const urls = (outcome: "approved" | "rejected") =>
      decisionMail({ ...base, decision: { kind: "change", outcome }, owners: ["usr_carol"] }).map((m) => m.action.url)
    expect(new Set(urls("rejected"))).toEqual(new Set(["https://admin.example.org/dashboard/projects/7?tab=requests"]))
    expect(new Set(urls("approved"))).toEqual(new Set(["https://admin.example.org/dashboard/projects/7"]))
  })

  it("sends a requester nothing about a decision they took themselves", () => {
    const mails = decisionMail({ ...base, deciderSub: "usr_alice", decision: { kind: "claim", outcome: "approved" } })
    expect(mails).toEqual([])
  })

  it("points a rejection to the portal, where the reason is, and never carries the reason", () => {
    const [mail] = decisionMail({ ...base, projectId: null, decision: { kind: "creation", outcome: "rejected" } })
    expect(mail).toMatchObject({
      outcome: "rejected",
      subject: "Richiesta respinta — Bot",
      action: { label: "Apri le tue richieste", url: "https://admin.example.org/dashboard/projects?view=requests" },
    })
  })

  it("keeps ids only once an email closes", () => {
    const [mail] = decisionMail({ ...base, decision: { kind: "claim", outcome: "approved" } })
    expect(closedMail(mail, "Delivered")).toEqual({
      id: mail.id,
      kind: "decision",
      requestId: base.requestId,
      to: { sub: "usr_alice" },
      result: "Delivered",
    })
    expect(closedMail({ ...mail, to: { email: "x@example.org" } }, "Canceled").to).toBeNull()
  })

  it("invites an address with a single-use link, sealed while it waits in the outbox", () => {
    const token = "A".repeat(43)
    const mail = inviteMail({
      dashboardUrl: "https://admin.example.org/",
      inviteId: "22222222-2222-4222-8222-222222222222",
      email: "nuovo@example.org",
      token,
      title: "Bot",
      inviterName: "Alice Rossi",
      expiresAt: new Date("2026-12-30T09:00:00Z"),
    })
    expect(mail).toMatchObject({
      kind: "invite",
      to: { email: "nuovo@example.org" },
      outcome: "invite",
      subject: "Invito a gestire Bot",
      action: { label: "Accetta l’invito", url: `https://admin.example.org/projects/invite?token=${token}` },
    })
    expect(mail.text).toContain("Alice Rossi ti invita a gestire «Bot»")
    expect(mail.text).toContain("scade il 30 dicembre 2026 alle ore 10:00 (ora italiana)")
    const queued = sealInviteMail(mail)
    expect(JSON.stringify(queued)).not.toContain(token)
    expect(queued).not.toHaveProperty("action")
    expect(openInviteMail(queued)).toEqual(mail)
    // Bound to its email: moved to another, it no longer opens.
    expect(() => openInviteMail({ ...queued, id: randomUUID() })).toThrow()
    expect(closedMail(queued, "Delivered")).toEqual({
      id: mail.id,
      kind: "invite",
      inviteId: "22222222-2222-4222-8222-222222222222",
      to: null,
      result: "Delivered",
    })
  })

  it.each(["approved", "rejected", "update"] as const)("renders the Progetti header for %s", async (outcome) => {
    const url = "https://admin.example.org/dashboard/projects/7"
    const rendered = await renderEmail(
      createElement(ProjectUpdate, {
        outcome,
        subject: "Richiesta approvata — Bot",
        text: "Prima riga.\nSeconda <riga>.",
        action: { label: "Apri il progetto", url },
      })
    )
    const action = parse(rendered.html)
      .querySelectorAll("a")
      .find((a) => a.text === "Apri il progetto")
    expect(action?.getAttribute("href")).toBe(url)
    expect(rendered.html).toContain("Seconda &lt;riga&gt;.")
    expect(rendered.inlineImages.map((image) => image.cid)).toEqual([
      `polinetwork-header-project-request-${outcome}@polinetwork.org`,
    ])
  })

  it("renders the invitation's header", async () => {
    const rendered = await renderEmail(
      createElement(ProjectUpdate, {
        outcome: "invite",
        subject: "Invito a gestire Bot",
        text: "Riga.",
        action: { label: "Accetta l’invito", url: "https://admin.example.org/projects/invite?token=x" },
      })
    )
    expect(rendered.inlineImages.map((image) => image.cid)).toEqual([
      "polinetwork-header-project-invite@polinetwork.org",
    ])
    expect(rendered.text).toContain("Invito come owner")
  })

  it("sends through Graph without retrying or logging the recipient, with a stable Message-ID", async () => {
    const { sendProjectEmail } = await import("@/emails/mailer")
    const [mail] = decisionMail({ ...base, decision: { kind: "claim", outcome: "approved" } })
    const { to: _, ...message } = mail
    await sendProjectEmail({ ...message, to: "alice@example.test" }, new AbortController().signal)
    const mime = Buffer.from(String(post.mock.calls[0]?.[0]), "base64").toString()
    expect(mime).toContain("To: alice@example.test")
    expect(mime).toContain(`Message-ID: <project-${mail.id}@polinetwork.org>`)
    expect(mime).toContain("Subject: =?UTF-8?Q?Richiesta_approvata")
    // No retry inside the call: the outbox retries.
    expect(request.middlewareOptions).toHaveBeenCalledTimes(1)
    expect(request.option).toHaveBeenCalledWith("signal", expect.any(AbortSignal))
    post.mockRejectedValueOnce(new Error("Graph refused alice@example.test"))
    await expect(
      sendProjectEmail({ ...message, to: "alice@example.test" }, new AbortController().signal)
    ).rejects.toThrow()
    expect(JSON.stringify(logged.mock.calls)).not.toContain("alice@example.test")
  })
})
