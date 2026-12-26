import { TRPCError } from "@trpc/server"
import { z } from "zod"
import { audit } from "@/audit/option"
import { DB } from "@/db"
import { examsByCourse, examsOfGroup } from "@/groups/catalogue"
import { ChangeRefused, linkExam, settleExamSuggestions, unlinkExam } from "@/groups/changes"
import { authorOf } from "@/idp/author"
import { dashboard } from "@/idp/policies"
import { createTRPCRouter, policy } from "@/trpc"

/* Which exams a group is for (README.md, "Exam links"). */

const group = z.object({ platform: z.enum(["tg", "wa"]), groupId: z.int() })
const examCode = z.string().regex(/^\d{6}$/, "an exam code has six digits")

export default createTRPCRouter({
  /** A course's exams by track, study year and elective group, each with its groups. Null for a course without any. */
  byCourse: policy(dashboard("admin:access"))
    .input(
      z.object({
        courseCode: z.int().positive(),
        /** The newest loaded year that has the course unless given. */
        academicYear: z.int().optional(),
      })
    )
    .query(({ input }) => examsByCourse(DB, input)),

  forGroup: policy(dashboard("admin:access"))
    .input(group)
    .query(({ input }) => examsOfGroup(DB, input)),

  /** Links a group to an exam by hand, or changes the course of its link. */
  link: policy(dashboard("groups:labels:write"))
    .meta(audit.full())
    .input(
      group.extend({
        examCode,
        /** Only for a group that is one course's edition of an exam other courses share. */
        courseCode: z.int().positive().nullable().default(null),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const { platform, groupId, examCode, courseCode } = input
      const { sub } = authorOf(ctx.actor)
      ctx.audit.set({ target: { type: `${platform}.group`, id: groupId } })
      const link = await DB.transaction(async (tx) => {
        const link = await linkExam(tx, { platform, groupId }, { examCode, courseCode, source: "manual" }, sub)
        await settleExamSuggestions(tx, { platform, groupId }, [examCode], "accepted", sub)
        return link
      }).catch((error) => {
        if (error instanceof ChangeRefused)
          throw new TRPCError({ code: "NOT_FOUND", message: error.message, cause: error })
        throw error
      })
      if (!link.changed) ctx.audit.skip()
      ctx.audit.set({ before: link.before ?? undefined, after: link.after })
      return { platform, groupId, ...link.after }
    }),

  /** Also rejects the suggestion the link came from, so the matchers don't propose it again. */
  unlink: policy(dashboard("groups:labels:write"))
    .meta(audit.full())
    .input(group.extend({ examCode }))
    .mutation(async ({ input, ctx }) => {
      const { platform, groupId, examCode } = input
      const { sub } = authorOf(ctx.actor)
      ctx.audit.set({ target: { type: `${platform}.group`, id: groupId } })
      const removed = await DB.transaction(async (tx) => {
        const removed = await unlinkExam(tx, { platform, groupId }, examCode)
        if (removed) await settleExamSuggestions(tx, { platform, groupId }, [examCode], "rejected", sub)
        return removed
      })
      // The group may not have had the exam: then nothing changed.
      if (!removed) ctx.audit.skip()
      else ctx.audit.set({ before: removed })
      return { removed: removed !== null }
    }),
})
