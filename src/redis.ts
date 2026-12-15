import { createClient, SocketClosedUnexpectedlyError } from "redis"

import { env } from "@/env"
import { logger } from "@/logger"

const client = createClient({
  socket: {
    host: env.REDIS_HOST,
    port: env.REDIS_PORT,
    reconnectStrategy: (retries) => {
      const n = retries + 1
      logger.debug(`[REDIS] reconnect retry #${n}`)
      // Keep retrying after a storage outage instead of permanently closing.
      const jitter = Math.floor(Math.random() * 200)
      const delay = Math.min(2 ** retries * 50, 2000)
      return delay + jitter
    },
  },
  username: env.REDIS_USERNAME,
  password: env.REDIS_PASSWORD,
})

client.on("error", (err: object) => {
  if ("code" in err && err.code === "ECONNREFUSED") return
  else if (err instanceof SocketClosedUnexpectedlyError) logger.error("[REDIS] connection lost")
  else logger.error({ err }, "[REDIS] client error")
})
client.on("ready", () => {
  logger.info("[REDIS] client connected")
})
client.on("end", () => {
  logger.info("[REDIS] client disconnected")
})

let closing = false

/**
 * Starts connecting, retrying in the background as long as the process runs, and waits up to `waitMs` for the first
 * connection. Redis is optional: features that need it check `redis.isReady`. Called once at startup.
 */
export async function connectRedis({ waitMs }: { waitMs: number }): Promise<boolean> {
  if (client.isReady) return true
  if (!client.isOpen) {
    closing = false
    client.connect().catch(() => {
      if (!closing)
        logger.error("[REDIS] connection failed. Some functions may not work correctly. This should be addressed ASAP.")
    })
  }
  return new Promise((resolve) => {
    const done = (connected: boolean) => {
      clearTimeout(timer)
      client.off("ready", onReady)
      resolve(connected)
    }
    const onReady = () => done(true)
    const timer = setTimeout(() => done(client.isReady), waitMs)
    client.on("ready", onReady)
  })
}

/** Waits for pending commands when connected, and stops reconnecting otherwise. */
export async function closeRedis(): Promise<void> {
  if (!client.isOpen) return
  closing = true
  if (client.isReady) await client.close()
  else client.destroy()
}

export const redis = client
