import { z } from "zod"

/**
 * What the bot asks moderators to decide on, as the dashboard shows it: the cards of the log group's action-required
 * and grants topics. The bot owns each item and sends its whole state on every change (`tg.moderation.sync`).
 */
export const ITEM_KINDS = ["report", "campaign_review", "granted_message"] as const
export type ItemKind = (typeof ITEM_KINDS)[number]

/** The buttons of each card. */
export const ITEM_ACTIONS = {
  report: ["ignore", "delete", "kick", "ban", "ban_all"],
  campaign_review: ["confirm", "release"],
  granted_message: ["delete", "interrupt"],
} as const satisfies Record<ItemKind, readonly string[]>
const ACTIONS = ["ignore", "delete", "kick", "ban", "ban_all", "confirm", "release", "interrupt"] as const
export const itemActionSchema = z.enum(ACTIONS)
export type ItemAction = z.infer<typeof itemActionSchema>

/** Who sees the items: whoever may take one of their actions. */
export const VIEWER_PERMISSIONS = ["tg:moderate", "tg:moderate:global", "tg:messages:delete", "tg:grants:manage"]

/** How an item ended. An item nobody decided on in time has no outcome: it expires. */
export const ITEM_OUTCOMES = [
  "ignored",
  "deleted",
  "kicked",
  "banned",
  /** Kicking found the person banned already: the ban stays. */
  "already_banned",
  "ban_all",
  "confirmed",
  "released",
  /** A newer review of the same person in the same group took its place. */
  "superseded",
  /** Every action of the card was taken, or it was decided in a way the bot no longer knows. */
  "handled",
] as const
export type ItemOutcome = (typeof ITEM_OUTCOMES)[number]

const telegramId = z.int().max(Number.MAX_SAFE_INTEGER).min(Number.MIN_SAFE_INTEGER)
const userId = telegramId.positive()
const telegramUrl = z.url({ protocol: /^https$/, hostname: /^t\.me$/ }).max(256)

const personSchema = z.object({
  id: userId,
  name: z.string().max(256),
  username: z.string().max(64).nullable(),
})

/** As long as a Telegram message can be. */
export const MAX_MESSAGE_LENGTH = 4096

const languageNames = new Intl.DisplayNames("en", { type: "language" })

/** The bot and the dashboard name a language this way, and it throws on what is not a tag. */
function hasName(tag: string): boolean {
  try {
    return languageNames.of(tag) !== undefined
  } catch {
    return false
  }
}

/** A message in English; `from` is the language it was in, as a BCP 47 tag such as "fr" or "zh-Hans". */
export const translationSchema = z.object({
  text: z.string().max(MAX_MESSAGE_LENGTH),
  from: z.string().max(35).refine(hasName, "Not a language tag"),
})
export type Translation = z.infer<typeof translationSchema>

export const itemMessageSchema = z.object({
  /** The text or the caption; null for a message without one. */
  text: z.string().max(MAX_MESSAGE_LENGTH).nullable(),
  /** What `tg.moderation.translate` answered; null when it needs no translation or has none. */
  translation: translationSchema.nullable().default(null),
  /** What it carries besides the text, e.g. "photo"; the dashboard links to Telegram to see it. */
  media: z.string().max(32).nullable(),
  sentAt: z.date(),
  url: telegramUrl.nullable(),
})

export const itemReviewSchema = z.object({
  source: z.enum(["join_request", "member_join", "message"]),
  suspicion: z.enum(["high", "medium", "low"]),
  /** Why the filter flagged it and what the text says, in the sentences of the bot's card. */
  reasons: z.array(z.string().max(500)).max(40),
  topics: z.array(z.string().max(300)).max(20),
  hiddenLinks: z.array(z.string().max(2048)).max(20),
  /** The text before an edit turned it into this one; `originalText` is null when the bot no longer has it. */
  edit: z
    .object({ originalText: z.string().max(4096).nullable(), secondsAfterPost: z.number().nonnegative() })
    .nullable(),
  /** False when Telegram refused to delete the message: a moderator has to. Null without a message. */
  messageDeleted: z.boolean().nullable(),
  attempts: z.int().positive(),
  firstAttemptAt: z.date().nullable(),
  mutedUntil: z.date().nullable(),
  joinedAt: z.date().nullable(),
})

