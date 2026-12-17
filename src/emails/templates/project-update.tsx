import { Fragment } from "react"
import type { ProjectMail, ProjectMailOutcome } from "@/projects/mail"
import { EmailLayout, MailAction, MailText } from "../components/email-layout"
import type { EmailHeaderKind } from "../headers"
import type { EmailTemplate } from "../types"

type Props = Pick<ProjectMail, "subject" | "text" | "action" | "outcome">

const HEADER = {
  approved: "project-request-approved",
  rejected: "project-request-rejected",
  update: "project-request-update",
  invite: "project-invite",
} satisfies Record<ProjectMailOutcome, EmailHeaderKind>

/**
 * An email of the Progetti portal, a decision's or an invitation's: its header, one paragraph per line of `text`, and its
 * link.
 */
const ProjectUpdateEmail: EmailTemplate<Props> = ({ subject, text, action, outcome }) => {
  const paragraphs = text.split("\n").filter((line) => line.trim())
  return (
    <EmailLayout kind={HEADER[outcome]} preview={subject}>
      {paragraphs.map((paragraph, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: The email is rendered once without state or reordering.
        <Fragment key={index}>
          <MailText>{paragraph}</MailText>
        </Fragment>
      ))}
      <MailAction href={action.url}>{action.label}</MailAction>
    </EmailLayout>
  )
}

ProjectUpdateEmail.PreviewProps = {
  outcome: "approved",
  subject: "Richiesta approvata — Orari Lezioni",
  text: [
    "L’IT Lead di PoliNetwork ha approvato la tua richiesta di gestire «Orari Lezioni».",
    "Ora sei tra gli owner del progetto: puoi proporre modifiche e seguirlo dal portale Progetti con questo account.",
  ].join("\n"),
  action: { label: "Apri il progetto", url: "https://admin.polinetwork.org/dashboard/projects/1" },
}

export default ProjectUpdateEmail
