import { associationContact, reserveImageUpload } from "@/associations"
import { DB } from "@/db"
import { env } from "@/env"
import { idp } from "@/idp"
import { formerSubjects, resolveSubject } from "@/idp/merged-subjects"
import { logger } from "@/logger"
import { blogPolinetcc } from "@/polinetcc"
import { removeImageFiles, storeImageFile } from "./image-files"
import { createPostsRouter } from "./router"
import { createPostsService, fail } from "./service"
import { createPostShortLinks } from "./short-links"

export const postShortLinks = createPostShortLinks({ client: blogPolinetcc, db: DB, websiteUrl: env.WEBSITE_URL })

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
  images: {
    reserve: reserveImageUpload("web:post-image-upload", "Image upload is temporarily unavailable"),
    store: storeImageFile,
    remove: removeImageFiles,
  },
  website: env.WEBSITE_URL,
  shortLinks: postShortLinks,
})
export const postsRouter = createPostsRouter(postsService)
