import type { EventNotice, EventOutcome } from "@/associations/events"
import { EmailLayout, MailAction, MailText } from "../components/email-layout"
import { Multiline } from "../components/multiline"
import { EMAIL_HEADERS, type EmailHeaderKind } from "../headers"
import type { EmailTemplate } from "../types"

const HEADER = {
  approved: "association-event-approved",
  changes: "association-event-changes",
  rejected: "association-event-rejected",
  comment: "association-event-comment",
  cancelled: "association-event-cancelled",
  deleted: "association-event-deleted",
} satisfies { [O in EventOutcome]: EmailHeaderKind }

export const associationEventSubject = (notice: EventNotice) =>
  `${EMAIL_HEADERS[HEADER[notice.outcome]]}: ${notice.title}`

function Summary({ outcome, title, associationName }: EventNotice) {
  const event = (
    <>
      l’evento <strong>{title}</strong> di {associationName}
    </>
  )
  switch (outcome) {
    case "approved":
      return (
        <>
          PoliNetwork ha approvato {event}: compare nel calendario del sito finché il profilo dell’associazione è
          pubblicato e l’evento non è concluso.
        </>
      )
    case "changes":
      return (
        <>
          PoliNetwork chiede alcune modifiche all’evento <strong>{title}</strong> di {associationName} prima di
          pubblicarlo.
        </>
      )
    case "rejected":
      return <>PoliNetwork ha respinto {event}.</>
    case "comment":
      return <>PoliNetwork ha commentato {event}.</>
    case "cancelled":
      return (
        <>
          PoliNetwork ha annullato {event}: se compariva nel calendario del sito, ora vi appare come annullato fino alla
          sua conclusione.
        </>
      )
    case "deleted":
      return <>PoliNetwork ha eliminato {event}: non è più nel portale né sul sito.</>
  }
}

const AssociationEventEmail: EmailTemplate<EventNotice> = (props) => (
  <EmailLayout kind={HEADER[props.outcome]} preview={`${props.title} — ${props.associationName}`}>
    <MailText>Ciao {props.recipientName},</MailText>
    <MailText>
      <Summary {...props} />
    </MailText>
    {props.note && (
      <MailText style={{ borderLeft: "4px solid #cbd5e1", paddingLeft: 12 }}>
        “<Multiline>{props.note}</Multiline>”
      </MailText>
    )}
    {props.url && <MailAction href={props.url}>Apri l’evento</MailAction>}
  </EmailLayout>
)
AssociationEventEmail.PreviewProps = {
  outcome: "changes",
  recipientName: "Luca",
  associationName: "Associazione Alfa",
  title: "Serata giochi da tavolo",
  note: "Manca l’orario di fine e la descrizione in inglese.",
  url: "https://admin.polinetwork.org/dashboard/associations/events/1",
}
export default AssociationEventEmail
