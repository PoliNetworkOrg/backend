import { randomUUID } from "node:crypto"
import { z } from "zod"
import type { logger } from "@/logger"
import type { PostPromotion, PostPromotionAnswer } from "@/websocket/telegram"
import {
  httpUrl,
  PROMOTION_CAPTION_MAX,
  PROMOTION_TEXT_MAX,
  type PromotionContent,
  type PromotionDeliveryReason,
  type PromotionDeliveryState,
  type PromotionStatus,
} from "./contract"

// What the bot posts of a scheduled promotion: one row per Telegram group (see "Posts by the bot" in
// docs/associations/README.md). A group in doubt is never posted to again until a reviewer has looked at it.

const MINUTE_MS = 60_000
/** A post that has not gone out this long after its time never does, nor one past the promotion's deadline. */
export const DELIVERY_WINDOW_MS = 60 * MINUTE_MS
/** Past it, no process is still waiting for the bot's answer (60 seconds, see `src/websocket/index.ts`). */
export const ANSWER_LOST_MS = 2 * MINUTE_MS
const RATE_LIMIT_PAUSE_MS = 30_000

export type StoredDelivery = {
  telegramId: number
  state: PromotionDeliveryState
  attempts: number
  /** Of the last attempt: an answer counts only for the ID it was asked with. */
  sendId: string | null
  askedAt: string | null
  messageId: number | null
  link: string | null
  reason: PromotionDeliveryReason | null
  /** What the 15-day rule counts: the scheduled time or a reviewer's retry, then when the bot was asked, once posted. */
  postAt: string
  nextAttemptAt: string
  notAfter: string
  updatedAt: string
}

/** What one attempt came to. `offline`: no bot was asked. */
export type DeliveryOutcome =
  | PostPromotionAnswer
  | { status: "offline" }
  | { status: "refused"; reason: "association_inactive" }

/** A group the job has marked as `sending`, before it asks the bot. */
export type ClaimedDelivery = {
  promotionId: string
  telegramId: number
  sendId: string
  content: PromotionContent
  notAfter: string
  associationActive: boolean
}

/** The message as posted: the link on its own line. */
export const deliveredText = ({ text, link }: Pick<PromotionContent, "text" | "link">) =>
  link ? `${text}\n${link}` : text
export const fitsTelegram = (c: Pick<PromotionContent, "text" | "link" | "poster">) =>
  deliveredText(c).length <= (c.poster ? PROMOTION_CAPTION_MAX : PROMOTION_TEXT_MAX)

const plus = (at: string, ms: number) => new Date(Date.parse(at) + ms).toISOString()

/** Posted from `at`, for an hour or until the promotion's deadline, whichever comes first. */
const window = (at: string, deadlineAt: string | null) => {
  const end = Date.parse(at) + DELIVERY_WINDOW_MS
  return {
    postAt: plus(at, 0),
    nextAttemptAt: plus(at, 0),
    notAfter: new Date(deadlineAt ? Math.min(end, Date.parse(deadlineAt)) : end).toISOString(),
  }
}
export const pendingDelivery = (
  telegramId: number,
  at: string,
  deadlineAt: string | null,
  now: string
): StoredDelivery => ({
  telegramId,
  state: "pending",
  attempts: 0,
  sendId: null,
  askedAt: null,
  messageId: null,
  link: null,
  reason: null,
  ...window(at, deadlineAt),
  updatedAt: now,
})

const HAS_OR_MAY_HAVE: PromotionDeliveryState[] = ["sending", "sent", "unknown"]
/** Whether the message is, or may be, in the group. */
export const mayBePosted = (d: Pick<StoredDelivery, "state">) => HAS_OR_MAY_HAVE.includes(d.state)
export const deliveryStarted = (p: { deliveries: readonly StoredDelivery[] }) => p.deliveries.some(mayBePosted)
export const inDoubt = (d: Pick<StoredDelivery, "state">) => d.state === "sending" || d.state === "unknown"

