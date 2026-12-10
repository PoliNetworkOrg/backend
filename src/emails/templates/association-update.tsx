import { Fragment } from "react"
import type { Mail } from "@/associations/service"
import { EmailLayout, MailAction, MailText } from "../components/email-layout"
import type { EmailHeaderKind } from "../headers"
import type { EmailTemplate } from "../types"

type Props = Pick<Mail, "subject" | "text" | "action" | "reviewDecision"> & { invitation?: boolean }

const REVIEW_HEADER = {
  approve: "association-request-approved",
  changes: "association-request-changes",
  reject: "association-request-rejected",
} satisfies Record<NonNullable<Props["reviewDecision"]>, EmailHeaderKind>

const AssociationUpdateEmail: EmailTemplate<Props> = ({ subject, text, action, reviewDecision, invitation }) => {
  const kind = invitation
    ? "association-invite"
    : reviewDecision
      ? REVIEW_HEADER[reviewDecision]
      : "association-request-update"
  const paragraphs = text.split("\n").filter((line) => line.trim())
  return (
    <EmailLayout kind={kind} preview={subject}>
      {paragraphs.map((paragraph, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: The email is rendered once without state or reordering.
        <Fragment key={index}>
          <MailText>{paragraph}</MailText>
        </Fragment>
      ))}
      {action && <MailAction href={action.url}>{action.label}</MailAction>}
    </EmailLayout>
  )
}

AssociationUpdateEmail.PreviewProps = {
  invitation: true,
  subject: "Invito a rappresentare Associazione Alfa",
  text: [
    "Giulia Bianchi ti invita a entrare nel portale come collaboratore di Associazione Alfa.",
    "Se sei socio, accedi con il tuo account PoliNetwork. Puoi usare anche un account Google.",
    "Dopo l’accettazione, il Direttivo verificherà il collegamento. Potrai gestire l’associazione una volta ricevuta l’approvazione.",
    "L’invito si può usare una sola volta e scade il 23 dicembre 2026 alle 18:00 (ora italiana).",
  ].join("\n"),
  action: { label: "Accetta l’invito", url: "https://example.org/associations/invite?token=preview-only" },
}

export default AssociationUpdateEmail
