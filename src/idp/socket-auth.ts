import {
  type AccessSnapshotClient,
  type Actor,
  AuthKitError,
  resolveActor,
  type VerifiedToken,
} from "@polinetwork/auth-kit"
import { ACT_AS_SCOPE } from "./auth"
import { SCOPE } from "./policies"

type Rejected = { kind: "rejected"; reason: string }
type Verify = ((token: string) => Promise<VerifiedToken>) | null

export type SocketAuth =
  /** The bot, until its token expires (epoch ms). */
  { kind: "token"; client: string; expiresAt: number } | Rejected

export type DashboardAuth =
  /** A dashboard user, until their token expires (epoch ms). */
  { kind: "token"; actor: Extract<Actor, { kind: "user" }>; expiresAt: number } | Rejected

async function verifySocketToken(
  token: unknown,
  verify: Verify
): Promise<{ kind: "verified"; verified: VerifiedToken } | Rejected> {
  if (token === undefined || token === null) return { kind: "rejected", reason: "Missing token" }
  if (typeof token !== "string" || token.length === 0) return { kind: "rejected", reason: "Malformed token" }
  if (!verify) return { kind: "rejected", reason: "Token authentication is not configured" }
  try {
    return { kind: "verified", verified: await verify(token) }
  } catch (error) {
    if (error instanceof AuthKitError) return { kind: "rejected", reason: error.message }
    throw error
  }
}

/** When the token expires, in epoch ms. */
function expiry({ claims }: VerifiedToken): number | null {
  return typeof claims.exp === "number" ? claims.exp * 1000 : null
}

/** Checks the bearer token the bot sends in the socket.io handshake's `auth.token`. */
export async function authenticateSocket(
  token: unknown,
  verify: Verify,
  botClientId: string | undefined
): Promise<SocketAuth> {
  const result = await verifySocketToken(token, verify)
  if (result.kind === "rejected") return result
  const { verified } = result
  if (!botClientId) return { kind: "rejected", reason: "Telegram bot client is not configured" }
  if (verified.kind !== "service" || verified.clientId !== botClientId)
    return { kind: "rejected", reason: "Only the Telegram bot may connect" }
  if (!verified.scopes.has(SCOPE.tgEvents)) return { kind: "rejected", reason: "Missing scope" }
  const expiresAt = expiry(verified)
  if (expiresAt === null) return { kind: "rejected", reason: "Token without expiry" }
  return { kind: "token", client: verified.clientId, expiresAt }
}

/**
 * Checks the token the dashboard's server sends for the signed-in person: the same scope and permission as the
 * dashboard's reads. What they are told about is checked again on every announcement.
 */
export async function authenticateDashboard(
  token: unknown,
  verify: Verify,
  snapshot: Pick<AccessSnapshotClient, "current" | "has"> | null
): Promise<DashboardAuth> {
  const result = await verifySocketToken(token, verify)
  if (result.kind === "rejected") return result
  const { verified } = result
  const actor = resolveActor(verified, { actAsScope: ACT_AS_SCOPE, snapshot: snapshot?.current() ?? null })
  if (actor.kind !== "user") return { kind: "rejected", reason: "Only dashboard users may connect" }
  if (!verified.scopes.has(SCOPE.admin)) return { kind: "rejected", reason: "Missing scope" }
  if (!snapshot?.has(actor, "admin:access")) return { kind: "rejected", reason: "Missing permission" }
  const expiresAt = expiry(verified)
  if (expiresAt === null) return { kind: "rejected", reason: "Token without expiry" }
  return { kind: "token", actor, expiresAt }
}
