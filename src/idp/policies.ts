import type { Actor } from "@polinetwork/auth-kit"
import type { Policy } from "@/trpc"

/** Backend scopes (RFC v3 §6.2). */
export const SCOPE = {
  admin: "backend:admin",
  publicRead: "backend:public:read",
  tgRead: "backend:tg:read",
  tgIngest: "backend:tg:ingest",
  tgGroupsSync: "backend:tg:groups:sync",
  tgAudit: "backend:tg:audit",
  tgEvents: "backend:tg:events",
} as const

/** Dashboard users holding `permission`. */
export function dashboard(permission: string): Policy {
  return { user: { scope: SCOPE.admin, permission } }
}

/** The bot's lookups, or dashboard users holding `permission`. */
export function botReadOrDashboard(permission: string): Policy {
  return { service: { scope: SCOPE.tgRead }, ...dashboard(permission) }
}

/** Public website data, also readable in the dashboard. */
export const publicData: Policy = { service: { scope: SCOPE.publicRead }, ...dashboard("admin:access") }

/**
 * Raw invite links are for the dashboard and the bot's lookups. A client with only `backend:public:read` gets the short
 * URLs instead (README.md, "Links for clients").
 */
export function seesInviteLinks({ actor, scopes }: { actor: Actor; scopes: ReadonlySet<string> }): boolean {
  return actor.kind === "user" || scopes.has(SCOPE.tgRead)
}

/** Hidden groups are dashboard data (RFC v3 §8). */
export function seesHiddenGroups(actor: Actor): boolean {
  return actor.kind === "user"
}
