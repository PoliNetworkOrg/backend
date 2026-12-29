import { TRPCError } from "@trpc/server"
import { DB } from "@/db"
import { sendAssociationEmail } from "@/emails/mailer"
import { env } from "@/env"
import { currentAcademicYear } from "@/groups/ranking"
import { searchGroups } from "@/groups/search"
import { idp } from "@/idp"
import { logger } from "@/logger"
import { switches } from "@/switches"
import { withSpan } from "@/telemetry"
import { telegramBot } from "@/websocket/registry"
import type { RequesterIdentity } from "./contract"
import { cachedCatalogue, pgCourseCatalogue } from "./courses"
import { createCreditService, createPricing } from "./credits"
import { createCreditStore } from "./credits-pg"
import { AssociationDelivery } from "./delivery"
import { createDeliveryOperator, readDeliveryQueue } from "./delivery/operator"
import { createEventService, ownUpcoming } from "./events"
import { createEventStore } from "./events-pg"
import { createHomeService } from "./home"
import { deliverPromotions } from "./promotion-delivery"
import { groupTitle, readDirectoryGroups } from "./promotion-groups"
import { pgPromotionExams } from "./promotion-sources"
import { createPromotionService } from "./promotions"
import { createPromotionStore } from "./promotions-pg"
import { createAssociationService, type Mail } from "./service"
import { createAssociationStore } from "./store-pg"
import { createSupportContactStore } from "./support-contacts"
import { uploadedImages } from "./uploads"

export const associationStore = createAssociationStore(DB)
export const supportContacts = createSupportContactStore(DB)
export const courseCatalogue = cachedCatalogue(pgCourseCatalogue(DB))
const dashboardUrl = env.ESIGN_DASHBOARD_URL.replace(/\/$/, "")
const isUpload = uploadedImages(env.AZURE_BLOB_STORAGE_ACCOUNT, env.AZURE_BLOB_STORAGE_CONTAINER)
export const associationPortal = createAssociationService(
  associationStore,
  dashboardUrl,
  isUpload,
  associationAccount,
  // The merge is saved: what cannot follow now is logged; the event's page still offers the answer and Pubblica.
  (viewer, destinationId, moved) =>
    associationEvents.afterMerge(viewer, destinationId, moved).catch((error: unknown) => {
      logger.error(
        { err: error, destinationId, eventIds: moved.map((e) => e.id) },
        "Association merge: event invitations or publication not done"
      )
    }),
  associationContact,
  courseCatalogue,
  async (viewer, associationId) => {
    const [events, promotions] = await Promise.all([
      associationEvents.list(viewer, associationId),
      promotionStore.list({ associationId }),
    ])
    const item = ({ id, status, content }: { id: string; status: string; content: { title: string } }) => ({
      id,
      title: content.title,
      status,
    })
    return {
      events: ownUpcoming(events, associationId).map(item),
      promotions: promotions.map(item),
    }
  }
)
const eventStore = createEventStore(DB)
export const associationEvents = createEventService(
  eventStore,
  associationStore,
  dashboardUrl,
  isUpload,
  associationIdentity
)
const promotionStore = createPromotionStore(DB)
const promotionExams = pgPromotionExams(DB, () => currentAcademicYear(new Date(), env.GROUPS_ACADEMIC_YEAR_SWITCH))
const creditStore = createCreditStore(DB)
const creditPricing = createPricing({
  rules: () => creditStore.rules(),
  catalogue: courseCatalogue,
  examCourses: (codes) => promotionExams.courses(codes),
})
export const associationPromotions = createPromotionService({
  store: promotionStore,
  registry: associationStore,
  event: eventStore.event,
  catalogue: courseCatalogue,
  exams: promotionExams,
  groups: {
    // Hidden groups too, as every dashboard account finds them (`seesHiddenGroups`).
    search: async (query) =>
      (await searchGroups({ query, limit: 20, includeHidden: true, platforms: ["tg"] })).map((g) => ({
        telegramId: g.id,
        title: g.title,
        tag: g.tag,
        labels: g.labels,
      })),
    searchPublic: async (query) =>
      (await searchGroups({ query, limit: 20, includeHidden: false, platforms: ["tg", "wa"] })).map((g) => ({
        platform: g.type,
        id: g.id,
        title: groupTitle(g.title),
        labels: g.labels,
      })),
    read: (groups) => readDirectoryGroups(DB, groups),
  },
  credits: { pricing: creditPricing, bonusBalances: (ids) => creditStore.bonusBalances(ids) },
  bot: {
    isOn: () => switches.isOn("association-promotions-bot"),
    isOnNow: () => switches.isOnNow("association-promotions-bot"),
  },
  isUpload,
  dashboardUrl,
})
/** The job that has the bot post the scheduled promotions (`src/cron.ts`). */
export const deliverAssociationPromotions = (signal?: AbortSignal) =>
  deliverPromotions(
    {
      isOnNow: () => switches.isOnNow("association-promotions-bot"),
      bot: telegramBot,
      log: logger,
      expired: associationPromotions.expiredDeliveries,
      expire: associationPromotions.expireDeliveries,
      claim: associationPromotions.claimDelivery,
      record: associationPromotions.recordDelivery,
    },
    signal
  )
