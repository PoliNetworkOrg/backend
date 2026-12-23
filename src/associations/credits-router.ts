import { type AuditTargetOf, audit } from "@/audit/option"
import { createTRPCRouter } from "@/trpc"
import * as C from "./contract"
import type { createCreditService } from "./credits"
import { viewerProcedures } from "./router"

const text = (input: unknown, field: string) => {
  const value = (input as { [key: string]: unknown } | null)?.[field]
  return typeof value === "string" ? value : null
}
const account: AuditTargetOf = ({ input }) => ({
  type: "web.association.credits",
  id: text(input, "associationId"),
})
const semester: AuditTargetOf = ({ input }) => ({ type: "web.association.creditPeriod", id: text(input, "period") })
const rules: AuditTargetOf = () => ({ type: "web.association.creditRules", id: null })

/** Promotion credits. Reasons stay in the association's ledger, which it reads: the audit has the rest. */
export function createAssociationCreditRouter(
  credits: ReturnType<typeof createCreditService>,
  identity: Parameters<typeof viewerProcedures>[0] = async (sub) => ({ name: sub })
) {
  const { scoped, user } = viewerProcedures(identity)
  return createTRPCRouter({
    /** The rules in force, for every signed-in account: representatives see what a promotion costs. */
    rules: scoped.output(C.creditRulesSchema).query(() => credits.rules()),
    /** One association's balances and movements, for its representatives, operators, reviewers and credit managers. */
    account: scoped
      .input(C.creditAccountInputSchema)
      .output(C.creditAccountSchema)
      .query(({ ctx, input }) => credits.account(ctx.viewer, input.associationId)),
    /** Every registered association's balances and the semesters opened, for credit managers, as the rest. */
    overview: scoped.output(C.creditOverviewSchema).query(({ ctx }) => credits.overview(ctx.viewer)),
    saveRules: user
      .meta(audit.full({ fields: [], target: rules }))
      .input(C.creditSaveRulesSchema)
      .output(C.creditRulesSchema)
      .mutation(async ({ ctx, input }) => {
        const saved = await credits.saveRules(ctx.viewer, input.rules, input.from)
        if (saved.changed) ctx.audit.set({ before: saved.before, after: saved.rules })
        else ctx.audit.skip()
        return saved.rules
      }),
    openPeriod: user
      .meta(audit.full({ fields: ["period"], target: semester }))
      .input(C.creditOpenPeriodSchema)
      .output(C.creditOpenPeriodResultSchema)
      .mutation(async ({ ctx, input }) => {
        const { changed, ...result } = await credits.openPeriod(ctx.viewer, input)
        const { alreadyOpen, granted, bonus, sanctioned } = result
        // Opened again with nothing left to give, it changed nothing.
        if (input.dryRun || (alreadyOpen && !changed.length)) ctx.audit.skip()
        else {
          for (const id of changed)
            ctx.audit.add({ action: "associationCredits.renew", target: { type: "web.association.credits", id } })
          ctx.audit.set({ after: { alreadyOpen, granted, bonus, sanctioned } })
        }
        return result
      }),
    adjust: user
      .meta(audit.full({ fields: ["associationId", "bucket", "amount"], target: account }))
      .input(C.creditAdjustSchema)
      .output(C.creditAccountInputSchema)
      .mutation(async ({ ctx, input }) => {
        const done = await credits.adjust(ctx.viewer, input)
        // Already recorded: the first answer was lost.
        if (done) {
          const { associationId: _, ...after } = done
          ctx.audit.set({ after })
        } else ctx.audit.skip()
        return { associationId: input.associationId }
      }),
    sanction: user
      .meta(audit.full({ fields: ["associationId"], target: account }))
      .input(C.creditSanctionInputSchema)
      .output(C.creditAccountInputSchema)
      .mutation(async ({ ctx, input }) => {
        const done = await credits.sanction(ctx.viewer, input)
        // Already recorded: the first answer was lost.
        if (done) {
          const { associationId: _, ...after } = done
          ctx.audit.set({ after })
        } else ctx.audit.skip()
        return { associationId: input.associationId }
      }),
  })
}
