import { TRPCError } from "@trpc/server"
import { DB } from "@/db"
import { sendAssociationEmail } from "@/emails/mailer"
import { env } from "@/env"
import { idp } from "@/idp"
import { logger } from "@/logger"
import { createEventService } from "./events"
import { createEventStore } from "./events-pg"
import { drainAssociationMail } from "./mail-outbox"
import { createAssociationService } from "./service"
import { createAssociationStore } from "./store-pg"
import { uploadedImages } from "./uploads"

export const associationStore = createAssociationStore(DB)
const dashboardUrl = env.ESIGN_DASHBOARD_URL.replace(/\/$/, "")
const isUpload = uploadedImages(env.AZURE_BLOB_STORAGE_ACCOUNT, env.AZURE_BLOB_STORAGE_CONTAINER)
export const associationPortal = createAssociationService(associationStore, dashboardUrl, isUpload, associationAccount)
export const associationEvents = createEventService(
  createEventStore(DB),
  associationStore,
  dashboardUrl,
  isUpload,
  associationIdentity
)

export function deliverAssociationMail() {
  return drainAssociationMail(DB, associationStore, sendAssociationEmail, associationEvents.resolveInvite)
}

const IDENTITY_TTL_MS = 60_000
type Identity = { name?: string | null; email?: string | null }
let identities: Map<string, Identity> | undefined
let refreshAfter = 0
let refreshing: Promise<void> | undefined

export async function associationIdentity(sub: string) {
  const directory = idp?.directory
  if (!directory) return { name: sub, email: undefined }
  if (Date.now() >= refreshAfter) {
    refreshing ??= directory()
      .then(
        (accounts) => {
          identities = new Map(accounts.map((account) => [account.sub, account]))
          refreshAfter = Date.now() + IDENTITY_TTL_MS
        },
        () => {
          logger.warn("Association identity directory unavailable")
          refreshAfter = Date.now() + 10_000
        }
      )
      .finally(() => {
        refreshing = undefined
      })
    if (!identities) await refreshing
  }
  const account = identities?.get(sub)
  return { name: account?.name ?? sub, email: account?.email ?? undefined }
}

/**
 * The account that uses an address in PoliNetwork Auth, for a representative the Direttivo adds directly. Read fresh, not
 * from the identities cache: the person may have signed up a moment ago. Null when none, or more than one, does.
 */
async function associationAccount(email: string) {
  const directory = idp?.directory
  if (!directory) throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: "The account directory is unavailable" })
  const accounts = await directory().catch((error: unknown) => {
    logger.warn({ err: error }, "Association account directory unavailable")
    throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: "The account directory is unavailable" })
  })
  const address = email.trim().toLowerCase()
  const matches = accounts.filter((account) => account.email?.toLowerCase() === address)
  return matches.length === 1 ? { sub: matches[0].sub, name: matches[0].name, email: matches[0].email } : null
}

/** Logos and posters share one rolling window per account (the key keeps its first name), across every replica. */
const reserveImageUpload = (unavailable: string) => async (sub: string) => {
  const { redis } = await import("@/redis")
  if (!redis.isReady) throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: unavailable })
  const result = await redis.eval(
    `
      local now = redis.call('TIME')
      local ms = now[1] * 1000 + math.floor(now[2] / 1000)
      redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ms - 3600000)
      if redis.call('ZCARD', KEYS[1]) >= 20 then return 0 end
      redis.call('ZADD', KEYS[1], ms, ARGV[1])
      redis.call('PEXPIRE', KEYS[1], 3600000)
      return 1
    `,
    { keys: [`association:logo-upload:${sub}`], arguments: [crypto.randomUUID()] }
  )
  return result === 1
}
export const reserveLogoUpload = reserveImageUpload("Logo upload is temporarily unavailable")
export const reservePosterUpload = reserveImageUpload("Poster upload is temporarily unavailable")
