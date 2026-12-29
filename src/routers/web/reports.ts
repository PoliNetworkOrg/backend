import { and, eq, inArray, sql } from "drizzle-orm"
import z from "zod"
import { audit } from "@/audit/option"
import { DB, SCHEMA, VIEWS } from "@/db"
import { isInviteLink, joinLinkOf } from "@/groups/join-urls"
import { dashboard, SCOPE } from "@/idp/policies"
import { createTRPCRouter, policy } from "@/trpc"
import { MonthsSchema, monthOf, monthStart, romeMonths } from "@/utils/calendar"
import { CountSchema, countRows } from "@/utils/count"
import { announce } from "@/websocket/live"

const REPORTS = SCHEMA.WEB.groupLinkReports
const GROUPS = VIEWS.GROUPS.groupsView
const TG_GROUPS = SCHEMA.TG.groups
const WA_GROUPS = SCHEMA.WA.waGroups
const JOIN_LINKS = SCHEMA.COMMON.groupJoinLinks

const groupType = z.enum(["tg", "wa"])
const amount = z.int().nonnegative()
const reportStatus = z.enum(["pending", "resolved", "dismissed"])

/**
 * The invite the group's short URL leads to: the last one pushed to polinet.cc, which the group may have replaced since.
 * Null while that is unknown. Throws if there is no such group.
 */
async function shortUrlTarget(groupId: number, type: "tg" | "wa") {
  const target = { invite: JOIN_LINKS.syncedTarget }
  const [group] =
    type === "tg"
      ? await DB.select(target)
          .from(TG_GROUPS)
          .leftJoin(JOIN_LINKS, joinLinkOf("tg", TG_GROUPS.telegramId))
          .where(eq(TG_GROUPS.telegramId, groupId))
          .limit(1)
      : await DB.select(target)
          .from(WA_GROUPS)
          .leftJoin(JOIN_LINKS, joinLinkOf("wa", WA_GROUPS.id))
          .where(eq(WA_GROUPS.id, groupId))
          .limit(1)
  if (!group) throw new Error("Group not found")
  return group.invite || null // Empty while a push is under way.
}

/** One report by its id; several by their number, with the ids in the input. */
function reportsTarget(ids: number[]) {
  return ids.length === 1
    ? { type: "web.report", id: ids[0] ?? null }
    : { type: "web.report", id: null, label: `${ids.length} reports` }
}

