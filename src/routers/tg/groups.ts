import { and, eq, getTableColumns, inArray, isNull, ne, type SQL, sql } from "drizzle-orm"
import { z } from "zod"
import { movePromotionGroup } from "@/associations/promotions-pg"
import { audit } from "@/audit/option"
import { DB, SCHEMA } from "@/db"
import { holdOffMatchers, isAutomatic, lockGroup } from "@/groups/changes"
import { moveGroupClicks } from "@/groups/clicks-store"
import {
  countGroups,
  describeLinkResults,
  linkResults,
  regenerateLinksInput,
  regenerateLinksOutput,
} from "@/groups/invite-links"
import { joinLinkOf, joinUrlsOf, linksFor, syncedCode, withJoinUrl } from "@/groups/join-urls"
import { groupKey } from "@/groups/ranking"
import { searchContextSchema, searchGroups } from "@/groups/search"
import { shortLinks } from "@/groups/short-links"
import { describeActor } from "@/idp/actor-info"
import { botReadOrDashboard, dashboard, SCOPE, seesHiddenGroups } from "@/idp/policies"
import { logger } from "@/logger"
import { createTRPCRouter, policy } from "@/trpc"
import { dayAfter, MonthCountsSchema, MonthsSchema, monthEndRows } from "@/utils/calendar"
import { CountSchema, countRows, countVisibility, VisibilitySchema } from "@/utils/count"
import { lower } from "@/utils/db"
import { announce } from "@/websocket/live"
import { telegramBot } from "@/websocket/registry"

const GROUPS = SCHEMA.TG.groups
const REMOVED = SCHEMA.TG.removedGroups
const LABEL_RELATIONS = SCHEMA.TG.tgGroupLabelRelations
const EXAM_LINKS = SCHEMA.TG.tgGroupExamLinks
const LABELS = SCHEMA.COMMON.groupLabels
const SUGGESTIONS = SCHEMA.COMMON.groupSuggestions
const JOIN_LINKS = SCHEMA.COMMON.groupJoinLinks

/** The groups with their short URLs, once mapped with `withJoinUrl`: for callers who may see the invite links too. */
const selectGroups = () =>
  DB.select({ ...getTableColumns(GROUPS), joinCode: syncedCode(GROUPS.link) })
    .from(GROUPS)
    .leftJoin(JOIN_LINKS, joinLinkOf("tg", GROUPS.telegramId))

async function readGroup(where: SQL) {
  const [group] = await selectGroups().where(where).limit(1)
  return group ? withJoinUrl(group) : null
}

type Tx = Parameters<Parameters<typeof DB.transaction>[0]>[0]

type LabelDecision = Pick<typeof SUGGESTIONS.$inferSelect, "kind" | "value" | "status" | "decidedBy">
const isGivenByMatcher = (rows: readonly LabelDecision[], label: string) =>
  rows.some((row) => row.kind === "label" && row.value === label && row.status === "accepted" && row.decidedBy === null)
const isRefused = (rows: readonly LabelDecision[], label: string) =>
  rows.some((row) => row.kind === "label" && row.value === label && row.status === "rejected")

/**
 * Moves what hangs off the groups `fromIds` to the group `toId`, when their chat migrated to a supergroup. Called
 * before the old rows are deleted, which cascades: it reads their labels, exam links and suggestions, and `write` puts
 * them on `toId` once that row exists. Associations' promotions and the daily clicks, which name groups without a
 * reference to their row, move at once. The join code moves by itself: the triggers of `common_group_join_links` find it
 * by the link. Later per-group tables extend it.
 */
