import { TRPCError } from "@trpc/server"
import { associationAccount, associationIdentity } from "@/associations"
import { DB } from "@/db"
import { resolveSubject } from "@/idp/merged-subjects"
import { createProjectPortalRouter } from "./router"
import { createProjectPortalService } from "./service"
import { createProjectSupportContactStore } from "./support-contacts"

/** The projects' own Recapiti, set by the IT Lead. */
export const projectSupportContacts = createProjectSupportContactStore(DB)
/**
 * Names come from PoliNetwork Auth's directory, as for association representatives. Who decided, added or invited keeps
 * the subject it was written with, which the directory drops after a merge: it is named as the account it is now.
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
})
export const projectPortalRouter = createProjectPortalRouter(projectPortal, projectSupportContacts)
