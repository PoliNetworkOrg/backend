import { TRPCError } from "@trpc/server"
import { associationAccount, associationIdentity } from "@/associations"
import { DB } from "@/db"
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
 * refresh it started ends, so that one unknown account never holds up the queue.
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
})
export const projectPortalRouter = createProjectPortalRouter(projectPortal, projectSupportContacts)