/** The fields of a snapshot, without the check across them: zod does not pick from a refined object. */
export const itemSnapshotFields = z.object({
  /** The bot's id of the item. */
  id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  kind: z.enum(ITEM_KINDS),
  /** Grows with every change: an older snapshot never replaces a newer one. */
  version: z.int().positive().max(2_147_483_647),
  openedAt: z.date(),
  /** When its buttons stop working. */
  expiresAt: z.date(),
  target: personSchema,
  chat: z.object({ id: telegramId, title: z.string().max(256) }),
  reporter: personSchema.nullable(),
  /** The card in the log group. */
  cardUrl: telegramUrl.nullable(),
  message: itemMessageSchema.nullable(),
  review: itemReviewSchema.nullable(),
  /** Actions already taken on a card that stays open (a granted message). */
  done: z.array(itemActionSchema).max(ACTIONS.length),
  resolution: z
    .object({
      outcome: z.enum(ITEM_OUTCOMES),
      at: z.date(),
      via: z.enum(["telegram", "dashboard"]),
      /** Null when the bot closed it itself. */
      by: z.object({ id: userId, name: z.string().max(256) }).nullable(),
    })
    .nullable(),
})

/** An item's whole state, sent by the bot each time it changes. */
export const itemSnapshotSchema = itemSnapshotFields.refine(
  (item) => (item.kind === "campaign_review") === (item.review !== null),
  {
    message: "Only a campaign review has review details, and it always does",
    path: ["review"],
  }
)
export type ItemSnapshot = z.infer<typeof itemSnapshotSchema>

/** A name is null when neither the item nor the bot's users have it any more. */
const namedSchema = z.object({ id: z.number(), name: z.string().nullable(), username: z.string().nullable() })

/** An item as a dashboard user sees it. */
export const itemViewSchema = z.object({
  id: z.string(),
  kind: z.enum(ITEM_KINDS),
  openedAt: z.date(),
  expiresAt: z.date(),
  target: namedSchema,
  chat: z.object({ id: z.number(), title: z.string().nullable() }),
  reporter: namedSchema.nullable(),
  cardUrl: z.string().nullable(),
  message: itemMessageSchema.nullable(),
  review: itemReviewSchema.nullable(),
  /** The message and the review are deleted some days after the item ended (README.md, "Telegram moderation"). */
  contentCleared: z.boolean(),
  done: z.array(itemActionSchema),
  /** Null while the item is open, and when it expired without a decision (`expiresAt` has passed). */
  resolution: z
    .object({
      outcome: z.enum(ITEM_OUTCOMES),
      at: z.date(),
      via: z.enum(["telegram", "dashboard"]),
      by: z.object({ id: z.number(), name: z.string().nullable() }).nullable(),
    })
    .nullable(),
  /** What this user may do now, from their permissions; empty once the item ended. */
  actions: z.array(itemActionSchema),
})
export type ItemView = z.infer<typeof itemViewSchema>

export const itemCursorSchema = z.object({ at: z.date(), id: z.string() })

/** The bot's answer to a button pressed from the dashboard; `item` is the item's state afterwards, when it has one. */
export type ActAnswer = {
  /**
   * - `done`: it took effect.
   * - `refused`: it did not, and `message` says why.
   * - `gone`: the bot no longer has the item.
   * - `unavailable`: the bot cannot read its state right now; nothing happened.
   */
  status: "done" | "refused" | "gone" | "unavailable"
  message: string | null
  item: ItemSnapshot | null
}

export const actResultSchema = z.object({
  /**
   * Null when the action took effect. Otherwise the bot's answer ({@link ActAnswer}), or:
   * - `ended`: the item had already ended.
   * - `offline`: no bot is connected; nothing happened.
   * - `timeout`: the bot did not answer in time; the action may still have run.
   */
  error: z.enum(["refused", "gone", "unavailable", "ended", "offline", "timeout"]).nullable(),
  /** The bot's own words, as its button would show them. */
  message: z.string().nullable(),
  item: itemViewSchema,
})

/** Why `act` refuses a call, as `error.data.reason`. */
export type ActReason = "telegram_not_linked"
