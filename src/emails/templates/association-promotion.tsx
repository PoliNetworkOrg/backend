import type { PromotionStatus } from "@/associations/contract"
import type { PromotionNotice } from "@/associations/promotions"
import { EmailLayout, MailAction, MailText } from "../components/email-layout"
import { Multiline } from "../components/multiline"
import type { EmailHeaderKind } from "../headers"
import type { EmailTemplate } from "../types"

const HEADER: Partial<Record<PromotionStatus, EmailHeaderKind>> = {
  approved: "association-request-approved",
  changes_requested: "association-request-changes",
  rejected: "association-request-rejected",
}
const headerOf = (status: PromotionStatus | null) =>
  status ? (HEADER[status] ?? "association-request-update") : "association-event-comment"

/** What happened, as the subject says it. */
const LABEL: Record<PromotionStatus, string> = {
  draft: "Promozione in bozza",
  submitted: "Promozione inviata a PoliNetwork",
  changes_requested: "Integrazioni richieste sulla promozione",
  approved: "Promozione approvata",
  scheduled: "Promozione programmata",
  published: "Promozione pubblicata",
  rejected: "Promozione respinta",
  withdrawn: "Promozione ritirata",
}
export const associationPromotionSubject = ({ status, title }: Pick<PromotionNotice, "status" | "title">) =>
  `${status ? LABEL[status] : "Nuovo commento sulla promozione"}: ${title}`

function Summary({ status, title, associationName }: PromotionNotice) {
  const promotion = (
    <>
      la promozione <strong>{title}</strong> di {associationName}
    </>
  )
  switch (status) {
    case null:
      return (
        <>
          C’è un nuovo commento sulla promozione <strong>{title}</strong> di {associationName}.
        </>
      )
    case "changes_requested":
      return <>PoliNetwork chiede alcune modifiche prima di approvare {promotion}.</>
    case "approved":
      return <>PoliNetwork ha approvato {promotion}. Ti scriviamo di nuovo quando la programmiamo.</>
    case "scheduled":
      return <>PoliNetwork ha programmato {promotion}. Trovi data e gruppi nel portale.</>
    case "published":
      return <>PoliNetwork ha pubblicato {promotion}. Trovi i link ai messaggi nel portale.</>
    case "rejected":
      return <>PoliNetwork ha respinto {promotion}.</>
    case "submitted":
      return <>Un referente ha inviato a PoliNetwork {promotion}.</>
    case "withdrawn":
      return <>Un referente ha ritirato {promotion}.</>
    case "draft":
      return <>Un referente ha preparato {promotion}.</>
  }
}

const AssociationPromotionEmail: EmailTemplate<PromotionNotice> = (props) => (
  <EmailLayout kind={headerOf(props.status)} preview={`${props.title} — ${props.associationName}`}>
    <MailText>Ciao {props.recipientName},</MailText>
    <MailText>
      <Summary {...props} />
    </MailText>
    {props.note && (
      <MailText style={{ borderLeft: "4px solid #cbd5e1", paddingLeft: 12 }}>
        “<Multiline>{props.note}</Multiline>”
      </MailText>
    )}
    <MailAction href={props.url}>Apri la promozione</MailAction>
  </EmailLayout>
)
AssociationPromotionEmail.PreviewProps = {
  status: "changes_requested",
  recipientName: "Luca",
  associationName: "Associazione Alfa",
  title: "Serata giochi da tavolo",
  note: "Aggiungi il link per iscriversi.",
  url: "https://admin.polinetwork.org/dashboard/associations/promotions/1",
}
export default AssociationPromotionEmail
