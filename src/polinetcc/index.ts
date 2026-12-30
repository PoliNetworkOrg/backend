import { env } from "@/env"
import { logger } from "@/logger"
import { createPolinetccClient } from "./client"
import { createMemoryPolinetcc } from "./memory"
import type { PolinetccClient } from "./types"

export { type PolinetccClient, PolinetccError, type ShortLink, type ShortLinkInput } from "./types"

type Namespace = { setting: string; token: string | undefined; namespace: string }

function createFromEnv({ setting, token, namespace }: Namespace): PolinetccClient | null {
  const address = { publicUrl: env.POLINETCC_PUBLIC_URL, namespace }
  const apiUrl = env.POLINETCC_API_URL
  if (apiUrl && token) return createPolinetccClient({ ...address, apiUrl, token, logger })
  if (apiUrl || token) {
    logger.warn(`[polinet.cc] Set POLINETCC_API_URL and ${setting} together: short links are off`)
    return null
  }
  return env.NODE_ENV === "development" ? createMemoryPolinetcc(address) : null
}

/**
 * The groups' short links on polinet.cc, or null when they are off. Without a URL and a token, development uses an
 * in-memory shortener.
 */
export const polinetcc = createFromEnv({
  setting: "POLINETCC_API_TOKEN",
  token: env.POLINETCC_API_TOKEN,
  namespace: env.POLINETCC_GROUPS_NAMESPACE,
})

function createBlogFromEnv(): PolinetccClient | null {
  const { POLINETCC_BLOG_TOKEN: token, POLINETCC_BLOG_NAMESPACE: namespace } = env
  // The URL is there for the groups too: alone, it doesn't mean that the blog's token was forgotten.
  if (env.POLINETCC_API_URL && !token) return null
  if (namespace === env.POLINETCC_GROUPS_NAMESPACE) {
    logger.warn("[polinet.cc] The blog and the groups need different namespaces: the blog's short links are off")
    return null
  }
  return createFromEnv({ setting: "POLINETCC_BLOG_TOKEN", token, namespace })
}

/** The same for the blog's, in a namespace of their own: each nightly run deletes what isn't its own. */
export const blogPolinetcc = createBlogFromEnv()
