import assert from "node:assert/strict"
import * as parser from "@socket.io/devalue-parser"
import { io } from "socket.io-client"
import type { DashboardSocket, LiveTopic } from "@/websocket/dashboard"

// The socket server logs through the backend's env: give it the minimum.
Object.assign(process.env, {
  ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  DB_HOST: "localhost",
  DB_USER: "x",
  DB_PASS: "x",
  LOG_LEVEL: "fatal",
})
const { DASHBOARD_NAMESPACE, WS_PATH } = await import("@/constants")
const { engine, WebSocketServer } = await import("@/websocket")
const { announce, registerDashboards } = await import("@/websocket/live")
const { registerTelegram, telegramBot } = await import("@/websocket/registry")

/**
 * Live updates over the real Socket.IO server, with clients acting as the dashboard's server. A token is the user's
 * name, whose permissions are below; "short" expires in 400 ms and "bad" is refused.
 */
const permissions: Record<string, string[]> = {
  admin: ["admin:access"],
  moderator: ["admin:access", "tg:moderate"],
  board: ["admin:access", "tg:grants:manage", "tg:grants:read", "tg:audit:read", "web:reports:manage"],
  short: ["admin:access"],
}
const ALL: LiveTopic[] = ["tg.moderation", "tg.auditLog", "tg.groups", "tg.grants", "web.reports"]
const checked: string[] = []
const sockets: DashboardSocket[] = []
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

const wss = new WebSocketServer({
  authenticate: async () => ({ kind: "rejected", reason: "Not in this test" }),
  dashboards: {
    authenticate: async (token) =>
      typeof token !== "string" || token === "bad"
        ? { kind: "rejected", reason: "bad signature" }
        : {
            kind: "token",
            actor: { kind: "user", sub: token, client: "admin", telegramId: null },
            expiresAt: Date.now() + (token === "short" ? 400 : 60_000),
          },
    can: (user, permission) => permissions[user.sub]?.includes(permission) ?? false,
  },
})
const server = Bun.serve({ port: 0, ...engine.handler(), fetch: (req, srv) => engine.handleRequest(req, srv) })

/** A dashboard connected as `token`, and the topics it was told about, in order. */
async function dashboard(token: string) {
  const socket: DashboardSocket = io(`http://127.0.0.1:${server.port}${DASHBOARD_NAMESPACE}`, {
    parser,
    auth: { token },
    transports: ["websocket"],
    path: WS_PATH,
    reconnection: false,
    forceNew: true,
  })
  sockets.push(socket)
  const topics: LiveTopic[] = []
  socket.on("changed", (topic) => topics.push(topic))
  await new Promise<void>((done, fail) => {
    socket.on("connect", () => done())
    socket.on("connect_error", (error) => fail(error))
    setTimeout(() => fail(new Error("no connection")), 5000)
  })
  return { socket, topics }
}

const until = async (condition: () => boolean, what: string) => {
  for (let waited = 0; !condition(); waited += 20) {
    if (waited > 5000) throw new Error(`timed out waiting for ${what}`)
    await sleep(20)
  }
}

try {
  for (const topic of ALL) announce(topic)
  checked.push("without a running socket server an announcement does nothing")

  const unregister = registerDashboards((topic) => wss.announce(topic))
  for (const topic of ALL) announce(topic)
  checked.push("nor with no dashboard connected")

  const admin = await dashboard("admin")
  const moderator = await dashboard("moderator")
  const board = await dashboard("board")
  for (const topic of ALL) announce(topic)
  // The last topic the board receives comes after everything sent to the others.
  await until(() => board.topics.length === ALL.length, "the board's topics")
  await until(() => moderator.topics.length === 2, "the moderator's topics")
  assert.deepEqual(board.topics, ALL)
  assert.deepEqual(moderator.topics, ["tg.moderation", "tg.groups"])
  assert.deepEqual(admin.topics, ["tg.groups"])
  checked.push("each dashboard is told only about the topics its user may read")

  permissions.admin?.push("tg:audit:read")
  announce("tg.auditLog")
  await until(() => admin.topics.length === 2, "the new permission's topic")
  permissions.admin = []
  announce("tg.groups")
  await until(() => board.topics.length === ALL.length + 2, "the board's topics")
  assert.deepEqual(admin.topics, ["tg.groups", "tg.auditLog"])
  checked.push("a permission gained or lost counts from the next announcement")

  const unregisterBot = registerTelegram(wss)
  const performer = { sub: null, telegramId: null, displayName: "test" }
  assert.equal(await telegramBot.leaveChat({ chatId: 1, performer }), false)
  unregisterBot()
  checked.push("a connected dashboard is never taken for the bot")

  const short = await dashboard("short")
  let cut = false
  short.socket.on("disconnect", () => {
    cut = true
  })
  await until(() => cut, "the expired connection to be cut")
  assert.equal(board.socket.connected, true)
  checked.push("a connection is cut when its token expires")

  await assert.rejects(dashboard("bad"), /Unauthorized/)
  checked.push("a connection with a refused token is rejected")

  unregister()
  announce("tg.groups")
  await sleep(50)
  assert.equal(board.topics.length, ALL.length + 2)
  checked.push("after shutdown nothing is announced")

  console.log(JSON.stringify({ checked }))
} finally {
  for (const socket of sockets) socket.close()
  await wss.close()
  server.stop(true)
}