export const associationCredits = createCreditService({
  store: creditStore,
  registry: associationStore,
  catalogue: courseCatalogue,
  submitted: (associationId) => promotionStore.list({ associationId, status: "submitted" }),
  pricing: creditPricing,
  dashboardUrl,
})
export const associationHome = createHomeService(associationStore, associationEvents, associationPromotions)

/**
 * The provider call of the outbox, in a span (`association_mail.send`) that names the transport and never the mail:
 * no recipient, address or subject.
 */
const transport = env.NODE_ENV === "development" && env.USE_DEV_MAILER ? "smtp" : "graph"
const sendTraced = (mail: Mail, signal: AbortSignal) =>
  withSpan("association_mail.send", { "pn.dependency": transport, "pn.operation": "send_mail" }, () =>
    sendAssociationEmail(mail, signal)
  )

/**
 * Association mail delivery with delivery states, the outbox's only sender: the process runtime (src/server.ts,
 * src/runtime/runtime.ts) builds this layer once and its cron job runs `AssociationDelivery.drain()`.
 */
export const AssociationDeliveryLive = AssociationDelivery.layer({
  db: DB,
  sources: {
    store: associationStore,
    resolveEventInvite: (invitation) => associationEvents.resolveInvite(invitation),
    address: async (sub) => (await associationContact(sub)).email,
  },
  sender: sendTraced,
})
/** The reviewers' view of unknown delivery outcomes, and their resolution (`associationPortal.delivery`). */
export const associationDeliveryOperator = createDeliveryOperator(DB)
/** The queue's age and unknown outcomes, for the worker's gauges (src/runtime/association-delivery.ts). */
export const associationDeliveryQueue = () => readDeliveryQueue(DB)
export {
  AssociationDelivery,
  type AssociationDeliveryError,
  AssociationMailStaleClaim,
  AssociationMailStoreError,
  AssociationRecipientCheckError,
  type DrainResult,
  emptyDrainResult,
} from "./delivery"

const IDENTITY_TTL_MS = 60_000
/** A new account is missing from a directory read before it signed up: reread it, at most this often. */
const IDENTITY_MISS_RETRY_MS = 5_000
type Identity = RequesterIdentity & { name?: string | null; email?: string | null }
let identities: Map<string, Identity> | undefined
let refreshAfter = 0
let refreshOnMissAfter = 0
let refreshing: Promise<void> | undefined

function refreshIdentities(directory: NonNullable<NonNullable<typeof idp>["directory"]>) {
  refreshing ??= directory()
    .then(
      (accounts) => {
        identities = new Map(accounts.map((account) => [account.sub, account]))
        const now = Date.now()
        refreshAfter = now + IDENTITY_TTL_MS
        refreshOnMissAfter = now + IDENTITY_MISS_RETRY_MS
      },
      () => {
        logger.warn("Association identity directory unavailable")
        refreshAfter = Date.now() + 10_000
        refreshOnMissAfter = refreshAfter
      }
    )
    .finally(() => {
      refreshing = undefined
    })
}

