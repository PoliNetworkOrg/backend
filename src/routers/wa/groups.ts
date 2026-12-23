import { eq } from "drizzle-orm"
import { z } from "zod"
import { audit } from "@/audit/option"
import { DB, SCHEMA } from "@/db"
import { dashboard } from "@/idp/policies"
import { createTRPCRouter, policy } from "@/trpc"
import { countVisibility, VisibilitySchema } from "@/utils/count"

const GROUPS = SCHEMA.WA.waGroups

export default createTRPCRouter({
  getAll: policy(dashboard("admin:access")).query(async () => {
    const results = await DB.select().from(GROUPS)
    return results
  }),

  /** How many groups `getAll` lists, by whether students can find them. */
  visibility: policy(dashboard("admin:access"))
    .output(VisibilitySchema)
    .query(() => countVisibility(GROUPS)),

  getById: policy(dashboard("admin:access"))
    .input(
      z.object({
        id: z.number(),
      })
    )
    .query(async ({ input }) => {
      const res = await DB.select()
        .from(GROUPS)
        .limit(1)
        .where((t) => eq(t.id, input.id))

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
      const res = await DB.select()
        .from(GROUPS)
        .limit(1)
        .where((t) => eq(t.link, input.inviteLink))

      if (res.length === 0) return null
      return res[0]
    }),

  add: policy(dashboard("wa:groups:manage"))
    .meta(audit.full())
    .input(
      z.object({
        title: z.string(),
        link: z.url({ hostname: /^chat\.whatsapp\.com$/ }),
        hide: z.boolean().default(false),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const [created] = await DB.insert(GROUPS).values(input).returning()
      ctx.audit.set({ target: { type: "wa.group", id: created.id, label: created.title }, after: created })
      return created
    }),

  modify: policy(dashboard("wa:groups:manage"))
    .meta(audit.full())
    .input(
      z.object({
        id: z.number(),
        title: z.string(),
        link: z.url({ hostname: /^chat\.whatsapp\.com$/ }),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const { id, ...values } = input
      const [before] = await DB.select().from(GROUPS).where(eq(GROUPS.id, id)).limit(1)
      const [updated] = await DB.update(GROUPS).set(values).where(eq(GROUPS.id, id)).returning()
      // An unknown group changed nothing.
      if (!updated) ctx.audit.skip()
      ctx.audit.set({
        target: { type: "wa.group", id, label: updated?.title ?? before?.title },
        before,
        after: updated,
      })
      return updated
    }),

  delete: policy(dashboard("wa:groups:manage"))
    .meta(audit.full())
    .input(
      z.object({
        id: z.number(),
      })
    )
    .output(z.boolean())
    .mutation(async ({ input, ctx }) => {
      const rows = await DB.delete(GROUPS).where(eq(GROUPS.id, input.id)).returning()
      ctx.audit.set({ target: { type: "wa.group", id: input.id, label: rows[0]?.title }, before: rows[0] })
      return rows.length === 1
    }),

  setHide: policy(dashboard("wa:groups:manage"))
    .meta(audit.full())
    .input(
      z.object({
        id: z.number(),
        hide: z.boolean(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const [before] = await DB.select({ hide: GROUPS.hide }).from(GROUPS).where(eq(GROUPS.id, input.id)).limit(1)
      const rows = await DB.update(GROUPS).set({ hide: input.hide }).where(eq(GROUPS.id, input.id)).returning()
      ctx.audit.set({
        target: { type: "wa.group", id: input.id, label: rows[0]?.title },
        before,
        after: rows[0] && { hide: rows[0].hide },
      })

      return rows.length === 1
    }),
})
