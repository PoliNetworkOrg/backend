import { TRPCError } from "@trpc/server"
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
})
export const projectPortalRouter = createProjectPortalRouter(projectPortal, projectSupportContacts)
