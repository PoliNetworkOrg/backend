import { TRPCError } from "@trpc/server"
import z from "zod"
import { associationEvents, associationStore, courseCatalogue } from "@/associations"
import { httpUrl, linkSchema, publicContactSchema } from "@/associations/contract"
import { catalogueWithin } from "@/associations/courses"
import { audit } from "@/audit/option"
import { dashboard, publicData } from "@/idp/policies"
import { logger } from "@/logger"
import { createTRPCRouter, policy } from "@/trpc"

const associationLinksSchema = z.object({
  email: z.email().nullable(),
  website: z.url().nullable(),
  facebook: z.url().nullable(),
  instagram: z.url().nullable(),
  tiktok: z.url().nullable(),
  x: z.url().nullable(),
  youtube: z.url().nullable(),
  telegram: z.url().nullable(),
  linkedin: z.url().nullable(),
  spotify: z.url().nullable(),
})

const associationSchema = z.object({
  id: z.number(),
  name: z.string(),
  descriptionIt: z.string(),
  descriptionEn: z.string(),
  logo: z.string().nullable(),
  links: associationLinksSchema,
  extraLinks: z.array(linkSchema).optional(),
  /** The Polimi courses the published profile names. */
  courses: z
    .array(
      z.object({
        code: z.number(),
        name: z.string(),
        level: z.enum(["bachelor", "master", "single-cycle"]),
        school: z.enum(["auic", "icat", "3i", "design"]),
        /** "96/23" (current) or "270" (older): the same degree can be listed under both, with different codes. */
        regulation: z.string(),
      })
    )
    .optional(),
  /** The association refers to every course ("trasversale"). */
  crossProgramme: z.boolean().optional(),
  campuses: z.array(z.string()).optional(),
  /** The published profile's public contacts, by function. */
  contacts: z
    .array(publicContactSchema.pick({ function: true, label: true, email: true, name: true, phone: true }))
    .optional(),
})

const publicAssociation = z.object({ id: z.number(), name: z.string() })
const upcomingEventSchema = z.object({
  id: z.uuid(),
  /** Cancelled events stay on the calendar, marked as such, until they would have ended. */
  status: z.enum(["approved", "cancelled"]),
  /** The public profile ID, when the organizer has one. */
  associationId: z.number().nullable(),
  associationName: z.string(),
  coOrganizers: z.array(publicAssociation),
  title: z.string(),
  descriptionIt: z.string(),
  descriptionEn: z.string(),
  startsAt: z.string(),
  endsAt: z.string().nullable(),
  online: z.boolean(),
  venue: z.string(),
  campus: z.null(),
  link: z.string().nullable(),
  poster: z.string().nullable(),
})

/** The legacy writes always refuse, so nothing to record: associations change through `associationPortal`. */
const retiredAudit = audit.none(
  "Retired: always refused. Associations change through associationPortal, which is audited."
)

export default createTRPCRouter({
  /** Approved and cancelled association events that are not over yet, soonest first. */
  getUpcomingEvents: policy(publicData)
    .output(z.array(upcomingEventSchema))
    .query(() => associationEvents.upcoming()),

  getAllAssociations: policy(publicData)
    .output(z.array(associationSchema))
    .query(async () => {
      const records = await associationStore.published()
      // Course names are joined here, from the published profile only: a profile under review names none.
      // The list never depends on it: when the catalogue cannot be read, or takes too long, the courses are left out (not emptied), and
      // every association is still listed.
      const named = records.some((r) => r.published?.courses.length)
        ? await catalogueWithin(courseCatalogue()).catch((error: unknown) => {
            logger.warn({ err: error }, "Course catalogue unavailable: associations listed without their courses")
            return null
          })
        : []
      const byCode = new Map((named ?? []).map((c) => [c.code, c]))
      return records
        .filter((r) => r.status !== "archived" && r.legacyId !== null)
        .sort((a, b) => (a.legacyId ?? 0) - (b.legacyId ?? 0))
        .map((r) => {
          const p = r.published as NonNullable<typeof r.published>
          // Public output must never fail for the whole list because of one odd stored value.
          const links = p.links.filter((l) => linkSchema.safeParse(l).success)
          const first = (key: string) => links.find((l) => l.platform === key)?.url ?? null
          return {
            id: r.legacyId as number,
            name: p.name,
            descriptionIt: p.descriptionIt,
            descriptionEn: p.descriptionEn,
            logo: p.logo && httpUrl.safeParse(p.logo).success ? p.logo : null,
            links: {
              email: p.email && z.email().safeParse(p.email).success ? p.email : null,
              website: first("website"),
              facebook: first("facebook"),
              instagram: first("instagram"),
              tiktok: first("tiktok"),
              x: first("x"),
              youtube: first("youtube"),
              telegram: first("telegram"),
              linkedin: first("linkedin"),
              spotify: first("spotify"),
            },
            extraLinks: links,
            courses:
              named === null && p.courses.length
                ? undefined
                : p.courses.flatMap((code) => {
                    const course = byCode.get(code)
                    return course
                      ? [
                          {
                            code,
                            name: course.name,
                            level: course.level,
                            school: course.school,
                            regulation: course.regulation,
                          },
                        ]
                      : []
                  }),
            crossProgramme: p.crossProgramme,
            campuses: p.campuses,
            contacts: p.contacts.flatMap((stored) => {
              const { data } = publicContactSchema.safeParse(stored)
              return data
                ? [
                    {
                      function: data.function,
                      label: data.label,
                      email: data.email,
                      name: data.name,
                      phone: data.phone,
                    },
                  ]
                : []
            }),
          }
        })
    }),

  addAssociation: policy(dashboard("web:content:write"))
    .meta(retiredAudit)
    .input(z.unknown())
    .mutation(() => retired()),
  editAssociation: policy(dashboard("web:content:write"))
    .meta(retiredAudit)
    .input(z.unknown())
    .mutation(() => retired()),
  editAssociationLinks: policy(dashboard("web:content:write"))
    .meta(retiredAudit)
    .input(z.unknown())
    .mutation(() => retired()),
  deleteAssociation: policy(dashboard("web:content:write"))
    .meta(retiredAudit)
    .input(z.unknown())
    .mutation(() => retired()),
})

function retired(): never {
  throw new TRPCError({
    code: "PRECONDITION_FAILED",
    message: "Use the Associations registry to review and publish changes. The legacy editor is retired.",
  })
}
