import { randomUUID } from "node:crypto"
import type { ProjectRequestKind } from "./contract"

/**
 * Who a queued email goes to. An account (`sub`) is the usual recipient: its address is read from PoliNetwork Auth's
 * directory when the email is sent, so the outbox never stores it. With `ownerOf`, the email is sent only while the
 * account still owns that project. An invitation to an address that may have no account yet names it (`email`); the
 * outbox drops it when the email closes.
 */
export type ProjectMailRecipient = { sub: string; ownerOf?: number } | { email: string }

/** What an email is about: the outcome of a request. Invitations to become an owner will add their own kind. */
export type ProjectMailKind = "decision"
/** The header of a decision: approved, rejected, or anything else that changed a request. */
export type ProjectMailOutcome = "approved" | "rejected" | "update"

/** A queued email of the Progetti portal, in Italian, as `web_project_mail` keeps it until it is sent. */
export type ProjectMail = {
  id: string
  kind: ProjectMailKind
  to: ProjectMailRecipient
  /** The request it is about. */
  requestId: string
  outcome: ProjectMailOutcome
  subject: string
  /** Paragraphs, one per line. */
  text: string
  action: { label: string; url: string }
}

/** How a closed email ended: sent, no longer to be sent, or out of attempts. */
export type ProjectMailResult = "Delivered" | "Canceled" | "Undeliverable"
/** What a closed email keeps: ids only, never the recipient's address, the subject, the text or the link. */
export type ClosedProjectMail = {
  id: string
  kind: ProjectMailKind
  requestId: string
  to: { sub: string } | null
  result: ProjectMailResult
}
export type StoredProjectMail = ProjectMail | ClosedProjectMail

export const isOpenMail = (mail: StoredProjectMail): mail is ProjectMail => !("result" in mail)

export const closedMail = (mail: StoredProjectMail, result: ProjectMailResult): ClosedProjectMail => ({
  id: mail.id,
  kind: mail.kind,
  requestId: mail.requestId,
  to: mail.to && "sub" in mail.to ? { sub: mail.to.sub } : null,
  result,
})

/** The decision an email reports. `duplicate`: a new project the IT Lead found already online. */
export type ProjectDecision =
  | { kind: Exclude<ProjectRequestKind, "change">; outcome: "approved" | "rejected" }
  | { kind: "change"; outcome: "approved" | "rejected" }
  | { kind: "creation"; outcome: "duplicate"; claim: "opened" | "waiting" | "owner" }

const SUBJECT: Record<ProjectMailOutcome, string> = {
  approved: "Richiesta approvata",
  rejected: "Richiesta respinta",
  update: "Aggiornamento richiesta",
}

/**
 * The emails a decision sends, built in the decision's transaction. The requester always gets one, except for a rejected
 * change they can no longer read or correct, having left the project; for a change, so does every other owner of the
 * project, while they still own it. The account that decided gets none.
 *
 * `title` is the project's (for a new project, the one it was proposed or published with); `existing` names the project
 * a duplicate turned into a claim on.
 */
export function decisionMail(input: {
  dashboardUrl: string
  decision: ProjectDecision
  requestId: string
  requesterSub: string
  deciderSub: string
  projectId: number | null
  title: string
  existing?: { id: number; title: string }
  owners?: readonly string[]
}): ProjectMail[] {
  const { decision, requestId, title } = input
  const base = input.dashboardUrl.replace(/\/$/, "")
  const portal = `${base}/dashboard/projects`
  const projectUrl = (id: number | null) => (id === null ? portal : `${portal}/${id}`)
  const outcome: ProjectMailOutcome = decision.outcome === "duplicate" ? "update" : decision.outcome
  const mail = (to: ProjectMailRecipient, text: string[], action: ProjectMail["action"]): ProjectMail => ({
    id: randomUUID(),
    kind: "decision",
    to,
    requestId,
    outcome,
    subject: `${SUBJECT[outcome]} — ${decision.outcome === "duplicate" && input.existing ? input.existing.title : title}`,
    text: text.join("\n"),
    action,
  })
  const open = { label: "Apri il progetto", url: projectUrl(input.projectId) }
  const requests = { label: "Apri le tue richieste", url: `${portal}?view=requests` }
  const mails: ProjectMail[] = []
  const requester = { sub: input.requesterSub }

  if (decision.kind === "claim")
    mails.push(
      decision.outcome === "approved"
        ? mail(
            requester,
            [
              `L’IT Lead di PoliNetwork ha approvato la tua richiesta di gestire «${title}».`,
              "Ora sei tra gli owner del progetto: puoi proporre modifiche e seguirlo dal portale Progetti con questo account.",
            ],
            open
          )
        : mail(
            requester,
            [
              `L’IT Lead di PoliNetwork ha respinto la tua richiesta di gestire «${title}».`,
              "Apri le tue richieste nel portale Progetti per leggere la motivazione.",
            ],
            requests
          )
    )
  else if (decision.kind === "creation" && decision.outcome === "duplicate") {
    const existing = input.existing ?? { id: input.projectId ?? 0, title }
    const next = {
      opened: "La tua proposta è diventata una richiesta di gestire il progetto esistente, che l’IT Lead valuterà.",
      waiting: "La tua richiesta di gestire il progetto esistente è già in attesa dell’IT Lead.",
      owner: "Sei già tra gli owner del progetto esistente: puoi gestirlo dal portale Progetti.",
    }[decision.claim]
    mails.push(
      mail(
        requester,
        [`Il progetto «${title}» che hai proposto è già sul sito di PoliNetwork come «${existing.title}».`, next],
        { label: "Apri il progetto", url: projectUrl(existing.id) }
      )
    )
  } else if (decision.kind === "creation")
    mails.push(
      decision.outcome === "approved"
        ? mail(
            requester,
            [
              `L’IT Lead di PoliNetwork ha approvato il nuovo progetto «${title}» che hai proposto.`,
              "Il progetto è ora pubblicato sul sito di PoliNetwork e sei tra i suoi owner: puoi proporre modifiche dal portale Progetti.",
            ],
            open
          )
        : mail(
            requester,
            [
              `L’IT Lead di PoliNetwork ha respinto il nuovo progetto «${title}» che hai proposto.`,
              "Apri le tue richieste nel portale Progetti per leggere la motivazione.",
            ],
            requests
          )
    )
  else {
    const approved = decision.outcome === "approved"
    const next = approved
      ? "Le modifiche sono ora pubblicate sul sito di PoliNetwork."
      : "La proposta è tornata una bozza: apri il progetto per leggere la motivazione, correggerla e inviarla di nuovo."
    const verb = approved ? "approvato" : "respinto"
    // The reason and the draft are in the project's requests, not on its first page.
    const action = approved || input.projectId === null ? open : { label: open.label, url: `${open.url}?tab=requests` }
    const sender = approved || input.projectId === null ? requester : { ...requester, ownerOf: input.projectId }
    mails.push(
      mail(sender, [`L’IT Lead di PoliNetwork ha ${verb} le modifiche che hai proposto a «${title}».`, next], action)
    )
    for (const sub of new Set(input.owners ?? []))
      if (sub !== input.requesterSub && input.projectId !== null)
        mails.push(
          mail(
            { sub, ownerOf: input.projectId },
            [`L’IT Lead di PoliNetwork ha ${verb} le modifiche proposte a «${title}», un progetto che gestisci.`, next],
            action
          )
        )
  }
  return mails.filter((m) => !("sub" in m.to) || m.to.sub !== input.deciderSub)
}
