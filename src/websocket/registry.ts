import type { ActAnswer } from "@/moderation/contract"
import type { PostPromotion, PostPromotionAnswer, PostRegulation, PressModerationButton, SocketActor } from "./telegram"

/**
 * The bot's socket server, registered by `server.ts` while it runs, for modules that would otherwise import the server
 * entrypoint (routers, regulations). Only the commands they use.
 */
export type TelegramCommands = {
  /** False when no bot is connected or it did not confirm. */
  leaveChat(data: { chatId: number; performer: SocketActor }): Promise<boolean>
  logGrantCreate(data: {
    userId: number
    actor: SocketActor
    validSince: Date
    validUntil: Date
    reason?: string
  }): Promise<boolean>
  logGrantInterrupt(data: { userId: number; actor: SocketActor }): Promise<boolean>
  /** Throws with the reason when the bot does not post it. */
  postRegulation(data: PostRegulation): Promise<{ messageIds: number[] }>
  pressModerationButton(data: PressModerationButton): Promise<PressAnswer>
  /** `offline`: no bot was asked. One that did not answer in time may have posted, so it is `unknown`. */
  postPromotion(data: PostPromotion): Promise<PostPromotionAnswer | { status: "offline" }>
}

/** The bot's answer, or why there is none: `offline`, nothing was asked; `timeout`, it may still act. */
export type PressAnswer = ActAnswer | { status: "offline" | "timeout"; message: null; item: null }

export const OFFLINE: PressAnswer = { status: "offline", message: null, item: null }

const NOT_ACTIVE = "Il canale con il bot Telegram non è attivo"
let server: TelegramCommands | null = null

/** Registers the running socket server. Returns the function that unregisters it, at shutdown. */
export function registerTelegram(commands: TelegramCommands): () => void {
  server = commands
  return () => {
    if (server === commands) server = null
  }
}

/** The running socket server; throws when there is none (regulations records the reason and retries). */
export function telegram(): TelegramCommands {
  if (!server) throw new Error(NOT_ACTIVE)
  return server
}

/**
 * The bot, for best-effort commands: without a running socket server they fail as they do when no bot is connected
 * (false, `offline`, or the reason for `postRegulation`).
 */
export const telegramBot: TelegramCommands = {
  leaveChat: async (data) => (server ? server.leaveChat(data) : false),
  logGrantCreate: async (data) => (server ? server.logGrantCreate(data) : false),
  logGrantInterrupt: async (data) => (server ? server.logGrantInterrupt(data) : false),
  postRegulation: async (data) => telegram().postRegulation(data),
  pressModerationButton: async (data) => (server ? server.pressModerationButton(data) : OFFLINE),
  postPromotion: async (data) => (server ? server.postPromotion(data) : { status: "offline" }),
}
