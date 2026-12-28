/**
 * The groups' short URLs for clients, and which link each caller gets (README.md, "Links for clients"). `./short-links.ts`
 * keeps the links themselves on polinet.cc.
 */
import type { Actor } from "@polinetwork/auth-kit"
import { type AnyColumn, and, eq, inArray, sql } from "drizzle-orm"
import { DB, SCHEMA } from "@/db"
import { seesInviteLinks } from "@/idp/policies"
import { polinetcc } from "@/polinetcc"
import { switches } from "@/switches"
import { type GroupPlatform, groupKey } from "./ranking"
import { isSynced } from "./short-links"

const JOIN_LINKS = SCHEMA.COMMON.groupJoinLinks
const TG_GROUPS = SCHEMA.TG.groups
const WA_GROUPS = SCHEMA.WA.waGroups

/** Joins `JOIN_LINKS` to a table of groups; `groupId` is that table's id column. */
export const joinLinkOf = (platform: GroupPlatform, groupId: AnyColumn) =>
  and(eq(JOIN_LINKS.platform, platform), eq(JOIN_LINKS.groupId, groupId))

/** A group's join code, null until polinet.cc has its current invite: before, the short URL may lead to the old one. */
export const syncedCode = (link: AnyColumn) =>
  sql<string | null>`CASE WHEN ${isSynced(link)} THEN ${JOIN_LINKS.code} END`

/** The URL of a `syncedCode`; null also while the shortener is off. */
export const joinUrlOf = (code: string | null | undefined): string | null =>
  code && polinetcc ? polinetcc.joinUrl(code) : null

/** A group read with `joinCode: syncedCode(...)`, as clients get it. */
export function withJoinUrl<Row extends { joinCode: string | null }>({ joinCode, ...group }: Row) {
  return { ...group, joinUrl: joinUrlOf(joinCode) }
}

/** The short URLs of a few groups, by `groupKey`. A group without one is missing. */
export async function joinUrlsOf(
  groups: readonly { type: GroupPlatform; id: number }[]
): Promise<ReadonlyMap<string, string>> {
  const urls = new Map<string, string>()
  if (!polinetcc) return urls
  const { joinUrl } = polinetcc
  const read = async (platform: GroupPlatform) => {
    const ids = groups.filter((group) => group.type === platform).map((group) => group.id)
    if (ids.length === 0) return
    const [table, groupId] = platform === "tg" ? [TG_GROUPS, TG_GROUPS.telegramId] : [WA_GROUPS, WA_GROUPS.id]
    const rows = await DB.select({ id: JOIN_LINKS.groupId, code: JOIN_LINKS.code })
      .from(JOIN_LINKS)
      .innerJoin(table, joinLinkOf(platform, groupId))
      .where(and(inArray(JOIN_LINKS.groupId, ids), isSynced(table.link)))
    for (const { id, code } of rows) urls.set(groupKey({ type: platform, id }), joinUrl(code))
  }
  await Promise.all([read("tg"), read("wa")])
  return urls
}

/**
 * A group's links for this caller. The dashboard and the bot get the invite in `link`; anyone else gets the short URL
 * there too. While a group has none, the switch `groups-short-links-only` says whether they get the invite or nothing.
 */
export function linksFor(
  caller: { actor: Actor; scopes: ReadonlySet<string> },
  link: string | null,
  joinUrl: string | null
): { link: string | null; joinUrl: string | null } {
  if (seesInviteLinks(caller)) return { link, joinUrl }
  return { link: joinUrl ?? (switches.isOn("groups-short-links-only") ? null : link), joinUrl }
}

/** Whether a link lets anyone into a private group, unlike a public username such as `t.me/polinetwork`. */
export function isInviteLink(link: string): boolean {
  // Parsed, since `https://t.me:443/+x` opens the same group as `https://t.me/+x`.
  if (!URL.canParse(link)) return false
  const { protocol, hostname, pathname } = new URL(link)
  if (protocol !== "https:" && protocol !== "http:") return false
  if (/^(www\.)?(t|telegram)\.me$/.test(hostname)) return /^\/+(\+|%2b|joinchat\/)./i.test(pathname)
  return hostname === "chat.whatsapp.com" && /^\/+[^/]/.test(pathname)
}
