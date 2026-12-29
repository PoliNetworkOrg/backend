import { associationContact } from "@/associations"
import { DB } from "@/db"
import { idp } from "@/idp"
import { formerSubjects, resolveSubject } from "@/idp/merged-subjects"
import { logger } from "@/logger"
import { createPostsRouter } from "./router"
import { createPostsService, fail } from "./service"

/** The blog, with the authors' names from PoliNetwork Auth's directory. */
export const postsService = createPostsService({
  db: DB,
  accounts: {
    resolve: resolveSubject,
    former: formerSubjects,
    // As the Progetti portal: a list waits for the directory only until its first answer.
    name: async (sub) => (await associationContact(sub, { wait: "first" })).name?.trim() || null,
    currentName: async (sub) => {
      const current = await resolveSubject(sub)
      const accounts = await idp?.directory?.().catch((error: unknown) => {
        logger.warn({ err: error }, "[posts] cannot read the account directory")
      })
      if (!accounts) fail("DIRECTORY_UNAVAILABLE")
      return accounts.find((account) => account.sub === current)?.name.trim() || null
    },
  },
  // Until PoliNetworkOrg/backend#324 there is nowhere to upload an image, so a post can't show any.
  uploadedImages: async () => new Set(),
})
export const postsRouter = createPostsRouter(postsService)
