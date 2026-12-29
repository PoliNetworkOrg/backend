import assert from "node:assert/strict"
import * as parser from "@socket.io/devalue-parser"
import { io, type Socket } from "socket.io-client"

// The socket server logs through the backend's env: give it the minimum.
Object.assign(process.env, {
  ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  DB_HOST: "localhost",
  DB_USER: "x",
  DB_PASS: "x",
  LOG_LEVEL: "fatal",
})
const { engine, WebSocketServer } = await import("@/websocket")
const { registerTelegram, telegram, telegramBot } = await import("@/websocket/registry")

/**
 * The registry the TG routers and regulations reach the bot through, over the real Socket.IO server, with clients
 * acting as the bot. Token "short" expires in 400 ms; "bad" is refused.
 */
const actor = { sub: null, telegramId: null, displayName: "test" }
const checked: string[] = []
const sockets: Socket[] = []
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

const wss = new WebSocketServer({
  authenticate: async (token) =>
    token === "bad"
      ? { kind: "rejected", reason: "Only the Telegram bot may connect" }
      : { kind: "token", client: "bot", expiresAt: Date.now() + (token === "short" ? 400 : 60_000) },
  dashboards: { authenticate: async () => ({ kind: "rejected", reason: "Not in this test" }), can: () => false },
  postPromotionTimeoutMs: 500,
})
const server = Bun.serve({ port: 0, ...engine.handler(), fetch: (req, srv) => engine.handleRequest(req, srv) })

/** A bot connection that acks `leaveChat` with true and records it under `name`. */
async function bot(name: string, token: string, calls: string[]) {
  const socket = io(`http://127.0.0.1:${server.port}`, {
    parser,
    auth: { token },
    transports: ["websocket"],
    path: "/ws",
    reconnection: false,
  })
  sockets.push(socket)
  socket.on("leaveChat", (_data, cb) => {
    calls.push(name)
    cb(true)
  })
  await new Promise<void>((done, fail) => {
    socket.on("connect", () => done())
    socket.on("connect_error", (error) => fail(error))
    setTimeout(() => fail(new Error("no connection")), 5000)
  })
  return socket
}

const until = async (condition: () => boolean, what: string) => {
  for (let waited = 0; !condition(); waited += 20) {
    if (waited > 5000) throw new Error(`timed out waiting for ${what}`)
    await sleep(20)
  }
}

try {
  // Nothing registered: the server is not running (tests, collab/regulations entry points, shutdown).
  assert.equal(await telegramBot.leaveChat({ chatId: 1, performer: actor }), false)
  assert.equal(await telegramBot.logGrantInterrupt({ userId: 1, actor }), false)
  assert.throws(() => telegram(), /non è attivo/)
  await assert.rejects(telegramBot.postRegulation({} as never), /non è attivo/)
  const press = { itemId: "item-1", action: "ban" as const, actor }
  assert.equal((await telegramBot.pressModerationButton(press)).status, "offline")
  const post = {
    sendId: "0b6ff6d5-3f0e-4a86-9d0c-0c1b9f3a7f11",
    chatId: -1001,
    text: "Vieni",
    posterUrl: null,
    notAfter: "2026-11-02T10:00:00.000Z",
  }
  assert.deepEqual(await telegramBot.postPromotion(post), { status: "offline" })
  checked.push("without a registered server the best-effort commands return false and postRegulation throws")

  const unregister = registerTelegram(wss)
  assert.equal(telegram(), wss)
  assert.equal(await telegramBot.leaveChat({ chatId: 1, performer: actor }), false)
  await assert.rejects(telegramBot.postRegulation({} as never), /non è connesso/)
  assert.equal((await telegramBot.pressModerationButton(press)).status, "offline")
  assert.deepEqual(await telegramBot.postPromotion(post), { status: "offline" })
  checked.push("with the server registered and no bot connected the commands fail as before")

  const calls: string[] = []
  const first = await bot("first", "t", calls)
  await sleep(5)
  await bot("second", "t", calls)
  assert.equal(await telegramBot.leaveChat({ chatId: 1, performer: actor }), true)
  assert.deepEqual(calls, ["second"])
  checked.push("with two bot connections the newest gets the command")

  // Dates in the answer's item cross the socket as dates.
  const at = new Date(1_700_000_000_000)
  for (const socket of sockets)
    socket.on("pressModerationButton", (data, cb) =>
      cb({ status: "done", message: data.action, item: { id: data.itemId, openedAt: at } })
    )
  assert.deepEqual(await telegramBot.pressModerationButton(press), {
    status: "done",
    message: "ban",
    item: { id: "item-1", openedAt: at },
  })
  checked.push("a moderation button gets the bot's answer")

  const posts: unknown[] = []
  for (const socket of sockets)
    socket.on("postPromotion", (data, cb) => {
      posts.push(data)
      cb({ status: "sent", messageId: 5, link: null })
    })
  assert.deepEqual(await telegramBot.postPromotion(post), { status: "sent", messageId: 5, link: null })
  assert.deepEqual(posts, [post])
  // A bot that disconnects without an answer may have posted: in doubt, not offline.
  const silent = await bot("silent", "t", calls)
  silent.on("postPromotion", () => silent.close())
  assert.deepEqual(await telegramBot.postPromotion(post), { status: "unknown" })
  assert.equal(posts.length, 1)
  checked.push("a promotion gets the bot's answer, or is in doubt without one")

  first.close()
  await sleep(50)
  assert.equal(await telegramBot.leaveChat({ chatId: 1, performer: actor }), true)
  assert.deepEqual(calls, ["second", "second"])
  const third = await bot("third", "t", calls)
  assert.equal(await telegramBot.leaveChat({ chatId: 1, performer: actor }), true)
  assert.deepEqual(calls, ["second", "second", "third"])
  checked.push("a reconnecting bot takes over from the older connection")

  // `connectedAt` has millisecond precision and a tie keeps the older socket: connect "short" in a later millisecond.
  await sleep(5)
  const short = await bot("short", "short", calls)
  let cut = false
  short.on("disconnect", () => {
    cut = true
  })
  assert.equal(await telegramBot.leaveChat({ chatId: 1, performer: actor }), true)
  assert.equal(calls.at(-1), "short")
  await until(() => cut, "the expired connection to be cut")
  assert.equal(await telegramBot.leaveChat({ chatId: 1, performer: actor }), true)
  assert.equal(calls.at(-1), "third")
  checked.push("a connection is cut when its token expires and the next newest takes over")

  await assert.rejects(bot("bad", "bad", calls), /Unauthorized/)
  checked.push("a connection with a refused token is rejected")

  const stale = registerTelegram(wss)
  const other = { ...wss, leaveChat: async () => true } as unknown as typeof wss
  const unregisterOther = registerTelegram(other)
  stale()
  assert.equal(telegram(), other)
  unregisterOther()
  unregister()
  assert.throws(() => telegram(), /non è attivo/)
  third.close()
  assert.equal(await telegramBot.leaveChat({ chatId: 1, performer: actor }), false)
  checked.push("unregistering clears only the registration it made")

  console.log(JSON.stringify({ checked }))
} finally {
  for (const socket of sockets) socket.close()
  await wss.close()
  server.stop(true)
}
