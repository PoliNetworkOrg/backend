import { associationAccount, associationIdentity, reserveLogoUpload } from "@/associations"
import { uploadedImages } from "@/associations/uploads"
import { deleteBlob, uploadBlob } from "@/azure/blob"
import { DB } from "@/db"
import { env } from "@/env"
import { createProjectPortalRouter } from "./router"
import { createProjectPortalService } from "./service"
import { createProjectSupportContactStore } from "./support-contacts"

/** The projects' own Recapiti, set by the IT Lead. */
export const projectSupportContacts = createProjectSupportContactStore(DB)
/**
 * Names come from PoliNetwork Auth's directory, as for association representatives. Logos go to the same storage
 * container as Web › Projects', and share the associations' rolling upload window per account.
 */
export const projectPortal = createProjectPortalService({
  db: DB,
  identity: associationIdentity,
  findAccount: associationAccount,
  contacts: projectSupportContacts,
  isUpload: uploadedImages(env.AZURE_BLOB_STORAGE_ACCOUNT, env.AZURE_BLOB_STORAGE_CONTAINER),
  storage: {
    upload: (bytes, extension, mime) => uploadBlob(bytes, extension, mime),
    remove: (url) => deleteBlob(url),
  },
  reserveUpload: reserveLogoUpload,
})
export const projectPortalRouter = createProjectPortalRouter(projectPortal, projectSupportContacts)
