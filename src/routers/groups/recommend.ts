import { z } from "zod"
import { parseCourseLabel } from "@/groups/matchers/courses"
import { recommendForContext, recommendPopular, recommendRelated } from "@/groups/recommendations"
import { publicData } from "@/idp/policies"
import { createTRPCRouter, policy } from "@/trpc"

/* Groups to recommend (README.md, "Recommendations"). Nothing a caller says here is stored, logged or counted. */

const platform = z.enum(["tg", "wa"])

/** What the caller knows of the student, e.g. from the page or from their browser. */
const context = z.object({
  /** A course code of Politecnico, or a course label: `didattica.<school>.<level>.<course>`. */
  course: z.union([
    z.int().positive(),
    z
      .string()
      .max(128)
      .refine((label) => parseCourseLabel(label) !== null, "not a course label"),
  ]),
  /** A campus label, e.g. `leonardo`. */
  campus: z.string().trim().min(1).max(64).optional(),
  lang: z.enum(["it", "en"]).optional(),
  /** Only this study year's exams, and the electives open to it. */
  studyYear: z.int().min(1).max(6).optional(),
  /** The academic year of enrolment, by its first calendar year: 2026 for 2026/27. The current one unless given. */
  cohort: z.int().min(2000).max(2100).optional(),
})

export default createTRPCRouter({
  /** A course's sections, in the order to show them. `limit` is the most groups or exams of each section. */
  forContext: policy(publicData)
    .input(z.object({ context, limit: z.int().min(1).max(100).optional() }))
    .query(({ input }) => recommendForContext(input)),

  /** The groups related to one through its exams, most specific first. */
  related: policy(publicData)
    .input(
      z.object({
        platform,
        groupId: z.int(),
        context: context.optional(),
        limit: z.int().min(1).max(50).default(10),
      })
    )
    .query(({ input }) => recommendRelated(input)),

  /** The groups with the most clicks on their short link lately: a course's, or the `extra` ones. Often empty. */
  popular: policy(publicData)
    .input(
      z.object({
        context: context.optional(),
        platform: platform.optional(),
        limit: z.int().min(1).max(50).default(10),
      })
    )
    .query(({ input }) => recommendPopular(input)),
})
