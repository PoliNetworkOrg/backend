import { TRPCError } from "@trpc/server"
import { associationAccount, associationIdentity, reserveLogoUpload } from "@/associations"
import { uploadedImages } from "@/associations/uploads"
import { deleteBlob, uploadBlob } from "@/azure/blob"
import { DB } from "@/db"
import { env } from "@/env"
import { resolveSubject } from "@/idp/merged-subjects"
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
  identity: async (sub) => {
    const current = await resolveSubject(sub)
    const identity = await associationIdentity(current, { wait: "first" })
    return identity.name === current ? { ...identity, name: UNNAMED } : identity
  },
  findAccount: (email) =>
    associationAccount(email).catch((error: unknown) => {
      // The associations' refusals carry no reason, and suggest an invitation, which projects do not have.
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
