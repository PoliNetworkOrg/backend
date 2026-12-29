import { Server as Engine } from "@socket.io/bun-engine"
import * as parser from "@socket.io/devalue-parser"
import { type Namespace, type Socket, Server as SocketIOServer } from "socket.io"
import { DASHBOARD_NAMESPACE } from "@/constants"
import type { DashboardAuth, SocketAuth } from "@/idp/socket-auth"
import { logger } from "@/logger"
import type { FromDashboard, LiveTopic, ToDashboard } from "./dashboard"
import { TOPIC_PERMISSIONS } from "./live"
import { OFFLINE, type PressAnswer } from "./registry"
import type * as Telegram from "./telegram"

type ClientToServerEvents = Telegram.ToServer
type ServerToClientEvents = Telegram.ToClient

export interface SocketData {
  connectedAt: Date
}

type ServerSocket = Socket<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>

type DashboardUser = Extract<DashboardAuth, { kind: "token" }>["actor"]
type Dashboards = Namespace<FromDashboard, ToDashboard, Record<string, never>, { user: DashboardUser }>

export type WebSocketServerOptions = {
  /** Checks the handshake's `auth.token`; only the Telegram bot's token is accepted (RFC v3 §8.3). */
  authenticate: (token: unknown) => Promise<SocketAuth>
  /** The live updates' namespace: the dashboard's server connects once per open dashboard, as its user. */
  dashboards: {
    authenticate: (token: unknown) => Promise<DashboardAuth>
    /** Whether the user holds the permission now: it can change while they are connected. */
    can: (user: DashboardUser, permission: string) => boolean
  }
  /** How long to wait for the bot to post a promotion. Tests shorten it. */
  postPromotionTimeoutMs?: number
}

/** A missing acknowledgement must not hang the request that triggered the emit. */
const ACK_TIMEOUT_MS = 10_000
/** A press waits for the other actions on the same person, and a network ban for its queue. */
const PRESS_TIMEOUT_MS = 30_000
/** The bot keeps its wait under 45 seconds: past this it is gone, and may have posted. */
const POST_PROMOTION_TIMEOUT_MS = 60_000

export const engine = new Engine()

/** Cuts the connection when its token expires. */
function disconnectAt(socket: Pick<Socket, "disconnect" | "on">, expiresAt: number) {
  const timer = setTimeout(() => socket.disconnect(true), Math.max(0, expiresAt - Date.now()))
  socket.on("disconnect", () => clearTimeout(timer))
}

export class WebSocketServer {
  private io: SocketIOServer<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>
  private dashboards: Dashboards

  constructor(private options: WebSocketServerOptions) {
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
          disconnectAt(socket, auth.expiresAt)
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

    // `of` types every namespace with the server's own events, which are the bot's.
    this.dashboards = this.io.of(DASHBOARD_NAMESPACE) as unknown as Dashboards
    this.dashboards.use((socket, next) => {
      options.dashboards.authenticate(socket.handshake.auth?.token).then(
        (auth) => {
          if (auth.kind === "rejected") {
            logger.warn({ reason: auth.reason }, "[WS] dashboard socket rejected")
            return next(new Error("Unauthorized"))
          }
          socket.data.user = auth.actor
          // The dashboard's server reconnects with a fresh token.
          disconnectAt(socket, auth.expiresAt)
          next()
        },
        (error: unknown) => {
          logger.error({ error }, "[WS] dashboard socket authentication failed")
          next(new Error("Unauthorized"))
        }
      )
    })
  }

  close(): Promise<Error | null> {
    return new Promise((res) => {
      this.io.close((err) => res(err ?? null))
    })
  }

  /** Tells the connected dashboards whose user may read `topic` that it changed. */
  announce(topic: LiveTopic): void {
    const { can } = this.options.dashboards
    for (const socket of this.dashboards.sockets.values())
      if (TOPIC_PERMISSIONS[topic].some((permission) => can(socket.data.user, permission)))
        socket.emit("changed", topic)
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

  async postPromotion(data: Telegram.PostPromotion): Promise<Telegram.PostPromotionAnswer | { status: "offline" }> {
    const tgSocket = this.telegramSocket("postPromotion")
    if (!tgSocket) return { status: "offline" }

    return new Promise((res) => {
      tgSocket
        .timeout(this.options.postPromotionTimeoutMs ?? POST_PROMOTION_TIMEOUT_MS)
        .emit("postPromotion", data, (timeout, answer) => {
          if (timeout) {
            logger.error({ err: timeout, sendId: data.sendId, chatId: data.chatId }, "[WS] No answer to a promotion")
            res({ status: "unknown" })
          } else {
            res(answer)
          }
        })
    })
  }
}
