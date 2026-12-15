import type { PostRegulation, SocketActor } from "./telegram"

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
}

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
 * (false, or the reason for `postRegulation`).
 */
export const telegramBot: TelegramCommands = {
  leaveChat: async (data) => (server ? server.leaveChat(data) : false),
  logGrantCreate: async (data) => (server ? server.logGrantCreate(data) : false),
  logGrantInterrupt: async (data) => (server ? server.logGrantInterrupt(data) : false),
  postRegulation: async (data) => telegram().postRegulation(data),
}
