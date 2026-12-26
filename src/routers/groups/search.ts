import { and, eq, not, sql } from "drizzle-orm"
import { z } from "zod"
import { DB, SCHEMA, VIEWS } from "@/db"
import { searchContextSchema, searchGroups } from "@/groups/search"
import { dashboard, publicData, seesHiddenGroups } from "@/idp/policies"
import { createTRPCRouter, policy } from "@/trpc"

const GROUPS = VIEWS.GROUPS.groupsView
/** What the reads of one group return: not its join code, which no procedure returns yet (README.md, "Join codes"). */
const GROUP = { id: GROUPS.id, title: GROUPS.title, link: GROUPS.link, hide: GROUPS.hide, type: GROUPS.type }
const LABELS = SCHEMA.COMMON.groupLabels
const LABEL_RELATIONS = VIEWS.GROUPS.labelsRelationsView
const samePlatform = sql`${LABEL_RELATIONS}.type = ${GROUPS}.type`

export const search = createTRPCRouter({
  /** The website reads it too, without hidden groups. */
  getAll: policy(publicData).query(async ({ ctx }) => {
    const results = await DB.select({
      id: GROUPS.id,
      title: GROUPS.title,
      // `GROUPS.type`/`LABEL_RELATIONS.type` both compile to bare `"type"` (they're `sql`-defined view
      // columns, not real table columns), so referencing either unqualified is ambiguous once joined.
      type: sql<"tg" | "wa">`${GROUPS}.type`,
      link: GROUPS.link,
      hide: GROUPS.hide,
      labels: sql<string[]>`coalesce(array_agg(${LABELS.label}) filter (where ${LABELS.label} is not null), '{}')`,
    })
      .from(GROUPS)
      .leftJoin(LABEL_RELATIONS, and(eq(LABEL_RELATIONS.groupId, GROUPS.id), samePlatform))
      .leftJoin(LABELS, eq(LABEL_RELATIONS.labelId, LABELS.id))
      .where(seesHiddenGroups(ctx.actor) ? undefined : not(GROUPS.hide))
      .groupBy(GROUPS.id, GROUPS.title, sql`${GROUPS}.type`, GROUPS.link, GROUPS.hide)

    return results
  }),

  /**
   * The website searches too; `showHidden` applies only to dashboard users. Ranked by `searchGroups` (README.md,
   * "Groups"); `context` only reorders the results and is never logged.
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
      const groups = found.map((group) => ({
        telegramId: group.id,
        title: group.title,
        type: group.type,
        link: group.link,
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
    .query(async ({ input }) => {
      const res = await DB.select(GROUP)
        .from(GROUPS)
        .limit(1)
        .where((t) => eq(t.id, input.telegramId))

      if (res.length === 0) return null
      return res[0]
    }),

  getByInviteLink: policy(dashboard("admin:access"))
    .input(
      z.object({
        inviteLink: z.url(),
      })
    )
    .query(async ({ input }) => {
      const res = await DB.select(GROUP)
        .from(GROUPS)
        .limit(1)
        .where((t) => eq(t.link, input.inviteLink))

      if (res.length === 0) return null
      return res[0]
    }),
})
