import type { CreditNotice } from "@/associations/credits"
import { EmailLayout, MailAction, MailText } from "../components/email-layout"
import { Multiline } from "../components/multiline"
import type { EmailTemplate } from "../types"

export const associationCreditSanctionSubject = ({ associationName }: Pick<CreditNotice, "associationName">) =>
  `Crediti azzerati: ${associationName}`

/** `2027-02-01` → "1 febbraio 2027". */
const longDate = (day: string) =>
  new Intl.DateTimeFormat("it-IT", { dateStyle: "long", timeZone: "UTC" })
    .format(new Date(`${day}T00:00:00Z`))
    .replace(/^1 /, "1º ")

const AssociationCreditSanctionEmail: EmailTemplate<CreditNotice> = (props) => (
  <EmailLayout kind="association-credit-sanction" preview={associationCreditSanctionSubject(props)}>
    <MailText>Ciao {props.recipientName},</MailText>
    <MailText>
      PoliNetwork ha azzerato i crediti per le promozioni di <strong>{props.associationName}</strong> per una violazione
      delle regole.
      {props.semesters === 1 &&
        ` L’associazione non riceverà nemmeno i crediti del semestre che inizia il ${longDate(props.fromPeriod)}.`}
      {props.semesters > 1 &&
        ` L’associazione non riceverà nemmeno i crediti di ${props.semesters} semestri, a partire da quello che inizia il ${longDate(props.fromPeriod)}.`}
    </MailText>
    <MailText style={{ borderLeft: "4px solid #cbd5e1", paddingLeft: 12 }}>
      “<Multiline>{props.reason}</Multiline>”
    </MailText>
    <MailAction href={props.url}>Apri i crediti</MailAction>
  </EmailLayout>
)
AssociationCreditSanctionEmail.PreviewProps = {
  recipientName: "Luca",
  associationName: "Associazione Alfa",
  reason: "Messaggi pubblicati nei gruppi senza richiesta.",
  semesters: 2,
  fromPeriod: "2027-02-01",
  url: "https://admin.polinetwork.org/dashboard/associations/1?tab=crediti",
}
export default AssociationCreditSanctionEmail
