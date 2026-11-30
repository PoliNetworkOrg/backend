import { TRPCError } from "@trpc/server"
import { SCOPE } from "@/idp/policies"
import { createTRPCRouter, policy } from "@/trpc"

export const meRouter = createTRPCRouter({
  /**
   * The signed-in dashboard user's own permissions from the access snapshot (RFC v3 §8.2, §11.3).
   * Drives the dashboard UI; the backend still checks every call. Empty while the snapshot is stale.
   */
  access: policy({ user: { scope: SCOPE.admin } }).query(({ ctx }) => {
    if (ctx.actor.kind !== "user") throw new TRPCError({ code: "FORBIDDEN" })
    const subject = ctx.access?.subjectBySub(ctx.actor.sub)
    const index = ctx.access?.current() ?? null
    return {
      sub: ctx.actor.sub,
      telegramId: ctx.actor.telegramId,
      permissions: index && subject ? index.permissions(subject) : [],
      stale: !(ctx.access?.status().fresh ?? false),
    }
  }),

  /**
   * The signed-in dashboard user's effective IdP roles (inherited ones included), with their display names, e.g. for
   * an email signature: Presidente, Direttivo, Capo Admin. Empty while the snapshot is stale.
   */
  roles: policy({ user: { scope: SCOPE.admin } }).query(({ ctx }) => {
    if (ctx.actor.kind !== "user") throw new TRPCError({ code: "FORBIDDEN" })
    const subject = ctx.access?.subjectBySub(ctx.actor.sub)
    const index = ctx.access?.current() ?? null
    const names = new Map(index?.catalog().roles.map((role) => [role.key, role.name]))
    const keys = index && subject ? index.roles(subject) : []
    return {
      roles: keys.map((key) => ({ key, name: names.get(key) ?? key })),
      stale: !(ctx.access?.status().fresh ?? false),
    }
  }),
})
