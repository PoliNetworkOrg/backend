import { Server as Engine } from "@socket.io/bun-engine"
import * as parser from "@socket.io/devalue-parser"
import { type Socket, Server as SocketIOServer } from "socket.io"
import type { SocketAuth } from "@/idp/socket-auth"
import { logger } from "@/logger"
import { OFFLINE, type PressAnswer } from "./registry"
import type * as Telegram from "./telegram"

type ClientToServerEvents = Telegram.ToServer
type ServerToClientEvents = Telegram.ToClient

export interface SocketData {
  connectedAt: Date
}

type ServerSocket = Socket<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>

export type WebSocketServerOptions = {
  /** Checks the handshake's `auth.token`; only the Telegram bot's token is accepted (RFC v3 §8.3). */
  authenticate: (token: unknown) => Promise<SocketAuth>
}

/** A missing acknowledgement must not hang the request that triggered the emit. */
const ACK_TIMEOUT_MS = 10_000
/** A press waits for the other actions on the same person, and a network ban for its queue. */
const PRESS_TIMEOUT_MS = 30_000

export const engine = new Engine()

export class WebSocketServer {
  private io: SocketIOServer<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>

  constructor(options: WebSocketServerOptions) {
    this.io = new SocketIOServer({ parser })
    this.io.bind(engine)

    this.io.use((socket, next) => {
      options.authenticate(socket.handshake.auth?.token).then(
        (auth) => {
          if (auth.kind === "rejected") {
            logger.warn({ reason: auth.reason }, "[WS] socket rejected")
            return next(new Error("Unauthorized"))
          }
          // The bot reconnects with a fresh token.
          const timer = setTimeout(() => socket.disconnect(true), Math.max(0, auth.expiresAt - Date.now()))
          socket.on("disconnect", () => clearTimeout(timer))
          next()
        },
        (error: unknown) => {
          logger.error({ error }, "[WS] socket authentication failed")
          next(new Error("Unauthorized"))
        }
      )
    })

    this.io.on("connection", (s) => {
      s.data.connectedAt = new Date()
      logger.info("[WS] Telegram socket connected with a token")
    })
  }

  close(): Promise<Error | null> {
    return new Promise((res) => {
      this.io.close((err) => res(err ?? null))
    })
  }

  /**
   * The bot's socket. While the bot reconnects with a fresh token, the newest connection is the one
   * that will not be cut at `exp`.
   */
  private telegramSocket(action: string): ServerSocket | null {
    let socket: ServerSocket | null = null
    for (const candidate of this.io.of("/").sockets.values())
      if (!socket || candidate.data.connectedAt > socket.data.connectedAt) socket = candidate
    if (!socket) logger.error(`[WS] There is no bot websocket connected, cannot perform ${action}`)
    return socket
  }

  async ban(userId: number, chatId: number, durationInSeconds?: number): Promise<boolean> {
    const tgSocket = this.telegramSocket("ban_all")
    if (!tgSocket) return false

    return new Promise((res) => {
      tgSocket.timeout(ACK_TIMEOUT_MS).emit("ban", { userId, chatId, durationInSeconds }, (timeout, err) => {
        if (timeout || err) {
          logger.error({ err: timeout ?? err }, "[WS] Error occured while executing ban_all in telegram bot")
          res(false)
        } else {
          logger.info("[WS] CALLBACK OK")
          res(true)
        }
      })
    })
  }

  async logGrantCreate(data: Parameters<ServerToClientEvents["logGrantCreate"]>[0]): Promise<boolean> {
    const tgSocket = this.telegramSocket("logGrantCreate")
    if (!tgSocket) return false

    return new Promise((res) => {
      tgSocket.timeout(ACK_TIMEOUT_MS).emit("logGrantCreate", data, (timeout, err) => {
        if (timeout || err) {
          logger.error({ err: timeout ?? err }, "[WS] Error occured while logging in telegram bot")
          res(false)
        } else {
          res(true)
        }
      })
    })
  }

  async logGrantInterrupt(data: Parameters<ServerToClientEvents["logGrantInterrupt"]>[0]): Promise<boolean> {
    const tgSocket = this.telegramSocket("logGrantInterrupt")
    if (!tgSocket) return false

    return new Promise((res) => {
      tgSocket.timeout(ACK_TIMEOUT_MS).emit("logGrantInterrupt", data, (timeout, err) => {
        if (timeout || err) {
          logger.error({ err: timeout ?? err }, "[WS] Error occured while logging in telegram bot")
          res(false)
        } else {
          res(true)
        }
      })
    })
  }

  /** Posts a regulation to the Soci group; throws with the bot's reason, so the caller records and retries it. */
  async postRegulation(data: Parameters<ServerToClientEvents["postRegulation"]>[0]): Promise<{ messageIds: number[] }> {
    const tgSocket = this.telegramSocket("postRegulation")
    if (!tgSocket) throw new Error("Il bot Telegram non è connesso")
    return new Promise((res, rej) => {
      // Uploading two PDFs can take a while.
      tgSocket.timeout(60_000).emit("postRegulation", data, (timeout, err, result) => {
        if (timeout) rej(new Error("Il bot Telegram non ha risposto"))
        else if (err) rej(new Error(err))
        else res(result ?? { messageIds: [] })
      })
    })
  }

  async leaveChat(data: Parameters<ServerToClientEvents["leaveChat"]>[0]): Promise<boolean> {
    const tgSocket = this.telegramSocket("leaveChat")
    if (!tgSocket) return false

    return new Promise<boolean>((res) => {
      tgSocket.timeout(ACK_TIMEOUT_MS).emit("leaveChat", data, (timeout, ok) => {
        if (timeout || !ok) {
          logger.error({ chatId: data.chatId, err: timeout }, "[WS] Cannot leave the chat")
          res(false)
        } else {
          res(true)
        }
      })
    })
  }

  async pressModerationButton(
    data: Parameters<ServerToClientEvents["pressModerationButton"]>[0]
  ): Promise<PressAnswer> {
    const tgSocket = this.telegramSocket("pressModerationButton")
    if (!tgSocket) return OFFLINE

    return new Promise((res) => {
      tgSocket.timeout(PRESS_TIMEOUT_MS).emit("pressModerationButton", data, (timeout, answer) => {
        if (timeout) {
          logger.error({ err: timeout, itemId: data.itemId }, "[WS] No answer to a moderation button")
          res({ status: "timeout", message: null, item: null })
        } else {
          res(answer)
        }
      })
    })
  }
}
