import { type Actor, AuthKitError, parseAccessSnapshot, type VerifiedToken } from "@polinetwork/auth-kit"
import { describe, expect, it } from "vitest"
import { authenticateDashboard, authenticateSocket } from "@/idp/socket-auth"

const exp = 1_800_000_000
const botClientId = "registered-bot-client-7a83"

function token(overrides: Partial<VerifiedToken> = {}): VerifiedToken {
  return {
    kind: "service",
    clientId: botClientId,
    sub: botClientId,
    scopes: new Set(["backend:tg:events"]),
    claims: { exp },
    ...overrides,
  }
}

const verifier = (result: VerifiedToken | Error) => async () => {
  if (result instanceof Error) throw result
  return result
}

describe("authenticateSocket", () => {
  it("refuses a handshake without a token, including the old query-type identification", async () => {
    const missing = { kind: "rejected", reason: "Missing token" }
    expect(await authenticateSocket(undefined, verifier(token()), botClientId)).toEqual(missing)
    expect(await authenticateSocket(null, verifier(token()), botClientId)).toEqual(missing)
  })

  it("accepts the bot with backend:tg:events until its token expires", async () => {
    expect(await authenticateSocket("jwt", verifier(token()), botClientId)).toEqual({
      kind: "token",
      client: botClientId,
      expiresAt: exp * 1000,
    })
  })

  it("refuses other clients, users, missing scopes and invalid tokens", async () => {
    const rejected = { kind: "rejected" }
    expect(
      await authenticateSocket("jwt", verifier(token({ clientId: "web", sub: "web" })), botClientId)
    ).toMatchObject(rejected)
    expect(await authenticateSocket("jwt", verifier(token({ kind: "user", sub: "usr_1" })), botClientId)).toMatchObject(
      rejected
    )
    expect(
      await authenticateSocket("jwt", verifier(token({ scopes: new Set(["backend:tg:read"]) })), botClientId)
    ).toMatchObject(rejected)
    expect(
      await authenticateSocket("jwt", verifier(new AuthKitError("token_invalid", "bad signature")), botClientId)
    ).toMatchObject(rejected)
    expect(await authenticateSocket(42, verifier(token()), botClientId)).toMatchObject(rejected)
    expect(await authenticateSocket("jwt", null, botClientId)).toMatchObject(rejected)
  })

  it("refuses token handshakes when the bot client is not configured", async () => {
    expect(await authenticateSocket("jwt", verifier(token()), undefined)).toEqual({
      kind: "rejected",
      reason: "Telegram bot client is not configured",
    })
    expect(await authenticateSocket(undefined, verifier(token()), undefined)).toMatchObject({ kind: "rejected" })
  })

  it("does not accept the display name as a substitute for the registered client ID", async () => {
    expect(
      await authenticateSocket("jwt", verifier(token({ clientId: "telegram-bot", sub: "telegram-bot" })), botClientId)
    ).toMatchObject({ kind: "rejected", reason: "Only the Telegram bot may connect" })
  })

  it("does not swallow unexpected errors", async () => {
    await expect(authenticateSocket("jwt", verifier(new TypeError("bug")), botClientId)).rejects.toThrow("bug")
  })
})

describe("authenticateDashboard", () => {
  const index = parseAccessSnapshot(
    JSON.stringify({
      schema: "polinetwork.access-snapshot/v1",
      projection: "backend",
      generation: 1,
      builtAt: "2026-12-23T10:00:00.000Z",
      sources: {},
      subjects: [
        { sub: "usr_admin", telegramId: "123", permissions: { "admin:access": { validUntil: null } } },
        { sub: "usr_member", telegramId: null, permissions: { "people:self": { validUntil: null } } },
      ],
    }),
    "backend"
  )
  const snapshot = {
    current: () => index,
    has: (actor: Actor, permission: string) => actor.kind === "user" && index.has(index.bySub(actor.sub), permission),
  }
  const user = (overrides: Partial<VerifiedToken> = {}) =>
    token({
      kind: "user",
      clientId: "admin-dashboard",
      sub: "usr_admin",
      scopes: new Set(["backend:admin"]),
      ...overrides,
    })

  it("accepts a dashboard user until their token expires", async () => {
    expect(await authenticateDashboard("jwt", verifier(user()), snapshot)).toEqual({
      kind: "token",
      actor: { kind: "user", client: "admin-dashboard", sub: "usr_admin", telegramId: "123" },
      expiresAt: exp * 1000,
    })
  })

  it("refuses services, missing scopes or permissions, and tokens it cannot verify", async () => {
    const refusal = async (result: VerifiedToken | Error, source: typeof snapshot | null = snapshot) => {
      const auth = await authenticateDashboard("jwt", verifier(result), source)
      return auth.kind === "rejected" ? auth.reason : null
    }
    expect(await refusal(token())).toBe("Only dashboard users may connect")
    expect(await refusal(user({ scopes: new Set(["openid"]) }))).toBe("Missing scope")
    expect(await refusal(user({ sub: "usr_member" }))).toBe("Missing permission")
    expect(await refusal(user(), null)).toBe("Missing permission")
    expect(await refusal(user({ claims: {} }))).toBe("Token without expiry")
    expect(await refusal(new AuthKitError("token_invalid", "bad signature"))).toBe("bad signature")
    expect(await authenticateDashboard(undefined, verifier(user()), snapshot)).toMatchObject({
      reason: "Missing token",
    })
  })
})
