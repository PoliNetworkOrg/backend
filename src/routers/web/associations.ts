import { TRPCError } from "@trpc/server"
import z from "zod"
import { associationEvents, associationStore } from "@/associations"
import { httpUrl, linkSchema } from "@/associations/contract"
import { audit } from "@/audit/option"
import { dashboard, publicData } from "@/idp/policies"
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
})

const publicAssociation = z.object({ id: z.number(), name: z.string() })
const upcomingEventSchema = z.object({
  id: z.uuid(),
  /** Cancelled events stay on the calendar, marked as such, until they would have ended. */
  status: z.enum(["approved", "cancelled"]),
  /** The association's public ID, as in `getAllAssociations`; null for PoliNetwork's own event. */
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