async function moveGroupRows(tx: Tx, fromIds: number[], toId: number) {
  // The caller locked the old groups, so nobody can decide on their suggestions between these reads and the delete.
  await lockGroup(tx, { platform: "tg", groupId: toId })
  const labels = await tx
    .select({ labelId: LABEL_RELATIONS.labelId, label: LABELS.label })
    .from(LABEL_RELATIONS)
    .innerJoin(LABELS, eq(LABELS.id, LABEL_RELATIONS.labelId))
    .where(inArray(LABEL_RELATIONS.groupId, fromIds))
  const labelIds = [...new Set(labels.map((label) => label.labelId))]
  const links = await tx
    .select()
    .from(EXAM_LINKS)
    .where(inArray(EXAM_LINKS.groupId, fromIds))
    .orderBy(EXAM_LINKS.examCode)
  const examCodes = [...new Set(links.map((link) => link.examCode))]
  const suggestions = await tx
    .select()
    .from(SUGGESTIONS)
    .where(inArray(SUGGESTIONS.tgGroupId, fromIds))
    .orderBy(SUGGESTIONS.id)
  for (const fromId of fromIds) await movePromotionGroup(tx, fromId, toId)
  await moveGroupClicks(tx, fromIds, toId)
  const write = async () => {
    // A label the matcher gave by itself on one row gives way to a person's refusal on the other.
    const own = await tx
      .select()
      .from(SUGGESTIONS)
      .where(and(eq(SUGGESTIONS.tgGroupId, toId), eq(SUGGESTIONS.kind, "label")))
    const kept = labels.filter(({ label }) => !(isGivenByMatcher(suggestions, label) && isRefused(own, label)))
    const keptIds = [...new Set(kept.map((label) => label.labelId))]
    const dropped = own
      .map((row) => row.value)
      .filter(
        (label) =>
          isGivenByMatcher(own, label) && isRefused(suggestions, label) && !kept.some((row) => row.label === label)
      )
    if (dropped.length > 0)
      await tx
        .delete(LABEL_RELATIONS)
        .where(
          and(
            eq(LABEL_RELATIONS.groupId, toId),
            inArray(
              LABEL_RELATIONS.labelId,
              tx.select({ id: LABELS.id }).from(LABELS).where(inArray(LABELS.label, dropped))
            )
          )
        )
    if (keptIds.length > 0)
      await tx
        .insert(LABEL_RELATIONS)
        .values(keptIds.map((labelId) => ({ groupId: toId, labelId })))
        .onConflictDoNothing()
    // What people decided wins over what the matcher did by itself, on either row, and the new row's people over the
    // old one's: an exam they rejected takes no link from the old row, and one they linked no rejection.
    const isExam = and(eq(SUGGESTIONS.tgGroupId, toId), eq(SUGGESTIONS.kind, "exam"))
    const refused = new Set(
      (
        await tx
          .select({ examCode: SUGGESTIONS.value })
          .from(SUGGESTIONS)
          .where(and(isExam, eq(SUGGESTIONS.status, "rejected")))
      ).map((row) => row.examCode)
    )
    const chosen = new Set(
      (await tx.select().from(EXAM_LINKS).where(eq(EXAM_LINKS.groupId, toId)))
        .filter((link) => !isAutomatic(link))
        .map((link) => link.examCode)
    )
    const incoming = links.filter((link) => !refused.has(link.examCode))
    if (incoming.length > 0)
      await tx
        .insert(EXAM_LINKS)
        .values(incoming.map((link) => ({ ...link, groupId: toId })))
        .onConflictDoUpdate({
          target: [EXAM_LINKS.groupId, EXAM_LINKS.examCode],
          set: {
            courseCode: sql`excluded.course_code`,
            source: sql`excluded.source`,
            createdBySub: sql`excluded.created_by_sub`,
            modifiedBySub: sql`excluded.modified_by_sub`,
          },
          setWhere: sql`${EXAM_LINKS.createdBySub} IS NULL AND ${EXAM_LINKS.modifiedBySub} IS NULL
            AND (excluded.created_by_sub IS NOT NULL OR excluded.modified_by_sub IS NOT NULL)`,
        })
    const proposed = suggestions.filter(
      (row) => !(row.kind === "exam" && row.status === "rejected" && chosen.has(row.value))
    )
    if (proposed.length > 0)
      await tx
        .insert(SUGGESTIONS)
        // A new id, and the per-platform columns are computed.
        .values(proposed.map(({ id, tgGroupId, waGroupId, ...row }) => ({ ...row, groupId: toId })))
        // The new row may have been matched already: a decision taken on the old one still counts.
        .onConflictDoUpdate({
          target: [
            SUGGESTIONS.platform,
            SUGGESTIONS.groupId,
            SUGGESTIONS.labelId,
            SUGGESTIONS.kind,
            SUGGESTIONS.value,
            SUGGESTIONS.source,
          ],
          set: {
            status: sql`excluded.status`,
            decidedBy: sql`excluded.decided_by`,
            decidedAt: sql`excluded.decided_at`,
          },
          setWhere: sql`${SUGGESTIONS.status} = 'pending'
            OR (${SUGGESTIONS.decidedBy} IS NULL AND excluded.decided_by IS NOT NULL)`,
        })
    // An automatic link of the new row goes when a person rejected the exam on the old one.
    await tx.delete(EXAM_LINKS).where(
      and(
        eq(EXAM_LINKS.groupId, toId),
        isNull(EXAM_LINKS.createdBySub),
        isNull(EXAM_LINKS.modifiedBySub),
        inArray(
          EXAM_LINKS.examCode,
          tx
            .select({ examCode: SUGGESTIONS.value })
            .from(SUGGESTIONS)
            .where(and(isExam, eq(SUGGESTIONS.status, "rejected")))
        )
      )
    )
    // An exam that is linked now needs no answer any more, whichever row it was linked or proposed on.
    await tx
      .update(SUGGESTIONS)
      .set({
        status: "accepted",
        decidedBy: sql`coalesce(${EXAM_LINKS.modifiedBySub}, ${EXAM_LINKS.createdBySub})`,
        decidedAt: sql`now()`,
      })
      .from(EXAM_LINKS)
      .where(
        and(
          isExam,
          eq(SUGGESTIONS.status, "pending"),
          eq(EXAM_LINKS.groupId, toId),
          eq(EXAM_LINKS.examCode, SUGGESTIONS.value)
        )
      )
    const exams = await tx
      .select({ examCode: EXAM_LINKS.examCode })
      .from(EXAM_LINKS)
      .where(eq(EXAM_LINKS.groupId, toId))
      .orderBy(EXAM_LINKS.examCode)
    return { labelIds: keptIds, examCodes: exams.map((link) => link.examCode) }
  }
  return { labelIds, examCodes, write }
}

