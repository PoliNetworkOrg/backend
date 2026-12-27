import { and, eq, sql } from "drizzle-orm"
import { z } from "zod"
import { audit } from "@/audit/option"
import { DB, SCHEMA } from "@/db"
import { env } from "@/env"
import { groupAndLabel, tagGroup } from "@/groups/changes"
import { missingCohorts } from "@/groups/cohorts"
import { currentAcademicYear } from "@/groups/ranking"
import { authorOf } from "@/idp/author"
import { dashboard } from "@/idp/policies"
import { createTRPCRouter, policy } from "@/trpc"

const GROUP_LABELS = SCHEMA.COMMON.groupLabels
const TG_RELATIONS = SCHEMA.TG.tgGroupLabelRelations
const WA_RELATIONS = SCHEMA.WA.waGroupLabelRelations

export const groupLabel = z.string().min(1).max(128)
const label = groupLabel
const groupType = z.enum(["tg", "wa"])
// type GroupLabel = z.infer<typeof groupLabel>

export default createTRPCRouter({
  getAll: policy(dashboard("admin:access")).query(async () => {
    const results = await DB.select().from(GROUP_LABELS)

    return results
  }),

  /** The courses without a visible group for a cohort, this academic year's unless given (README.md, "Rollover"). */
  missingCohorts: policy(dashboard("admin:access"))
    .input(z.object({ academicYear: z.int().min(2000).max(2098).optional() }).optional())
    .query(({ input }) =>
      missingCohorts(DB, input?.academicYear ?? currentAcademicYear(new Date(), env.GROUPS_ACADEMIC_YEAR_SWITCH))
    ),

  create: policy(dashboard("groups:labels:write"))
    .meta(audit.full())
    .input(
      z.object({
        label,
        description: z.string().optional(),
        color: z.string().regex(/^#[0-9A-Fa-f]{6}$/),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const { label, description, color } = input
      const author = authorOf(ctx.actor)

      const result = await DB.insert(GROUP_LABELS)
        .values({
          label,
          description,
          color,
          createdBySub: author.sub,
        })
        .returning()

      ctx.audit.set({ target: { type: "groups.label", id: result[0].id, label }, after: result[0] })
      return result
    }),

  delete: policy(dashboard("groups:labels:write"))
    .meta(audit.full())
    .input(
      z.object({
        label,
      })
    )
    .mutation(async ({ input, ctx }) => {
      const { label } = input

      const labelRow = await DB.select({ id: GROUP_LABELS.id })
        .from(GROUP_LABELS)
        .where(eq(GROUP_LABELS.label, label))
        .limit(1)
      if (!labelRow.length) {
        // Nothing to delete, so nothing changed.
        ctx.audit.skip()
        return []
      }
      const labelId = labelRow[0].id

      const [[tgCount], [waCount]] = await Promise.all([
        DB.select({ count: sql<string>`count(*)` }).from(TG_RELATIONS).where(eq(TG_RELATIONS.labelId, labelId)),
        DB.select({ count: sql<string>`count(*)` }).from(WA_RELATIONS).where(eq(WA_RELATIONS.labelId, labelId)),
      ])
      const groupCount = Number(tgCount?.count ?? 0) + Number(waCount?.count ?? 0)
      if (groupCount > 0) {
        throw new Error(
          `This label is still assigned to ${groupCount} group${groupCount === 1 ? "" : "s"}. Remove it from them before deleting.`
        )
      }

      const result = await DB.delete(GROUP_LABELS).where(eq(GROUP_LABELS.label, label)).returning()
      ctx.audit.set({ target: { type: "groups.label", id: labelId, label }, before: result[0] })
      return result
    }),

  modify: policy(dashboard("groups:labels:write"))
    .meta(audit.full())
    .input(
      z.object({
        label,
        newLabel: label.optional(),
        description: z.string().optional(),
        color: z
          .string()
          .regex(/^#[0-9A-Fa-f]{6}$/)
          .optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const { label, newLabel, description, color } = input
      const author = authorOf(ctx.actor)

      const [before] = await DB.select().from(GROUP_LABELS).where(eq(GROUP_LABELS.label, label)).limit(1)
      const result = await DB.update(GROUP_LABELS)
        .set({
          label: newLabel,
          description,
          color,
          legacyModifiedByTgId: null,
          updatedBySub: author.sub,
          updatedAt: new Date(),
        })
        .where(eq(GROUP_LABELS.label, label))
        .returning()

      // An unknown label changed nothing.
      if (result.length === 0) ctx.audit.skip()
      ctx.audit.set({
        target: { type: "groups.label", id: result[0]?.id ?? before?.id ?? null, label: newLabel ?? label },
        before,
        after: result[0],
      })
      return result
    }),

  tagGroup: policy(dashboard("groups:labels:write"))
    .meta(audit.full())
    .input(
      z.object({
        groupId: z.number(),
        type: groupType,
        label,
      })
    )
    .mutation(async ({ input, ctx }) => {
      const { groupId, type, label } = input
      ctx.audit.set({ target: { type: `${type}.group`, id: groupId } })

      const result = await tagGroup(DB, { platform: type, groupId }, label)
      // The group may have had the label: then nothing changed.
      if (result.length === 0) ctx.audit.skip()
      else ctx.audit.set({ after: { label } })
      return result
    }),

  untagGroup: policy(dashboard("groups:labels:write"))
    .meta(audit.full())
    .input(
      z.object({
        groupId: z.number(),
        type: groupType,
        label,
      })
    )
    .mutation(async ({ input, ctx }) => {
      const { groupId, type, label } = input
      ctx.audit.set({ target: { type: `${type}.group`, id: groupId } })

      const { labelId } = await groupAndLabel(DB, { platform: type, groupId }, label)

      const result =
        type === "tg"
          ? await DB.delete(TG_RELATIONS)
              .where(and(eq(TG_RELATIONS.groupId, groupId), eq(TG_RELATIONS.labelId, labelId)))
              .returning()
          : await DB.delete(WA_RELATIONS)
              .where(and(eq(WA_RELATIONS.groupId, groupId), eq(WA_RELATIONS.labelId, labelId)))
              .returning()
      // The group may not have had the label: then nothing changed.
      if (result.length === 0) ctx.audit.skip()
      else ctx.audit.set({ before: { label } })
      return result
    }),
})
