import { and, eq, not, type SQL, sql } from "drizzle-orm"
import { z } from "zod"
import { DB, SCHEMA, VIEWS } from "@/db"
import { joinUrlOf, joinUrlsOf, linksFor, syncedCode, withJoinUrl } from "@/groups/join-urls"
import { groupKey } from "@/groups/ranking"
import { searchContextSchema, searchGroups } from "@/groups/search"
import { botReadOrDashboard, dashboard, publicData, seesHiddenGroups } from "@/idp/policies"
import { createTRPCRouter, policy } from "@/trpc"

const GROUPS = VIEWS.GROUPS.groupsView
const JOIN_LINKS = SCHEMA.COMMON.groupJoinLinks
/** What the reads of one group return, for callers who may see its invite link. */
const GROUP = {
  id: GROUPS.id,
  title: GROUPS.title,
  link: GROUPS.link,
  hide: GROUPS.hide,
  type: GROUPS.type,
  joinCode: syncedCode(GROUPS.link),
}
async function readGroup(where: SQL) {
  const [group] = await DB.select(GROUP)
    .from(GROUPS)
    .leftJoin(JOIN_LINKS, eq(JOIN_LINKS.code, GROUPS.code))
    .where(where)
    .limit(1)
  return group ? withJoinUrl(group) : null
}
const LABELS = SCHEMA.COMMON.groupLabels
const LABEL_RELATIONS = VIEWS.GROUPS.labelsRelationsView
const samePlatform = sql`${LABEL_RELATIONS}.type = ${GROUPS}.type`

export const search = createTRPCRouter({
  /** The website reads it too, without hidden groups and with the short URL as `link` (README.md, "Links for clients"). */
  getAll: policy(publicData).query(async ({ ctx }) => {
    const results = await DB.select({
      id: GROUPS.id,
      title: GROUPS.title,
      // `GROUPS.type`/`LABEL_RELATIONS.type` both compile to bare `"type"` (they're `sql`-defined view
      // columns, not real table columns), so referencing either unqualified is ambiguous once joined.
      type: sql<"tg" | "wa">`${GROUPS}.type`,
      link: GROUPS.link,
      hide: GROUPS.hide,
      joinCode: syncedCode(GROUPS.link),
      labels: sql<string[]>`coalesce(array_agg(${LABELS.label}) filter (where ${LABELS.label} is not null), '{}')`,
    })
      .from(GROUPS)
      .leftJoin(JOIN_LINKS, eq(JOIN_LINKS.code, GROUPS.code))
      .leftJoin(LABEL_RELATIONS, and(eq(LABEL_RELATIONS.groupId, GROUPS.id), samePlatform))
      .leftJoin(LABELS, eq(LABEL_RELATIONS.labelId, LABELS.id))
      .where(seesHiddenGroups(ctx.actor) ? undefined : not(GROUPS.hide))
      .groupBy(GROUPS.id, GROUPS.title, sql`${GROUPS}.type`, GROUPS.link, GROUPS.hide, JOIN_LINKS.code)

    return results.map(({ joinCode, ...group }) => ({ ...group, ...linksFor(ctx, group.link, joinUrlOf(joinCode)) }))
  }),

  /**
   * The website searches too; `showHidden` applies only to dashboard users. Ranked by `searchGroups` (README.md,
   * "Groups"), with the links of `getAll`; `context` only reorders the results and is never logged.
   */
  search: policy(publicData)
    .input(
      z.object({
        query: z.string().min(1).max(100).optional(),
        limit: z.number().min(1).max(20).default(6),
        requiredLabels: z.array(z.string()).optional(),
        excludedLabels: z.array(z.string()).optional(),
        showHidden: z.boolean().default(false),
        context: searchContextSchema,
      })
    )
    .query(async ({ input, ctx }) => {
      const found = await searchGroups(
        {
          query: input.query,
          limit: input.limit,
          requiredLabels: input.requiredLabels,
          excludedLabels: input.excludedLabels,
          includeHidden: input.showHidden && seesHiddenGroups(ctx.actor),
          platforms: ["tg", "wa"],
          context: input.context,
        },
        { observe: ctx.observe }
      )
      const joinUrls = await joinUrlsOf(found)
      const groups = found.map((group) => ({
        telegramId: group.id,
        title: group.title,
        type: group.type,
        ...linksFor(ctx, group.link, joinUrls.get(groupKey(group)) ?? null),
        hide: group.hide,
        labels: group.labels,
        ...(group.badges && { badges: group.badges }),
      }))

      return {
        groups,
        count: groups.length,
      }
    }),

  getById: policy(dashboard("admin:access"))
    .input(
      z.object({
        telegramId: z.number(),
      })
    )
    .query(({ input }) => readGroup(eq(GROUPS.id, input.telegramId))),

  getByInviteLink: policy(dashboard("admin:access"))
    .input(
      z.object({
        inviteLink: z.url(),
      })
    )
    .query(({ input }) => readGroup(eq(GROUPS.link, input.inviteLink))),

  /**
   * The group of a join code, the last part of its short URL, in either case; null for a code that names no group now.
   * For support and moderation: hidden groups are found too.
   */
  getByJoinCode: policy(botReadOrDashboard("admin:access"))
    .input(z.object({ code: z.string().trim().min(1).max(32) }))
    .query(({ input }) => readGroup(eq(GROUPS.code, input.code.toUpperCase()))),
})
