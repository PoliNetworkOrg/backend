import { env } from "@/env"
import { logger } from "@/logger"
import { createPolinetccClient } from "./client"
import { createMemoryPolinetcc } from "./memory"
import type { PolinetccClient } from "./types"

export { type PolinetccClient, PolinetccError, type ShortLink, type ShortLinkInput } from "./types"

function createFromEnv(): PolinetccClient | null {
  const address = { publicUrl: env.POLINETCC_PUBLIC_URL, namespace: env.POLINETCC_GROUPS_NAMESPACE }
  const { POLINETCC_API_URL: apiUrl, POLINETCC_API_TOKEN: token } = env
  if (apiUrl && token) return createPolinetccClient({ ...address, apiUrl, token, logger })
  if (apiUrl || token) {
    logger.warn("[polinet.cc] Set POLINETCC_API_URL and POLINETCC_API_TOKEN together: short links are off")
    return null
  }
  return env.NODE_ENV === "development" ? createMemoryPolinetcc(address) : null
}

/**
 * The groups' short links on polinet.cc, or null when they are off. Without a URL and a token, development uses an
 * in-memory shortener.
 */
export const polinetcc = createFromEnv()
