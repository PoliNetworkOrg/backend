import { and, eq, inArray, sql } from "drizzle-orm"
import z from "zod"
import { audit } from "@/audit/option"
import { DB, SCHEMA, VIEWS } from "@/db"
import { dashboard, SCOPE } from "@/idp/policies"
import { createTRPCRouter, policy } from "@/trpc"
import { CountSchema, countRows } from "@/utils/count"

const REPORTS = SCHEMA.WEB.groupLinkReports
const GROUPS = VIEWS.GROUPS.groupsView
const TG_GROUPS = SCHEMA.TG.groups
const WA_GROUPS = SCHEMA.WA.waGroups

const groupType = z.enum(["tg", "wa"])
const reportStatus = z.enum(["pending", "resolved", "dismissed"])

async function assertGroupExists(groupId: number, type: "tg" | "wa") {
  const groups =
    type === "tg"
      ? await DB.select({ id: TG_GROUPS.telegramId }).from(TG_GROUPS).where(eq(TG_GROUPS.telegramId, groupId)).limit(1)
      : await DB.select({ id: WA_GROUPS.id }).from(WA_GROUPS).where(eq(WA_GROUPS.id, groupId)).limit(1)
  if (!groups.length) throw new Error("Group not found")
}

/** One report by its id; several by their number, with the ids in the input. */
function reportsTarget(ids: number[]) {
  return ids.length === 1
    ? { type: "web.report", id: ids[0] ?? null }
    : { type: "web.report", id: null, label: `${ids.length} reports` }
}

export const reports = createTRPCRouter({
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
      if (input.reportType === "broken_link") {
        await assertGroupExists(input.groupId, input.type)
      }

      const [report] = await DB.insert(REPORTS).values(input).returning()
      ctx.audit.set({
        target: { type: "web.report", id: report.id, label: report.label ?? report.reportedLink },
        after: report,
      })

      return { ok: true as const }
    }),

  list: policy(dashboard("web:reports:manage"))
    .input(
      z.object({
        statuses: z.array(reportStatus).min(1).default(["pending"]),
      })
    )
    .query(async ({ input }) => {
      return await DB.select({
        id: REPORTS.id,
        groupId: REPORTS.groupId,
        type: REPORTS.type,
        reportType: REPORTS.reportType,
        reportedLink: REPORTS.reportedLink,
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
    }),

  /** How many reports `list` returns by default (the pending ones), without loading them. */
  pendingCount: policy(dashboard("web:reports:manage"))
    .output(CountSchema)
    .query(() => countRows(REPORTS, inArray(REPORTS.status, ["pending"]))),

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
              before.map((row) => row.id)
            )
          )
          .returning()
        return { before, after }
      })

      ctx.audit.set({ target: reportsTarget(input.ids), before, after })
      return after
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
      return after
    }),
})
