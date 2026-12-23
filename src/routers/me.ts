import type { Actor } from "@polinetwork/auth-kit"
import { TRPCError } from "@trpc/server"
import { audit } from "@/audit/option"
import { favorites } from "@/favorites"
import { favoritesSchema, setFavoriteInputSchema } from "@/favorites/contract"
import { SCOPE } from "@/idp/policies"
import { createTRPCRouter, policy } from "@/trpc"

/** Any signed-in dashboard account, whatever it may do: each procedure answers about the caller alone. */
const self = policy({ user: { scope: SCOPE.admin } })

function subOf(actor: Actor): string {
  if (actor.kind !== "user") throw new TRPCError({ code: "FORBIDDEN" })
  return actor.sub
}

export const meRouter = createTRPCRouter({
  /**
   * The signed-in dashboard user's own permissions from the access snapshot (RFC v3 §8.2, §11.3).
   * Drives the dashboard UI; the backend still checks every call. Empty while the snapshot is stale.
   */
  access: self.query(({ ctx }) => {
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

  /** The dashboard sections the signed-in account starred for its sidebar, on every device. They open nothing. */
  favorites: createTRPCRouter({
    list: self.output(favoritesSchema).query(({ ctx }) => favorites.list(subOf(ctx.actor))),
    set: self
      .meta(audit.none("The account's own sidebar shortcuts: nobody else sees them, and they open nothing"))
      .input(setFavoriteInputSchema)
      .output(favoritesSchema)
      .mutation(({ ctx, input }) => favorites.set(subOf(ctx.actor), input)),
  }),
})
