import { Fragment } from "react"
import { EmailLayout, MailAction, MailText } from "../components/email-layout"
import { Multiline } from "../components/multiline"
import type { EmailTemplate } from "../types"

type Props = { text: string }

const PeopleInviteEmail: EmailTemplate<Props> = ({ text }) => {
  const paragraphs = text.split("\n\n")
  // The queued invitation has two paragraphs after its link. Keep rendering invitations already in the outbox.
  const linkIndex = paragraphs.length - 3
  const candidate = paragraphs[linkIndex]
  const link = candidate && URL.canParse(candidate) ? new URL(candidate) : null
  const inviteUrl =
    link &&
    (link.protocol === "https:" || link.protocol === "http:") &&
    link.pathname.endsWith("/people/invite") &&
    link.searchParams.get("token")
      ? link.href
      : null

  return (
    <EmailLayout kind="people-invite" preview="Accetta l’invito e collega il tuo account a PoliNetwork">
      {paragraphs.map((paragraph, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: The email is rendered once without state or reordering.
        <Fragment key={index}>
          {index === linkIndex && inviteUrl ? (
            <MailAction href={inviteUrl}>Collega il tuo account</MailAction>
          ) : (
            <MailText>
              <Multiline>{paragraph}</Multiline>
            </MailText>
          )}
        </Fragment>
      ))}
    </EmailLayout>
  )
}

PeopleInviteEmail.PreviewProps = {
  text: [
    "Ciao Ada,",
    "Per collegare la tua scheda PoliNetwork al tuo account, apri questo link e accedi:",
    "https://example.org/people/invite?token=preview-only",
    "Se sei socio, usa il tuo account PoliNetwork. Altrimenti puoi usare un account Google.",
    "Il link funziona una sola volta e scade il 15 dicembre 2026.",
  ].join("\n\n"),
}

export default PeopleInviteEmail
