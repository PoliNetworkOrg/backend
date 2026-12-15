import { TRPCError } from "@trpc/server"
import { z } from "zod"
import { type AuditTargetOf, audit } from "@/audit/option"
import { SCOPE } from "@/idp/policies"
import { createTRPCRouter, policy } from "@/trpc"
import type { DeliveryOperator } from "./operator"

const idOf = (value: unknown) => {
  const id = (value as { id?: unknown } | null)?.id
  return typeof id === "string" ? id : null
}
const mailTarget: AuditTargetOf = ({ input }) => ({ type: "web.association.mail", id: idOf(input) })

const overviewSchema = z.object({
  open: z.object({ pending: z.number(), leased: z.number(), dispatching: z.number(), unknown: z.number() }),
  oldestUnknownSeconds: z.number().nullable(),
  unknown: z.array(
    z.object({
      id: z.string(),
      attemptId: z.string().nullable(),
      attempts: z.number(),
      dispatchedAt: z.date(),
      ageSeconds: z.number(),
      resendable: z.boolean(),
    })
  ),
  resolved: z.array(
    z.object({
      id: z.string(),
      attemptId: z.string().nullable(),
      state: z.string(),
      resolution: z.enum(["delivered", "not_delivered"]),
      resolvedAt: z.date(),
    })
  ),
})
const snapshotSchema = z.object({
  state: z.string(),
  attempts: z.number(),
  resolution: z.enum(["delivered", "not_delivered"]).nullable(),
})

/**
 * The operator's view of association mail delivery, under `associationPortal.delivery`: the reviewers of the portal
 * (`associations:review` with `admin:access`) see counts, ages and attempt ids, never a recipient or a mail.
 */
export function createAssociationDeliveryRouter(operator: DeliveryOperator, reviewPermission: string) {
  const operatorOnly = policy({ user: { scope: SCOPE.admin, permission: reviewPermission } }).use(({ ctx, next }) => {
    if (ctx.actor.kind !== "user" || !ctx.can("admin:access")) throw new TRPCError({ code: "FORBIDDEN" })
    return next({ ctx: { operatorSub: ctx.actor.sub } })
  })
  return createTRPCRouter({
    overview: operatorOnly.output(overviewSchema).query(() => operator.overview()),
    /**
     * Settles an unknown outcome after checking the provider's message trace for its Message-ID. A resend needs the
     * confirmation that it was not delivered, and permissions read from a fresh access snapshot.
     */
    resolve: operatorOnly
      .meta(audit.full({ fields: ["id", "attemptId", "resolution", "resend"], target: mailTarget }))
      .input(
        z
          .object({
            id: z.uuid(),
            attemptId: z.uuid(),
            resolution: z.enum(["delivered", "not_delivered"]),
            resend: z.boolean().default(false),
          })
          .refine((v) => !v.resend || v.resolution === "not_delivered", {
            message: "Only a confirmed non-delivery can be sent again",
            path: ["resend"],
          })
      )
      .output(snapshotSchema)
      .mutation(async ({ ctx, input }) => {
        if (input.resend && !ctx.access?.status().fresh)
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "Permissions are being refreshed: try the resend again in a moment",
          })
        const result = await operator.resolve({ ...input, by: ctx.operatorSub })
        if (!result.ok)
          throw result.reason === "not_found"
            ? new TRPCError({ code: "NOT_FOUND" })
            : result.reason === "stale"
              ? new TRPCError({ code: "CONFLICT", message: "This attempt is no longer unknown: reload the overview" })
              : new TRPCError({
                  code: "PRECONDITION_FAILED",
                  message: "This mail is no longer kept: it cannot be sent again",
                })
        ctx.audit.set({ before: result.before, after: result.after })
        return result.after
      }),
  })
}
