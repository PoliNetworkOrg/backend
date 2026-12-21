import { TRPCError } from "@trpc/server"
import { associationAccount, associationIdentity, reserveLogoUpload } from "@/associations"
import { uploadedImages } from "@/associations/uploads"
import { deleteBlob, uploadBlob } from "@/azure/blob"
import { DB } from "@/db"
import { env } from "@/env"
import { resolveSubject } from "@/idp/merged-subjects"
import { createProjectPortalRouter } from "./router"
import { createProjectPortalService } from "./service"
import { createProjectSupportContactStore } from "./support-contacts"

/** The projects' own Recapiti, set by the IT Lead. */
export const projectSupportContacts = createProjectSupportContactStore(DB)
/**
 * Names come from PoliNetwork Auth's directory, as for association representatives. Who decided, added or invited keeps
 * the subject it was written with, which the directory drops after a merge: it is named as the account it is now. Logos
 * go to the same storage container as Web › Projects', and share the associations' rolling upload window per account.
 */
export const projectPortal = createProjectPortalService({
  db: DB,
  identity: async (sub) => associationIdentity(await resolveSubject(sub)),
  findAccount: (email) =>
    associationAccount(email).catch((error: unknown) => {
      // The associations' message suggests an invitation, which projects do not have.
      if (error instanceof TRPCError && error.code === "CONFLICT")
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "More than one account uses this address: ask the person to claim the project from the portal, then approve their request",
          cause: error,
        })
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
