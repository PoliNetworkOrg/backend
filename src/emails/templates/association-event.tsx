import type { EventNotice, EventOutcome } from "@/associations/events"
import { EmailLayout, MailAction, MailText } from "../components/email-layout"
import { Multiline } from "../components/multiline"
import { EMAIL_HEADERS, type EmailHeaderKind } from "../headers"
import type { EmailTemplate } from "../types"

const HEADER = {
  approved: "association-event-approved",
  changes: "association-event-changes",
  rejected: "association-event-rejected",
  "update-rejected": "association-event-update-rejected",
  comment: "association-event-comment",
  cancelled: "association-event-cancelled",
  deleted: "association-event-deleted",
  "collaboration-invite": "association-request-update",
  "organizer-invite": "association-request-update",
  "collaboration-confirmed": "association-request-update",
  "collaboration-declined": "association-request-update",
  "change-proposal": "association-event-comment",
} satisfies { [O in EventOutcome]: EmailHeaderKind }

/** Subjects for outcomes that share another outcome's header. */
const subjects: Partial<Record<EventOutcome, string>> = {
  "update-rejected": "Modifiche respinte",
  "collaboration-invite": "Invito a co-organizzare",
  "organizer-invite": "Conferma un evento della tua associazione",
  "collaboration-confirmed": "Collaborazione confermata",
  "collaboration-declined": "Collaborazione rifiutata",
  "change-proposal": "Modifica proposta",
}

export const associationEventSubject = (notice: EventNotice) =>
  `${subjects[notice.outcome] ?? EMAIL_HEADERS[HEADER[notice.outcome]]}: ${notice.title}`

function Summary({ outcome, title, associationName, coOrganizerName, inviterName }: EventNotice) {
  const event = (
    <>
      l’evento <strong>{title}</strong> di {associationName}
    </>
  )
  switch (outcome) {
    case "approved":
      return (
        <>
          PoliNetwork ha approvato {event}. Gli eventi approvati compaiono nel calendario del sito fino alla loro
          conclusione, anche se l’associazione non ha una scheda pubblica, a meno che non venga archiviata o eliminata.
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
    case "update-rejected":
      return (
        <>
          PoliNetwork ha respinto le modifiche all’evento <strong>{title}</strong> di {associationName}: resta valida la
          versione approvata in precedenza.
        </>
      )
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
    case "collaboration-invite":
      return (
        <>
          <strong>{inviterName ?? associationName}</strong> ha invitato <strong>{coOrganizerName}</strong> a
          co-organizzare l’evento <strong>{title}</strong>
          {inviterName && inviterName !== associationName ? <> di {associationName}</> : null}. Apri l’evento per
          confermare o rifiutare la collaborazione. La tua associazione deve confermare prima che l’evento sia
          pubblicato.
        </>
      )
    case "organizer-invite":
      return (
        <>
          PoliNetwork ha preparato l’evento <strong>{title}</strong> indicando <strong>{coOrganizerName}</strong> come
          associazione organizzatrice. Apri l’evento per confermarlo o rifiutarlo: sarà pubblicato nel calendario del
          sito solo dopo la vostra conferma.
        </>
      )
    case "collaboration-confirmed":
      return (
        <>
          <strong>{coOrganizerName}</strong> ha confermato la collaborazione per {event}.
        </>
      )
    case "collaboration-declined":
      return (
        <>
          <strong>{coOrganizerName}</strong> ha rifiutato la collaborazione per {event}. Puoi ritirare la proposta,
          aggiornare i co-organizzatori e inviarla di nuovo.
        </>
      )
    case "change-proposal":
      return (
        <>
          <strong>{coOrganizerName}</strong> propone una modifica a {event}.
        </>
      )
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
    {props.url && (
      <MailAction href={props.url}>
        {props.outcome === "collaboration-invite" || props.outcome === "organizer-invite"
          ? "Rispondi all’invito"
          : "Apri l’evento"}
      </MailAction>
    )}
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