export const reports = createTRPCRouter({
  /**
   * The website reports the link it showed, usually the group's short URL. That one never changes, so the report also
   * keeps the invite link it led to.
   */
  create: policy({ service: { scope: SCOPE.publicRead } })
    .meta(audit.full())
    .input(
      z.discriminatedUnion("reportType", [
        z.object({
          groupId: z.number().int(),
          type: groupType,
          reportType: z.literal("broken_link"),
          reportedLink: z.url().max(256),
        }),
        z.object({
          reportType: z.literal("missing"),
          label: z.string().trim().min(1).max(256),
          details: z.string().trim().min(1).max(500),
        }),
      ])
    )
    .mutation(async ({ input, ctx }) => {
      let inviteLink: string | null = null
      if (input.reportType === "broken_link") {
        const target = await shortUrlTarget(input.groupId, input.type)
        inviteLink = isInviteLink(input.reportedLink) ? input.reportedLink : target
      }

      const [report] = await DB.insert(REPORTS)
        .values({ ...input, inviteLink })
        .returning()
      ctx.audit.set({
        target: { type: "web.report", id: report.id, label: report.label ?? report.reportedLink },
        after: report,
      })
      announce("web.reports")

      return { ok: true as const }
    }),

  /** `inviteLink` is the invite a broken link led to when it was reported, null if unknown; `reportedLink` what the website showed. */
  list: policy(dashboard("web:reports:manage"))
    .input(
      z.object({
        statuses: z.array(reportStatus).min(1).default(["pending"]),
      })
    )
    .query(async ({ input }) => {
      const rows = await DB.select({
        id: REPORTS.id,
        groupId: REPORTS.groupId,
        type: REPORTS.type,
        reportType: REPORTS.reportType,
        reportedLink: REPORTS.reportedLink,
        inviteLink: REPORTS.inviteLink,
        label: REPORTS.label,
        details: REPORTS.details,
        status: REPORTS.status,
        groupTitle: GROUPS.title,
        createdAt: REPORTS.createdAt,
      })
        .from(REPORTS)
        .leftJoin(GROUPS, and(eq(GROUPS.id, REPORTS.groupId), sql`${GROUPS}.type = ${REPORTS.type}`))
        .where(inArray(REPORTS.status, input.statuses))
        .orderBy(REPORTS.createdAt)
      // Those from before the column was added reported the invite itself.
      return rows.map(({ inviteLink, ...report }) => ({
        ...report,
        inviteLink:
          inviteLink ?? (report.reportedLink && isInviteLink(report.reportedLink) ? report.reportedLink : null),
      }))
    }),

  /** How many reports `list` returns by default (the pending ones), without loading them. */
  pendingCount: policy(dashboard("web:reports:manage"))
    .output(CountSchema)
    .query(() => countRows(REPORTS, inArray(REPORTS.status, ["pending"]))),

  /**
   * The reports of each month, oldest first and the current one included: how many were opened, resolved and dismissed in
   * it, and the median hours those resolved in it had waited (null without any). A report is closed when it was last
   * changed (`updated_at`), which only `resolve` and `dismiss` do.
   */
  history: policy(dashboard("web:reports:manage"))
    .input(MonthsSchema)
    .output(
      z.array(
        z.object({
          month: z.string(),
          opened: amount,
          resolved: amount,
          dismissed: amount,
          medianHours: z.number().nonnegative().nullable(),
        })
      )
    )
    .query(async ({ input }) => {
      const months = romeMonths(new Date(), input.months)
      const from = monthStart(months[0])
      const steps = sql`(
        select ${monthOf(REPORTS.createdAt)} as month, 'opened' as step, null::float8 as hours
          from ${REPORTS} where ${REPORTS.createdAt} >= ${from}
        union all
        select ${monthOf(REPORTS.updatedAt)}, ${REPORTS.status},
            extract(epoch from ${REPORTS.updatedAt} - ${REPORTS.createdAt})::float8 / 3600
          from ${REPORTS} where ${REPORTS.status} <> 'pending' and ${REPORTS.updatedAt} >= ${from}
      ) as steps`
      const rows = await DB.select({
        month: sql<string>`month`,
        opened: sql`count(*) filter (where step = 'opened')`.mapWith(Number),
        resolved: sql`count(*) filter (where step = 'resolved')`.mapWith(Number),
        dismissed: sql`count(*) filter (where step = 'dismissed')`.mapWith(Number),
        medianHours: sql<
          number | null
        >`percentile_cont(0.5) within group (order by hours) filter (where step = 'resolved')`,
      })
        .from(steps)
        .groupBy(sql`month`)
      const byMonth = new Map(rows.map((row) => [row.month, row]))
      return months.map((month) => {
        const row = byMonth.get(month)
        return {
          month,
          opened: row?.opened ?? 0,
          resolved: row?.resolved ?? 0,
          dismissed: row?.dismissed ?? 0,
          medianHours: row?.medianHours == null ? null : Math.round(row.medianHours * 10) / 10,
        }
      })
    }),

  /** Reports already resolved, such as those a new WhatsApp link closed, keep their date and record nothing. */
  resolve: policy(dashboard("web:reports:manage"))
    .meta(audit.full())
    .input(z.object({ ids: z.array(z.number().int()).min(1) }))
    .mutation(async ({ input, ctx }) => {
      const { before, after } = await DB.transaction(async (tx) => {
        const before = await tx
          .select()
          .from(REPORTS)
          .where(inArray(REPORTS.id, input.ids))
          .orderBy(REPORTS.id)
          .for("update")
        const after = await tx
          .update(REPORTS)
          .set({ status: "resolved" })
          .where(
            inArray(
              REPORTS.id,
              before.filter((row) => row.status !== "resolved").map((row) => row.id)
            )
          )
          .returning()
        return { before, after }
      })

      ctx.audit.set({ target: reportsTarget(input.ids), before, after })
      if (after.length === 0) ctx.audit.skip()
      else announce("web.reports")
      const changed = new Map(after.map((row) => [row.id, row]))
      return before.map((row) => changed.get(row.id) ?? row)
    }),

  dismiss: policy(dashboard("web:reports:manage"))
    .meta(audit.full())
    .input(z.object({ ids: z.array(z.number().int()).min(1) }))
    .mutation(async ({ input, ctx }) => {
      const { before, after } = await DB.transaction(async (tx) => {
        const before = await tx
          .select()
          .from(REPORTS)
          .where(inArray(REPORTS.id, input.ids))
          .orderBy(REPORTS.id)
          .for("update")
        const after = await tx
          .update(REPORTS)
          .set({ status: "dismissed" })
          .where(
            inArray(
              REPORTS.id,
              before.map((row) => row.id)
            )
          )
          .returning()
        return { before, after }
      })

      ctx.audit.set({ target: reportsTarget(input.ids), before, after })
      if (after.length > 0) announce("web.reports")
      return after
    }),
})
