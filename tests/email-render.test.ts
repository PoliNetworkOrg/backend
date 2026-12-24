import { parse } from "node-html-parser"
import { createElement } from "react"
import { describe, expect, it } from "vitest"
import { FEE_PREVIEW } from "@/emails/components/fee-payment"
import { renderEmail } from "@/emails/render"
import AssociationCreditSanction, {
  associationCreditSanctionSubject,
} from "@/emails/templates/association-credit-sanction"
import AssociationEvent, { associationEventSubject } from "@/emails/templates/association-event"
import AssociationPromotion, { associationPromotionSubject } from "@/emails/templates/association-promotion"
import AssociationUpdate from "@/emails/templates/association-update"
import FeeOpening from "@/emails/templates/fee-opening"
import PeopleInvite from "@/emails/templates/people-invite"
import SignedDocument from "@/emails/templates/signed-document"

describe("production email rendering", () => {
  it("renders a queued People invite with the matching branded header and a working link in both formats", async () => {
    const link = "https://example.org/people/invite?token=sample123"
    const text = [
      "Ciao Ada <Rossi>,",
      "Per collegare il tuo account, apri questo link e accedi:",
      link,
      "Puoi usare un account Google.",
      "Il link funziona una sola volta.",
    ].join("\n\n")
    const rendered = await renderEmail(createElement(PeopleInvite, { text }))
    const action = parse(rendered.html)
      .querySelectorAll("a")
      .find((a) => a.text === "Collega il tuo account")
    expect(action?.getAttribute("href")).toBe(link)
    expect(rendered.html).toContain("Ada &lt;Rossi&gt;")
    expect(rendered.text).toContain(link)
    expect(rendered.inlineImages.map((image) => image.cid)).toEqual([
      "polinetwork-header-people-invite@polinetwork.org",
    ])
  })

  it("renders a queued association invite with an inline header and the single-use link", async () => {
    const link = "https://example.org/associations/invite?token=sample123"
    const rendered = await renderEmail(
      createElement(AssociationUpdate, {
        invitation: true,
        subject: "Invito a rappresentare Associazione Alfa",
        text: "Ada <Rossi> ti invita come collaboratore.\nIl Direttivo verificherà il collegamento.",
        action: { label: "Accetta l’invito", url: link },
      })
    )
    const action = parse(rendered.html)
      .querySelectorAll("a")
      .find((a) => a.text === "Accetta l’invito")
    expect(action?.getAttribute("href")).toBe(link)
    expect(rendered.html).toContain("Ada &lt;Rossi&gt;")
    expect(rendered.text).toContain(link)
    expect(rendered.inlineImages.map((image) => image.cid)).toEqual([
      "polinetwork-header-association-invite@polinetwork.org",
    ])
  })

  it.each([
    { reviewDecision: "approve", kind: "approved" },
    { reviewDecision: "changes", kind: "changes" },
    { reviewDecision: "reject", kind: "rejected" },
    { reviewDecision: undefined, kind: "update" },
  ] as const)("uses the correct association review header for $kind, including queued legacy mail", async ({
    reviewDecision,
    kind,
  }) => {
    const url = "https://example.org/dashboard/associations/alfa?tab=requests&request=registrazione"
    const rendered = await renderEmail(
      createElement(AssociationUpdate, {
        reviewDecision,
        subject: "Aggiornamento richiesta — Associazione Alfa",
        text: "Il Direttivo ha esaminato la richiesta.",
        action: { label: "Apri la richiesta", url },
      })
    )
    const action = parse(rendered.html)
      .querySelectorAll("a")
      .find((a) => a.text === "Apri la richiesta")
    expect(action?.getAttribute("href")).toBe(url)
    expect(rendered.text).toContain(url)
    expect(rendered.inlineImages.map((image) => image.cid)).toEqual([
      `polinetwork-header-association-request-${kind}@polinetwork.org`,
    ])
  })

  it("explains that an active registered organizer can appear on the calendar without a published profile", async () => {
    const { text } = await renderEmail(
      createElement(AssociationEvent, {
        outcome: "approved",
        recipientName: "Ada",
        associationName: "Alfa",
        title: "Serata insieme",
        note: "",
        url: "https://admin.example.org/dashboard/associations/events/123",
      })
    )
    expect(text.replace(/\s+/g, " ")).toContain(
      "Gli eventi approvati compaiono nel calendario del sito fino alla loro conclusione, anche se l’associazione non ha una scheda pubblica, a meno che non venga archiviata o eliminata."
    )
  })

  it("renders a co-organizer’s invitation with the PoliNetwork header and the response link", async () => {
    const url = "https://admin.example.org/dashboard/associations/events/123"
    const props = {
      outcome: "collaboration-invite",
      recipientName: "Ada",
      associationName: "Alfa",
      coOrganizerName: "Beta",
      title: "Serata <insieme>",
      note: "",
      url,
    } as const
    const { html, text, inlineImages } = await renderEmail(createElement(AssociationEvent, props))
    expect(associationEventSubject(props)).toBe("Invito a co-organizzare: Serata <insieme>")
    const link = parse(html)
      .querySelectorAll("a")
      .find((a) => a.text === "Rispondi all’invito")
    expect(link?.getAttribute("href")).toBe(url)
    expect(html).toContain("Serata &lt;insieme&gt;")
    expect(text).toContain("Beta")
    expect(text).toContain(url)
    expect(inlineImages.map(({ cid }) => cid)).toEqual([
      "polinetwork-header-association-request-update@polinetwork.org",
    ])
  })

  it("tells a representative what PoliNetwork decided on a promotion, with its reason and a link", async () => {
    const url = "https://admin.example.org/dashboard/associations/promotions/456"
    const notice = {
      status: "changes_requested",
      recipientName: "Ada",
      associationName: "Alfa",
      title: "Serata <giochi>",
      note: "Aggiungi il link\nper iscriversi",
      url,
    } as const
    expect(associationPromotionSubject(notice)).toBe("Integrazioni richieste sulla promozione: Serata <giochi>")
    expect(associationPromotionSubject({ ...notice, status: null })).toBe(
      "Nuovo commento sulla promozione: Serata <giochi>"
    )
    const { html, text } = await renderEmail(createElement(AssociationPromotion, notice))
    const link = parse(html)
      .querySelectorAll("a")
      .find((a) => a.text === "Apri la promozione")
    expect(link?.getAttribute("href")).toBe(url)
    expect(html).toContain("Serata &lt;giochi&gt;")
    expect(text).toContain("per iscriversi")
  })

  it("tells the responsibles their association lost its credits, why and for how long", async () => {
    const url = "https://admin.example.org/dashboard/associations/123?tab=crediti"
    const notice = {
      recipientName: "Ada",
      associationName: "Alfa <3",
      reason: "Messaggi senza richiesta",
      semesters: 2,
      fromPeriod: "2027-02-01",
      url,
    }
    expect(associationCreditSanctionSubject(notice)).toBe("Crediti azzerati: Alfa <3")
    const { html, text, inlineImages } = await renderEmail(createElement(AssociationCreditSanction, notice))
    const link = parse(html)
      .querySelectorAll("a")
      .find((a) => a.text === "Apri i crediti")
    expect(link?.getAttribute("href")).toBe(url)
    expect(html).toContain("Alfa &lt;3")
    expect(text).toContain("Messaggi senza richiesta")
    expect(text.replace(/\s+/g, " ")).toContain(
      "i crediti di 2 semestri, a partire da quello che inizia il 1º febbraio 2027"
    )
    expect(inlineImages.map((image) => image.cid)).toEqual([
      "polinetwork-header-association-credit-sanction@polinetwork.org",
    ])
    // Rules without skipped semesters only take what the association had.
    const now = await renderEmail(createElement(AssociationCreditSanction, { ...notice, semesters: 0 }))
    expect(now.text).not.toContain("semestr")
  })

  it("asks the organizer of a Direttivo's event to confirm it, and names PoliNetwork as the inviter", async () => {
    const url = "https://admin.example.org/dashboard/associations/events/456"
    const organizer = {
      outcome: "organizer-invite",
      recipientName: "Ada",
      associationName: "Alfa",
      coOrganizerName: "Alfa",
      inviterName: "PoliNetwork",
      title: "Festa di benvenuto",
      note: "",
      url,
    } as const
    const rendered = await renderEmail(createElement(AssociationEvent, organizer))
    expect(associationEventSubject(organizer)).toBe("Conferma un evento della tua associazione: Festa di benvenuto")
    expect(rendered.text).toContain("PoliNetwork ha preparato l’evento")
    expect(
      parse(rendered.html)
        .querySelectorAll("a")
        .find((a) => a.text === "Rispondi all’invito")
        ?.getAttribute("href")
    ).toBe(url)
    const coOrganizer = { ...organizer, outcome: "collaboration-invite", coOrganizerName: "Beta" } as const
    const { text } = await renderEmail(createElement(AssociationEvent, coOrganizer))
    expect(text).toContain("PoliNetwork ha invitato")
    expect(text).toContain("di Alfa")
  })

  it("tells representatives that a refused change leaves the approved version in place", async () => {
    const props = {
      outcome: "update-rejected",
      recipientName: "Ada",
      associationName: "Alfa",
      title: "Serata",
      note: "Il titolo non cambia",
      url: "https://admin.example.org/dashboard/associations/events/123",
    } as const
    const { text, inlineImages } = await renderEmail(createElement(AssociationEvent, props))
    expect(associationEventSubject(props)).toBe("Modifiche respinte: Serata")
    expect(text).toContain("resta valida la versione approvata")
    expect(text).toContain("Il titolo non cambia")
    expect(inlineImages.map(({ cid }) => cid)).toEqual([
      "polinetwork-header-association-event-update-rejected@polinetwork.org",
    ])
    expect(text.startsWith("Modifiche respinte")).toBe(true)
  })

  it("uses recipient data and the current fee year with one matching inline PNG", async () => {
    const rendered = await renderEmail(
      createElement(FeeOpening, {
        ...FEE_PREVIEW,
        name: "Ada <Lovelace>",
        yearLabel: "2099/2100",
        amount: "12,00 €",
        reference: "Quota Ada 987",
      })
    )
    expect(rendered.text).toContain("Ada <Lovelace>")
    expect(rendered.text).toContain("2099/2100")
    expect(rendered.text).toContain("12,00 €")
    expect(rendered.text).not.toMatch(/Mario|2026\/27/)
    expect(rendered.html).toContain("Ada &lt;Lovelace&gt;")
    expect(rendered.inlineImages).toHaveLength(1)
    const image = rendered.inlineImages[0]
    expect(rendered.html).toContain(`src="cid:${image.cid}"`)
    expect(image.content.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a")
    expect(image.contentDisposition).toBe("inline")
  })

  it("keeps the actual document title escaped in HTML and readable in plain text", async () => {
    const rendered = await renderEmail(
      createElement(SignedDocument, {
        title: 'Bilancio <script>alert("x")</script>',
        signers: [{ name: "Ada", role: null }],
        message: "Prima riga\nSeconda riga",
        link: null,
        sentBy: null,
      })
    )
    expect(rendered.html).toContain("Bilancio &lt;script&gt;")
    expect(rendered.html).not.toContain("<script>")
    expect(rendered.text).toContain('Bilancio <script>alert("x")</script>')
    expect(rendered.text).toContain("Prima riga\nSeconda riga")
    expect(rendered.text).not.toContain("Verbale del Consiglio")
  })
})
