import { and, eq, getTableColumns, inArray, type SQL } from "drizzle-orm"
import { z } from "zod"
import { audit } from "@/audit/option"
import { DB, SCHEMA } from "@/db"
import { joinLinkOf, syncedCode, withJoinUrl } from "@/groups/join-urls"
import { shortLinks } from "@/groups/short-links"
import { dashboard } from "@/idp/policies"
import { createTRPCRouter, policy } from "@/trpc"
import { countVisibility, VisibilitySchema } from "@/utils/count"
import { announce } from "@/websocket/live"

const GROUPS = SCHEMA.WA.waGroups
const REPORTS = SCHEMA.WEB.groupLinkReports
const JOIN_LINKS = SCHEMA.COMMON.groupJoinLinks

/** The groups with their short URLs, once mapped with `withJoinUrl`. */
const selectGroups = () =>
  DB.select({ ...getTableColumns(GROUPS), joinCode: syncedCode(GROUPS.link) })
    .from(GROUPS)
    .leftJoin(JOIN_LINKS, joinLinkOf("wa", GROUPS.id))

async function readGroup(where: SQL) {
  const [group] = await selectGroups().where(where).limit(1)
  return group ? withJoinUrl(group) : null
}

type Tx = Parameters<Parameters<typeof DB.transaction>[0]>[0]

/** Whether two links open the same group: the invite code, whatever the query or a trailing slash. */
function isSameInvite(a: string | null, b: string | null) {
  const [first, second] = [a, b].map((link) => {
    if (!link || !URL.canParse(link)) return link
    const { hostname, pathname } = new URL(link)
    return `${hostname}${pathname.replace(/\/$/, "")}`
  })
  return first === second
}

/** Resolves the open reports of a group's broken link, now replaced by `link`; one about `link` itself stays open. */
async function resolveBrokenLinkReports(tx: Tx, groupId: number, link: string | null) {
  const open = await tx
    .select({ id: REPORTS.id, reportedLink: REPORTS.reportedLink, inviteLink: REPORTS.inviteLink })
    .from(REPORTS)
    .where(
      and(
        eq(REPORTS.type, "wa"),
        eq(REPORTS.groupId, groupId),
        eq(REPORTS.reportType, "broken_link"),
        eq(REPORTS.status, "pending")
      )
    )
    .orderBy(REPORTS.id)
    .for("update")
  const fixed = open.filter((report) => !isSameInvite(report.inviteLink ?? report.reportedLink, link))
  if (fixed.length > 0)
    await tx
      .update(REPORTS)
      .set({ status: "resolved" })
      .where(
        inArray(
          REPORTS.id,
          fixed.map((report) => report.id)
        )
      )
  return fixed
}

export default createTRPCRouter({
  getAll: policy(dashboard("admin:access")).query(async () => {
    const results = await selectGroups()
    return results.map(withJoinUrl)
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
    .query(({ input }) => readGroup(eq(GROUPS.id, input.id))),

  getByInviteLink: policy(dashboard("admin:access"))
    .input(
      z.object({
        inviteLink: z.url(),
      })
    )
    .query(({ input }) => readGroup(eq(GROUPS.link, input.inviteLink))),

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
      shortLinks.changed()
      return created
    }),

  /** A new link also resolves the group's open reports of the broken one (README.md, "Groups"). */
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
      const { before, updated, resolved } = await DB.transaction(async (tx) => {
        const [before] = await tx.select().from(GROUPS).where(eq(GROUPS.id, id)).for("update")
        const [updated] = await tx.update(GROUPS).set(values).where(eq(GROUPS.id, id)).returning()
        const replaced = before && updated && !isSameInvite(before.link, updated.link)
        const resolved = replaced ? await resolveBrokenLinkReports(tx, id, updated.link) : []
        return { before, updated, resolved }
      })
      // An unknown group changed nothing.
      if (!updated) ctx.audit.skip()
      ctx.audit.set({
        target: { type: "wa.group", id, label: updated?.title ?? before?.title },
        before,
        after: updated,
      })
      for (const report of resolved)
        ctx.audit.add({
          action: "web.reports.resolve",
          target: { type: "web.report", id: report.id, label: report.reportedLink },
        })
      if (resolved.length > 0) announce("web.reports")
      if (updated) shortLinks.changed()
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
      if (rows.length > 0) shortLinks.changed()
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
