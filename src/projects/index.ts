import { associationAccount, associationIdentity } from "@/associations"
import { DB } from "@/db"
import { createProjectPortalRouter } from "./router"
import { createProjectPortalService } from "./service"
import { createProjectSupportContactStore } from "./support-contacts"

/** The projects' own Recapiti, set by the IT Lead. */
export const projectSupportContacts = createProjectSupportContactStore(DB)
/** Names come from PoliNetwork Auth's directory, as for association representatives. */
export const projectPortal = createProjectPortalService({
  db: DB,
  identity: associationIdentity,
  findAccount: associationAccount,
  contacts: projectSupportContacts,
})
export const projectPortalRouter = createProjectPortalRouter(projectPortal, projectSupportContacts)
