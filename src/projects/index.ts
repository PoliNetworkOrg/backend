import { TRPCError } from "@trpc/server"
import { associationAccount, associationFreshAddress, associationIdentity, reserveLogoUpload } from "@/associations"
import { uploadedImages } from "@/associations/uploads"
import { deleteBlob, uploadBlob } from "@/azure/blob"
import { DB } from "@/db"
import { sendProjectEmail } from "@/emails/mailer"
import { env } from "@/env"
import { idp } from "@/idp"
import { resolveSubject } from "@/idp/merged-subjects"
import { withSpan } from "@/telemetry"
import { drainProjectMail } from "./mail-outbox"
import { createProjectPortalRouter } from "./router"
import { createProjectPortalService, fail } from "./service"
import { createProjectSupportContactStore } from "./support-contacts"

/** An account the directory doesn't list, or lists without a name: never its subject, which means nothing to anyone. */
const UNNAMED = "Account senza nome"
/** The projects' own Recapiti, set by the IT Lead. */
export const projectSupportContacts = createProjectSupportContactStore(DB)
/**
 * Names come from PoliNetwork Auth's directory, as for association representatives. Who decided, added or invited keeps
 * the subject it was written with, which the directory drops after a merge: it is named as the account it is now. A read
 * waits for the directory only until its first answer: then an account missing from the last one is unnamed until the
 * refresh it started ends, so that one unknown account never holds up the queue. Logos go to the same storage container
 * as Web › Projects', and share the associations' rolling upload window per account.
 */
export const projectPortal = createProjectPortalService({
  db: DB,
  dashboardUrl: env.ESIGN_DASHBOARD_URL,
  identity: async (sub) => {
    const current = await resolveSubject(sub)
    const identity = await associationIdentity(current, { wait: "first" })
    return identity.name === current ? { ...identity, name: UNNAMED } : identity
  },
  address: async (sub) => (await associationIdentity(await resolveSubject(sub))).email,
  freshAddress: async (sub) => associationFreshAddress(await resolveSubject(sub)),
  findAccount: (email) =>
    associationAccount(email).catch((error: unknown) => {
      // The associations' refusals carry no reason, and their messages are about associations.
      if (error instanceof TRPCError && error.code === "CONFLICT") fail("ACCOUNT_AMBIGUOUS")
      if (error instanceof TRPCError && error.code === "SERVICE_UNAVAILABLE") fail("DIRECTORY_UNAVAILABLE")
      throw error
    }),
  contacts: projectSupportContacts,
  isUpload: uploadedImages(env.AZURE_BLOB_STORAGE_ACCOUNT, env.AZURE_BLOB_STORAGE_CONTAINER),
  storage: {
    upload: (bytes, extension, mime) => uploadBlob(bytes, extension, mime),
    remove: (url) => deleteBlob(url),
  },
  reserveUpload: reserveLogoUpload,
})
export const projectPortalRouter = createProjectPortalRouter(projectPortal, projectSupportContacts)

const transport = env.NODE_ENV === "development" && env.USE_DEV_MAILER ? "smtp" : "graph"

/**
 * Sends the portal's queued emails (the `project-mail` cron job). Addresses come from PoliNetwork Auth's directory, read
 * fresh once per run that has something to send; without a directory nothing is sent and the emails wait.
 */
export function deliverProjectMail() {
  return drainProjectMail(DB, {
    send: (mail, signal) =>
      withSpan("project_mail.send", { "pn.dependency": transport, "pn.operation": "send_mail" }, () =>
        sendProjectEmail(mail, signal)
      ),
    addresses: async () => {
      const directory = idp?.directory
      if (!directory) throw new Error("The account directory is unavailable")
      const accounts = new Map((await directory()).map((account) => [account.sub, account.email ?? null]))
      return (sub) => accounts.get(sub)
    },
  })
}