/**
 * An account in PoliNetwork Auth's directory, null without a directory. If the account is missing, refresh the directory
 * once the retry window allows it, and wait for it unless `wait` is false (a list that must not depend on Auth's speed
 * answers from what it has), or `"first"` and the directory was read before.
 */
async function directoryAccount(sub: string, wait: boolean | "first") {
  const directory = idp?.directory
  if (!directory) return null
  const missing = !identities?.has(sub)
  const now = Date.now()
  if (now >= refreshAfter || (missing && now >= refreshOnMissAfter)) refreshIdentities(directory)
  // Without waiting, a cold cache answers with nothing: the refresh started above fills it for later calls.
  if ((wait === "first" ? !identities : wait) && missing && refreshing) await refreshing
  return identities?.get(sub)
}

/**
 * The name the portal records for an account, read from PoliNetwork Auth's directory. An account without a name never
 * shows its address, which other representatives read.
 */
export async function associationIdentity(sub: string, { wait = true }: { wait?: boolean | "first" } = {}) {
  const account = await directoryAccount(sub, wait)
  if (account === null) return { name: sub, email: undefined }
  return {
    name: account?.name || (account ? "Account senza nome" : sub),
    email: account?.email ?? undefined,
    ...((account?.givenName || account?.familyName || account?.nameVerified !== undefined) && {
      identity: { givenName: account?.givenName, familyName: account?.familyName, nameVerified: account?.nameVerified },
    }),
  }
}

/**
 * An account's address, from a directory read made for this call: the cache would answer with one the person has since
 * changed. The address last known when the directory cannot be read, undefined when there is none.
 */
export async function associationFreshAddress(sub: string) {
  const directory = idp?.directory
  if (!directory) return undefined
  // A read already under way may have started before the change: wait for it, then read again.
  await refreshing
  refreshIdentities(directory)
  await refreshing
  return identities?.get(sub)?.email ?? undefined
}

/** An account's address, and its name if it has one, as the portal shows them when it is read. */
export async function associationContact(sub: string, { wait = true }: { wait?: boolean | "first" } = {}) {
  const account = await directoryAccount(sub, wait)
  return { email: account?.email ?? undefined, name: account?.name || undefined }
}

/**
 * The account that uses an address in PoliNetwork Auth, for a representative the Direttivo adds directly. Read fresh, not
 * from the identities cache: the person may have signed up a moment ago. Null when none does; more than one is refused,
 * since the address does not say which one is meant. The Progetti portal finds an owner the IT Lead adds the same way.
 */
export async function associationAccount(email: string) {
  const directory = idp?.directory
  if (!directory) throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: "The account directory is unavailable" })
  const accounts = await directory().catch((error: unknown) => {
    logger.warn({ err: error }, "Association account directory unavailable")
    throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: "The account directory is unavailable" })
  })
  const address = email.trim().toLowerCase()
  const matches = accounts.filter((account) => account.email?.toLowerCase() === address)
  if (matches.length > 1)
    throw new TRPCError({
      code: "CONFLICT",
      message: "More than one account uses this address: send an invitation instead",
    })
  return matches.length ? { sub: matches[0].sub, name: matches[0].name, email: matches[0].email } : null
}

/** 20 uploads an hour per account, across every replica, in the rolling window that `key` names. */
export const reserveImageUpload = (key: string, unavailable: string) => async (sub: string) => {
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
    { keys: [`${key}:${sub}`], arguments: [crypto.randomUUID()] }
  )
  return result === 1
}
// Logos and posters share one window: the key keeps its first name.
const ASSOCIATION_UPLOADS = "association:logo-upload"
export const reserveLogoUpload = reserveImageUpload(ASSOCIATION_UPLOADS, "Logo upload is temporarily unavailable")
export const reservePosterUpload = reserveImageUpload(ASSOCIATION_UPLOADS, "Poster upload is temporarily unavailable")