export default createTRPCRouter({
  // TODO: this is performance HEAVY, make it more safe eventually
  // At the moment, this query is used by banall flowProducer in the telegram bot.
  // We may consider moving the flowProducer and ensure connection through the same Redis
  // instance or some other way of bridging the two parts together.
  getAll: policy(botReadOrDashboard("admin:access")).query(async () => {
    const beforeMs = performance.now()
    const results = await selectGroups()
    const afterMs = performance.now()

    logger.warn({ queryMs: afterMs - beforeMs }, "Call to trpc.tg.groups.getAll, performance monitoring...")
    return results.map(withJoinUrl)
  }),

  /** How many groups `getAll` lists, hidden ones included: the dashboard's total, without loading them. */
  count: policy(dashboard("admin:access"))
    .output(CountSchema)
    .query(() => countRows(GROUPS)),

  /** The groups of `count`, by whether students can find them. */
  visibility: policy(dashboard("admin:access"))
    .output(VisibilitySchema)
    .query(() => countVisibility(GROUPS)),

  /**
   * How many groups there were at the end of each month (now, for the current one), oldest month first. Deleted groups
   * count in the months they were there: `tg_removed_groups` keeps their two dates. Those deleted before the audit log
   * began are unknown.
   */
  history: policy(dashboard("admin:access"))
    .input(MonthsSchema)
    .output(MonthCountsSchema)
    .query(({ input }) => {
      const { rows } = monthEndRows(new Date(), input.months)
      const end = dayAfter(sql`measured.day`)
      return DB.select({
        month: sql<string>`measured.month`,
        count: sql`(select count(*) from ${GROUPS} where ${GROUPS.createdAt} < ${end})
          + (select count(*) from ${REMOVED} where ${REMOVED.addedAt} < ${end} and ${REMOVED.removedAt} >= ${end})`.mapWith(
          Number
        ),
      })
        .from(rows)
        .orderBy(sql`measured.month`)
    }),

  /**
   * The bot's `/search`. Ranked by `searchGroups` (README.md, "Groups"); `context` is never logged. With the public scope
   * alone, `link` is the short URL.
   */
  search: policy({ service: { scope: [SCOPE.tgRead, SCOPE.publicRead] }, ...dashboard("admin:access") })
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
          platforms: ["tg"],
          context: input.context,
        },
        { observe: ctx.observe }
      )
      const joinUrls = await joinUrlsOf(found)
      const groups = found.map((group) => ({
        telegramId: group.id,
        title: group.title,
        tag: group.tag,
        ...linksFor(ctx, group.link, joinUrls.get(groupKey(group)) ?? null),
        hide: group.hide,
        ...(group.badges && { badges: group.badges }),
      }))

      return {
        groups,
        count: groups.length,
      }
    }),

  getById: policy(botReadOrDashboard("admin:access"))
    .input(
      z.object({
        telegramId: z.number(),
      })
    )
    .query(({ input }) => readGroup(eq(GROUPS.telegramId, input.telegramId))),

  getByInviteLink: policy(botReadOrDashboard("admin:access"))
    .input(
      z.object({
        inviteLink: z.url(),
      })
    )
    .query(({ input }) => readGroup(eq(GROUPS.link, input.inviteLink))),

  getByTag: policy(botReadOrDashboard("admin:access"))
    .input(
      z.object({
        tag: z.string(),
      })
    )
    .query(({ input }) => readGroup(eq(lower(GROUPS.tag), input.tag.toLowerCase().replace("@", "")))),

  create: policy({ service: { scope: SCOPE.tgGroupsSync } })
    .meta(audit.full())
    .input(
      z.array(
        z.object({
          title: z.string(),
          telegramId: z.number(),
          tag: z.string().optional(),
          link: z.url({ hostname: /^t\.me$/ }),
        })
      )
    )
    .output(z.array(z.number()))
    .mutation(async ({ input, ctx }) => {
      // One transaction, so the recorded state before is the one the upsert replaced.
      const { replaced, moved, before, rows } = await DB.transaction(async (tx) => {
        await holdOffMatchers(tx) // Before any row, since a move changes exam links and suggestions.
        // A chat that migrated to a supergroup comes back with a new id and the old link: the old row goes, and what
        // hangs off it moves to the new one.
        const replaced = []
        const moved = new Map<number, { labelIds: number[]; examCodes: string[] }>()
        const listed = new Map<number, Date>()
        const writes = []
        for (const group of input) {
          // The link is unique, so at most one row.
          const [old] = await tx
            .select()
            .from(GROUPS)
            .where(and(eq(GROUPS.link, group.link), ne(GROUPS.telegramId, group.telegramId)))
            .for("update")
          if (!old) continue
          const { labelIds, examCodes, write } = await moveGroupRows(tx, [old.telegramId], group.telegramId)
          await tx.delete(GROUPS).where(eq(GROUPS.telegramId, old.telegramId))
          // The group keeps the date it was listed, so it didn't leave: without this, `history` would count it twice.
          await tx
            .delete(REMOVED)
            .where(and(eq(REMOVED.telegramId, old.telegramId), eq(REMOVED.removedAt, sql`now()::timestamptz(0)`)))
          listed.set(group.telegramId, old.createdAt)
          replaced.push({ ...old, labelIds, examCodes })
          writes.push({ telegramId: group.telegramId, write })
        }
        const before = await tx
          .select()
          .from(GROUPS)
          .where(
            inArray(
              GROUPS.telegramId,
              input.map((group) => group.telegramId)
            )
          )

        const rows = await tx
          .insert(GROUPS)
          .values(input.map((group) => ({ ...group, createdAt: listed.get(group.telegramId) })))
          .onConflictDoUpdate({
            target: GROUPS.telegramId,
            set: {
              createdAt: sql`least(${GROUPS.createdAt}, excluded.created_at)`,
              // this means: use the new value
              title: sql.raw(`excluded.${GROUPS.title.name}`),
              tag: sql.raw(`excluded.${GROUPS.tag.name}`),
              link: sql.raw(`excluded.${GROUPS.link.name}`),
            },
          })
          .returning()
        for (const { telegramId, write } of writes) moved.set(telegramId, await write())
        return { replaced, moved, before, rows }
      })
      // The bot syncs groups often; only what it changes is recorded.
      const known = new Map(before.map((group) => [group.telegramId, group]))
      const changed = rows.filter((row) => {
        const old = known.get(row.telegramId)
        return !old || old.title !== row.title || old.tag !== row.tag || old.link !== row.link
      })
      if (replaced.length === 0 && changed.length === 0) {
        ctx.audit.skip()
        return rows.map((r) => r.telegramId)
      }
      ctx.audit.set({
        target:
          input.length === 1
            ? { type: "tg.group", id: input[0].telegramId, label: input[0].title }
            : // Several groups are named by their number, with the ids in the input.
              { type: "tg.group", id: null, label: `${input.length} groups` },
        before: [...replaced, ...changed.flatMap((row) => known.get(row.telegramId) ?? [])],
        after: changed.map((row) => ({ ...row, ...moved.get(row.telegramId) })),
      })
      announce("tg.groups")
      shortLinks.changed()
      return rows.map((r) => r.telegramId)
    }),

  delete: policy({ service: { scope: SCOPE.tgGroupsSync } })
    .meta(audit.full())
    .input(
      z.object({
        telegramId: z.number(),
      })
    )
    .output(z.boolean())
    .mutation(async ({ input, ctx }) => {
      const rows = await DB.delete(GROUPS).where(eq(GROUPS.telegramId, input.telegramId)).returning()
      ctx.audit.set({ target: { type: "tg.group", id: input.telegramId, label: rows[0]?.title }, before: rows[0] })
      if (rows.length > 0) {
        announce("tg.groups")
        shortLinks.changed()
      }
      return rows.length === 1
    }),

  setHide: policy(dashboard("tg:groups:manage"))
    .meta(audit.full())
    .input(
      z.object({
        telegramId: z.number(),
        hide: z.boolean(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const [before] = await DB.select({ hide: GROUPS.hide })
        .from(GROUPS)
        .where(eq(GROUPS.telegramId, input.telegramId))
        .limit(1)
      const rows = await DB.update(GROUPS)
        .set({ hide: input.hide })
        .where(eq(GROUPS.telegramId, input.telegramId))
        .returning()
      ctx.audit.set({
        target: { type: "tg.group", id: input.telegramId, label: rows[0]?.title },
        before,
        after: rows[0] && { hide: rows[0].hide },
      })
      if (rows.length > 0) announce("tg.groups")

      return rows.length === 1
    }),

  /** The performer is the token's user. */
  leaveChat: policy(dashboard("tg:groups:manage"))
    .meta(audit.full())
    .input(
      z.object({
        chatId: z.number(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const performer = await describeActor(ctx.actor)
      const [group] = await DB.select().from(GROUPS).where(eq(GROUPS.telegramId, input.chatId)).limit(1)
      ctx.audit.set({ target: { type: "tg.group", id: input.chatId, label: group?.title }, before: group })
      const left = await telegramBot.leaveChat({
        chatId: input.chatId,
        performer,
      })
      if (!left) return { error: "BOT_ERROR" }

      const rows = await DB.delete(GROUPS).where(eq(GROUPS.telegramId, input.chatId)).returning()
      if (rows.length === 0) return { error: "NOT_FOUND" }
      announce("tg.groups")
      shortLinks.changed()

      return { error: null }
    }),

  /**
   * Replaces the bot's invite links of some groups: the old ones stop working for good, and the short URLs follow the new
   * ones. The bot saves those with `create` before it answers, so this call only reports what happened to each group.
   */
  regenerateLinks: policy(dashboard("tg:groups:manage"))
    .meta(audit.full())
    .input(regenerateLinksInput)
    .output(regenerateLinksOutput)
    .mutation(async ({ input, ctx, path }) => {
      const asked = input.telegramIds
      const found = await DB.select({ telegramId: GROUPS.telegramId, title: GROUPS.title })
        .from(GROUPS)
        .where(inArray(GROUPS.telegramId, asked))
      const titles = new Map(found.map((group) => [group.telegramId, group.title]))
      ctx.audit.set({
        target:
          asked.length === 1
            ? { type: "tg.group", id: asked[0], label: titles.get(asked[0]) }
            : { type: "tg.group", id: null, label: countGroups(asked.length) },
      })

      const telegramIds = asked.filter((id) => titles.has(id))
      const answer =
        telegramIds.length > 0
          ? await telegramBot.regenerateGroupLinks({ telegramIds, performer: await describeActor(ctx.actor) })
          : { error: null, results: [] }
      // One event for each group, so its history has who asked for the new link, also when the bot didn't answer: after a
      // timeout it may still replace the links. Then the call's own, with the counts.
      const record = (telegramId: number, status: string, error: string | null) =>
        ctx.audit.add({
          action: path.replace(/[^.]+$/, "regenerateLink"),
          target: { type: "tg.group", id: telegramId, label: titles.get(telegramId) },
          after: { status },
          error,
        })
      if (answer.error) {
        for (const id of asked) {
          const status = titles.has(id) ? answer.error : "not_found"
          record(id, status, status)
        }
        ctx.audit.set({ target: { type: "tg.group", id: null, label: countGroups(asked.length) } })
        return { error: answer.error, groups: [] }
      }

      const groups = linkResults(asked, new Set(telegramIds), answer.results)
      for (const { telegramId, status, reason } of groups)
        record(telegramId, status, status === "regenerated" ? null : reason ? `${status}: ${reason}` : status)
      ctx.audit.set({ target: { type: "tg.group", id: null, label: describeLinkResults(groups) } })
      return { error: null, groups }
    }),
})
