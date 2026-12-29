import { TRPCError } from "@trpc/server"
import { z } from "zod"
import { type AuditTargetOf, audit } from "@/audit/option"
import { createTRPCRouter } from "@/trpc"
import * as C from "./contract"
import { posterFile, savePoster } from "./posters"
import type { createPromotionService } from "./promotions"
import { viewerProcedures } from "./router"

const field = (value: unknown, name: string) => {
  if (value instanceof FormData) value = { [name]: value.get(name) }
  const id = (value as { [key: string]: unknown } | null)?.[name]
  return typeof id === "string" ? id : null
}
const target: AuditTargetOf = ({ input }) => ({ type: "web.association.promotion", id: field(input, "id") })
const owner: AuditTargetOf = ({ input }) => ({ type: "web.association", id: field(input, "associationId") })

export function createAssociationPromotionRouter(
  promotions: ReturnType<typeof createPromotionService>,
  identity: Parameters<typeof viewerProcedures>[0] = async (sub) => ({ name: sub }),
  reserveUpload: (sub: string) => Promise<boolean> = async () => false
) {
  const { scoped, user } = viewerProcedures(identity)
  return createTRPCRouter({
    /** One association's promotions, newest first, for its representatives and the reviewers. */
    list: scoped
      .input(C.promotionListInputSchema)
      .output(C.promotionListSchema)
      .query(({ ctx, input }) => promotions.list(ctx.viewer, input.associationId)),
    get: scoped
      .input(C.refSchema)
      .output(C.promotionSchema)
      .query(({ ctx, input }) => promotions.get(ctx.viewer, input.id)),
    /** Every association's promotions, for reviewers: those to decide first, then by desired date. */
    queue: scoped
      .input(C.promotionQueueSchema)
      .output(C.promotionListSchema)
      .query(({ ctx, input }) => promotions.queue(ctx.viewer, input)),
    // The message, comments and reasons stay in the promotion's own history; the audit keeps who did what to which one.
    create: user
      .meta(audit.full({ fields: ["id", "associationId", "eventId"], target }))
      .input(C.promotionCreateSchema)
      .output(C.refSchema)
      .mutation(async ({ ctx, input }) => {
        const { id, replayed } = await promotions.create(ctx.viewer, input)
        if (replayed) ctx.audit.skip()
        return { id }
      }),
    command: user
      .meta(audit.full({ fields: ["action", "id", "internal", "delivery", "telegramId", "posted"], target }))
      .input(C.promotionCommandSchema)
      .output(C.refSchema)
      .mutation(async ({ ctx, input }) => {
        const { id, associationId, from, to, targets, groups, whatsappGroups, credits, deliveries } =
          await promotions.command(ctx.viewer, input)
        ctx.audit.set({
          target: { type: "web.association.promotion", id },
          before: { associationId, status: from },
          after: {
            associationId,
            status: to,
            targets,
            groups,
            ...(whatsappGroups.length > 0 && { whatsappGroups }),
            ...(credits && { credits }),
            // What the command left in each of the bot's groups. The job's own changes are not in the audit log.
            ...(deliveries && { deliveries }),
          },
        })
        return { id }
      }),
    /** The 15-day rule for groups not confirmed yet: what `approve` and `schedule` would refuse. */
    checkGroups: scoped
      .input(C.promotionCheckGroupsSchema)
      .output(C.promotionCheckResultSchema)
      .query(({ ctx, input }) => promotions.checkGroups(ctx.viewer, input)),
    /** Telegram groups the bot knows, for a reviewer confirming the destinations. */
    searchGroups: scoped
      .input(C.promotionGroupSearchSchema)
      .output(C.promotionGroupListSchema)
      .query(({ ctx, input }) => promotions.searchGroups(ctx.viewer, input.query)),
    /** Telegram and WhatsApp groups to choose for a target, for who asks for promotions: never hidden, and without links. */
    searchTargetGroups: scoped
      .input(C.promotionTargetGroupSearchSchema)
      .output(C.promotionTargetGroupListSchema)
      .query(({ ctx, input }) => promotions.searchTargetGroups(ctx.viewer, input)),
    /** The first date the 15-day rule leaves the chosen groups free, without saying who holds them. */
    firstFreeDate: scoped
      .input(C.promotionFreeDateInputSchema)
      .output(C.promotionFreeDateSchema)
      .query(({ ctx, input }) => promotions.firstFreeDate(ctx.viewer, input)),
    /** Politecnico's exams of the current academic year, public data, by code or name. */
    searchExams: scoped
      .input(C.promotionExamSearchSchema)
      .output(C.promotionExamListSchema)
      .query(({ input }) => promotions.searchExams(input.query, input.courseCode)),
    uploadPoster: scoped
      .meta(audit.minimal({ target: owner }))
      .input(
        z
          .instanceof(FormData)
          .transform((fd) => ({ associationId: fd.get("associationId"), file: fd.get("file") }))
          .pipe(z.object({ associationId: z.uuid(), file: posterFile }))
      )
      .output(z.object({ url: C.httpUrl }))
      .mutation(async ({ ctx, input }) => {
        if (!(await promotions.canRequest(ctx.viewer, input.associationId))) throw new TRPCError({ code: "FORBIDDEN" })
        return savePoster(input.file, ctx.viewer.sub, reserveUpload)
      }),
  })
}