const change = (d: StoredDelivery, now: string, to: Partial<StoredDelivery>) => Object.assign(d, to, { updatedAt: now })
export function cancelPending(p: { deliveries: StoredDelivery[] }, now: string) {
  for (const d of p.deliveries) if (d.state === "pending") change(d, now, { state: "failed", reason: "cancelled" })
}
/** Another attempt from now. Its row keeps the last ID, so that a late answer still counts. */
export const retryDelivery = (d: StoredDelivery, deadlineAt: string | null, now: string) =>
  change(d, now, { state: "pending", reason: null, ...window(now, deadlineAt) })
export const settleDelivery = (d: StoredDelivery, now: string, posted: boolean, link: string | null) =>
  change(d, now, posted ? { state: "sent", reason: null, link } : { state: "failed", reason: "not_posted" })
export const claimDelivery = (d: StoredDelivery, now: string, sendId: string) =>
  change(d, now, { state: "sending", reason: null, sendId, askedAt: now, attempts: d.attempts + 1 })

/** The message is, or may be, there since the bot was asked: up to an hour after the time planned. */
const askedTime = (d: StoredDelivery) => ({ postAt: d.askedAt ?? d.postAt })

/**
 * Applies the answer to the attempt `sendId`; false when it no longer counts. A message that is in the group counts even
 * after a reviewer said it was not, asked for another attempt that has not started, or published the promotion.
 */
export function applyOutcome(
  d: StoredDelivery,
  outcome: DeliveryOutcome,
  now: string,
  promotion: PromotionStatus
): boolean {
  const open = promotion === "scheduled"
  const late = (open || promotion === "published") && outcome.status === "sent" && d.state !== "sent"
  if (!inDoubt(d) && !late) return false
  if (outcome.status === "sent") {
    const { messageId, link } = outcome
    change(d, now, { state: "sent", reason: null, messageId, link, ...askedTime(d) })
    return true
  }
  if (outcome.status === "unknown") {
    change(d, now, { state: "unknown", reason: "no_answer", ...askedTime(d) })
    return true
  }
  // Nothing was posted: only these two are tried again without anyone asking.
  if (outcome.status === "offline")
    change(d, now, { state: "pending", reason: "offline", attempts: d.attempts - 1, nextAttemptAt: now })
  else if (outcome.reason === "rate_limited")
    change(d, now, { state: "pending", reason: "rate_limited", nextAttemptAt: plus(now, RATE_LIMIT_PAUSE_MS) })
  else change(d, now, { state: "failed", reason: outcome.reason })
  if (!open && d.state === "pending") change(d, now, { state: "failed", reason: "cancelled" })
  return true
}

/** Closes what no longer has a time or an answer to wait for; false when there is none. */
export function expireDeliveries(p: { deliveries: StoredDelivery[] }, now: string): boolean {
  let changed = false
  for (const d of p.deliveries) {
    if (d.state === "pending" && d.notAfter <= now) change(d, now, { state: "failed", reason: "late" })
    else if (d.state === "sending" && d.askedAt && plus(d.askedAt, ANSWER_LOST_MS) <= now)
      change(d, now, { state: "unknown", reason: "no_answer", ...askedTime(d) })
    else continue
    changed = true
  }
  return changed
}

const STRENGTH: PromotionDeliveryState[] = ["failed", "pending", "unknown", "sending", "sent"]
/**
 * The group `from` is now `to`. Of two rows for one group, the one that says most about a message there stays. Two in
 * doubt stay so whatever either attempt answers, as the other may still have posted: a reviewer looks in the group.
 */
export function moveDelivery(deliveries: readonly StoredDelivery[], from: number, to: number): StoredDelivery[] {
  const moved = new Map<number, StoredDelivery>()
  for (const d of deliveries) {
    const row = d.telegramId === from ? { ...d, telegramId: to } : d
    const other = moved.get(row.telegramId)
    if (other && inDoubt(other) && inDoubt(row)) {
      const last = (other.askedAt ?? "") > (row.askedAt ?? "") ? other : row
      moved.set(row.telegramId, { ...last, ...askedTime(last), state: "unknown", reason: "no_answer", sendId: null })
    } else if (!other || STRENGTH.indexOf(row.state) > STRENGTH.indexOf(other.state)) moved.set(row.telegramId, row)
  }
  return [...moved.values()]
}

const answerSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("sent"),
    messageId: z.number().int(),
    // One the portal cannot show does not make the message less posted.
    link: httpUrl
      .refine((url) => URL.canParse(url) && new URL(url).hostname === "t.me")
      .nullable()
      .catch(null),
  }),
  z.object({
    status: z.literal("refused"),
    reason: z.enum(["not_in_group", "no_rights", "rate_limited", "late", "invalid"]),
    retryable: z.boolean(),
  }),
  z.object({ status: z.literal("unknown") }),
  z.object({ status: z.literal("offline") }),
])

export type PromotionDeliveryDependencies = {
  /** `association-promotions-bot`, from the database. */
  isOnNow(): Promise<boolean>
  bot: { postPromotion(data: PostPromotion): Promise<unknown> }
  /** The promotions with a group that `expireDeliveries` would close. */
  expired(now: Date): Promise<string[]>
  expire(promotionId: string): Promise<void>
  /** Marks the first group due as `sending`, committed: no other process, now or later, takes it for this attempt. */
  claim(now: Date, sendId: string): Promise<ClaimedDelivery | null>
  /** False when the answer no longer counts. */
  record(claim: ClaimedDelivery, outcome: DeliveryOutcome): Promise<boolean>
  log: Pick<typeof logger, "error" | "warn">
  /** Before another try to save an answer. */
  pause?: () => Promise<void>
}

/**
 * One run of the job, every minute (`src/cron.ts`). Two may overlap, in one process or two: each group is claimed first,
 * and asked for once. The switch is read again before each group, so turning it off stops a promotion halfway.
 */
export async function deliverPromotions(deps: PromotionDeliveryDependencies, signal?: AbortSignal): Promise<void> {
  // Also with the switch off, or reviewers would never see what was left.
  for (const id of await deps.expired(new Date()))
    await deps
      .expire(id)
      .catch((err: unknown) => deps.log.error({ err, promotionId: id }, "[PROMOTIONS] expiry failed"))

  while (!signal?.aborted && (await deps.isOnNow())) {
    if (signal?.aborted) return
    const claim = await deps.claim(new Date(), randomUUID())
    if (!claim) return
    // Stopping since the claim: nobody was asked, so the group is free for the next process.
    const outcome: DeliveryOutcome = signal?.aborted ? { status: "offline" } : await ask(deps, claim)
    await save(deps, claim, outcome)
    // Every other group would find the same: they wait for the next run.
    if (outcome.status === "offline") return
  }
}

async function ask(deps: PromotionDeliveryDependencies, claim: ClaimedDelivery): Promise<DeliveryOutcome> {
  if (!claim.associationActive) return { status: "refused", reason: "association_inactive" }
  const { sendId, telegramId: chatId, content, notAfter } = claim
  try {
    const answer = answerSchema.safeParse(
      await deps.bot.postPromotion({
        sendId,
        chatId,
        text: deliveredText(content),
        posterUrl: content.poster,
        notAfter,
      })
    )
    if (answer.success) return answer.data
    deps.log.error({ sendId, chatId, err: answer.error }, "[PROMOTIONS] the bot's answer is not valid")
  } catch (err) {
    deps.log.error({ sendId, chatId, err }, "[PROMOTIONS] the bot could not be asked")
  }
  return { status: "unknown" }
}

/** An answer that cannot be saved leaves the group `sending`, then `unknown`: never free for another attempt. */
async function save(deps: PromotionDeliveryDependencies, claim: ClaimedDelivery, outcome: DeliveryOutcome) {
  const pause = deps.pause ?? (() => new Promise<void>((done) => setTimeout(done, 1_000)))
  const { sendId, telegramId: chatId, promotionId } = claim
  for (let tries = 1; ; tries++)
    try {
      const counted = await deps.record(claim, outcome)
      if (!counted)
        deps.log.warn({ sendId, chatId, promotionId, outcome: outcome.status }, "[PROMOTIONS] late answer ignored")
      return
    } catch (err) {
      deps.log.error({ err, sendId, chatId, promotionId, outcome: outcome.status }, "[PROMOTIONS] answer not saved")
      if (tries === 3) return
      await pause()
    }
}
