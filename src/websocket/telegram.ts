import type { Socket } from "socket.io-client"
import type { BotLinkResult } from "@/groups/invite-links"
import type { ActAnswer, ItemAction } from "@/moderation/contract"

/** Who performed an action: the IdP subject when known, and a name for the log message. */
export type SocketActor = { sub: string | null; telegramId: string | null; displayName: string }

export type PostRegulation = {
  /** Soci group, from REGULATIONS_TELEGRAM_CHAT_ID. */
  chatId: number
  /** Forum topic (message_thread_id), from REGULATIONS_TELEGRAM_TOPIC_ID. */
  topicId: number | null
  /** Stable per notification and reused on retries (the backend's notification id): post at most once per key. */
  idempotencyKey: string
  /** Telegram HTML (parse_mode "HTML"), escaped, short enough for a caption. */
  text: string
  /** The fields behind `text`, for a bot that formats its own message. */
  regulation: {
    documentTitle: string
    draftTitle: string
    /** "Consiglio Direttivo", "Assemblea dei Soci", "Rettifica del Segretario", "Rettifica di X su delega del Segretario". */
    body: string
    /** `YYYY-MM-DD` */
    deliberaDate: string
    /** `YYYY-MM-DD`, 10 days from notification; null for a rettifica. */
    oppositionDeadline: string | null
    tag: string
    /** The dashboard's view of the changes, for people with dashboard access only; null when not configured. */
    dashboardUrl: string | null
  }
  /**
   * Base64 in the JSON payload: binary attachments (Uint8Array) don't reach the bot through this server's engine
   * (verified in tests/regulations-telegram.fixture.ts).
   */
  files: { filename: string; contentType: string; base64: string }[]
}

export type PressModerationButton = {
  /** The bot's id of the item, as it sent it in `tg.moderation.sync`. */
  itemId: string
  action: ItemAction
  /** Always with a Telegram ID: the bot acts as this moderator, after checking the button's permission again. */
  actor: SocketActor
}

export type RegenerateGroupLinks = {
  /** At most `MAX_REGENERATED_LINKS`, all different. */
  telegramIds: number[]
  performer: SocketActor
}

// the backend ask the telegram bot to do something
export interface ToClient {
  ban: (
    data: {
      chatId: number
      userId: number
      durationInSeconds?: number
    },
    cb: (error: string | null) => void
  ) => void

  logGrantCreate: (
    data: {
      userId: number
      actor: SocketActor
      validSince: Date
      validUntil: Date
      reason?: string
    },
    cb: (error: string | null) => void
  ) => void
  logGrantInterrupt: (
    data: {
      userId: number
      actor: SocketActor
    },
    cb: (error: string | null) => void
  ) => void
  /**
   * Posts a newly emanated regulation to the Soci group (regulations editor). `text` is Telegram HTML, already escaped;
   * `files` are the official PDF and the differences PDF, in that order. Ack with the posted message ids.
   */
  postRegulation: (data: PostRegulation, cb: (error: string | null, result?: { messageIds: number[] }) => void) => void
  leaveChat: (
    data: {
      chatId: number
      performer: SocketActor
    },
    cb: (ok: boolean) => void
  ) => void
  /**
   * Replaces the bot's invite link of each group, which revokes the old one (`tg.groups.regenerateLinks`). The bot saves
   * the new links with `tg.groups.create` before it answers, with a result for each group.
   */
  regenerateGroupLinks: (data: RegenerateGroupLinks, cb: (results: BotLinkResult[]) => void) => void
  /** Presses a button of one of the bot's moderation cards for a dashboard user (`tg.moderation.act`). */
  pressModerationButton: (data: PressModerationButton, cb: (answer: ActAnswer) => void) => void
}

// the telegram bot answers the backend
// biome-ignore lint/complexity/noBannedTypes: no events yet
export type ToServer = {}

export type TelegramSocket = Socket<ToClient, ToServer>
