// The Progetti portal's contract (`web.projectPortal`). Self-contained on purpose: the admin dashboard keeps a copy.
import { z } from "zod"

/** Decides claims, new projects and proposals, together with `admin:access`. Only the IT Lead role holds it. */
export const PROJECT_REVIEW_PERMISSION = "projects:review"
/** Owners per project; phase 6 counts open invitations too. */
export const MAX_PROJECT_OWNERS = 10

/**
 * Why a call failed, in `error.data.reason`; the message says the same in English. Clients map the reason to their own
 * copy.
 */
export const PROJECT_PORTAL_REASONS = [
  /** The account already owns the project. */
  "ALREADY_OWNER",
  /** The account already has a claim on the project waiting for the IT Lead. */
  "CLAIM_OPEN",
  /** The project already has the maximum number of owners. */
  "OWNER_LIMIT",
  /** The request was already decided, withdrawn or closed. */
  "REQUEST_DECIDED",
  /** The request changed since it was read: reload it. */
  "STALE_REVISION",
  /** The account does not own the project (or the owner to remove is not one). */
  "NOT_OWNER",
  "PROJECT_NOT_FOUND",
  /** No such request, or not one the caller may read. */
  "REQUEST_NOT_FOUND",
  /** The verification names a contact that is not one of the projects' Recapiti (any more). */
  "UNLISTED_CONTACT",
  /** No PoliNetwork account uses the address given to add an owner. */
  "ACCOUNT_NOT_FOUND",
  /** Several PoliNetwork accounts use the address: it doesn't say which one is meant. */
  "ACCOUNT_AMBIGUOUS",
  /** The account was merged into another one: sign in again before continuing. */
  "ACCOUNT_MERGED",
  /** PoliNetwork Auth's directory of accounts cannot be read now: try again later. A tRPC `SERVICE_UNAVAILABLE`. */
  "DIRECTORY_UNAVAILABLE",
] as const
export const projectPortalReasonSchema = z.enum(PROJECT_PORTAL_REASONS)
export type ProjectPortalReason = z.infer<typeof projectPortalReasonSchema>

export const PROJECT_REQUEST_KINDS = ["claim", "creation", "change"] as const
export const PROJECT_REQUEST_STATUSES = ["draft", "submitted", "approved", "rejected", "withdrawn", "closed"] as const
export const PROJECT_OWNER_SOURCES = ["claim", "creation", "operator", "invite"] as const
/** The same kinds as `projectResourceKinds` in the database schema. */
export const PROJECT_RESOURCE_KINDS = [
  "web",
  "telegram",
  "windows",
  "macos",
  "linux",
  "android",
  "ios",
  "source",
] as const

export const projectRequestKindSchema = z.enum(PROJECT_REQUEST_KINDS)
export const projectRequestStatusSchema = z.enum(PROJECT_REQUEST_STATUSES)
export const projectOwnerSourceSchema = z.enum(PROJECT_OWNER_SOURCES)
export type ProjectRequestKind = z.infer<typeof projectRequestKindSchema>
export type ProjectRequestStatus = z.infer<typeof projectRequestStatusSchema>
export type ProjectOwnerSource = z.infer<typeof projectOwnerSourceSchema>

const storedText = <T extends z.ZodType<string>>(schema: T) =>
  schema
    .refine((value) => !value.includes("\u0000"), "Text cannot contain NUL characters")
    .refine((value) => value.isWellFormed(), "Text must be valid Unicode")
const httpUrl = storedText(z.url().max(2048)).refine((s) => /^https?:\/\//i.test(s), "Use an HTTP or HTTPS link")
const digitCount = (value: string) => value.replace(/\D/g, "").length

/** An international number WhatsApp can open (`wa.me/<digits>`): a leading +, then digits and spaces. */
export const whatsappNumberSchema = z
  .string()
  .trim()
  .max(40)
  .regex(/^\+[0-9 ]+$/)
  .refine((value) => digitCount(value) >= 8 && digitCount(value) <= 15)
/**
 * The projects' Recapiti: where a requester writes to prove a project is theirs. Set by the IT Lead, apart from the
 * associations' ones; none until set.
 */
export const projectSupportContactsSchema = z.object({
  emails: z
    .array(z.email().max(320))
    .max(5)
    .refine((values) => new Set(values.map((value) => value.toLowerCase())).size === values.length),
  whatsapp: z
    .array(whatsappNumberSchema)
    .max(5)
    .refine((values) => new Set(values.map((value) => value.replace(/\D/g, ""))).size === values.length),
})
export type ProjectSupportContacts = z.infer<typeof projectSupportContactsSchema>

/**
 * How a requester proves a project is theirs: an address or a number to be contacted at, or a message they wrote to
 * one of the projects' Recapiti (`to`, accepted only while it is one). Only the requester and the IT Lead read it.
 */
export const projectVerificationSchema = z.discriminatedUnion("method", [
  z.object({ method: z.literal("email"), email: z.email().max(320) }),
  z.object({
    method: z.literal("phone"),
    phone: z
      .string()
      .trim()
      .max(40)
      .regex(/^\+?[0-9(). -]+$/)
      .refine((value) => {
        const digits = digitCount(value)
        return digits >= 6 && digits <= 15
      }),
  }),
  z.object({
    method: z.literal("message"),
    channel: z.enum(["email", "whatsapp"]),
    to: storedText(z.string().trim().max(320)),
  }),
])
export type ProjectVerification = z.infer<typeof projectVerificationSchema>

/** A way to use or get a project, as the website shows it. */
export const projectResourceSchema = z.object({
  id: z.number().int(),
  kind: z.enum(PROJECT_RESOURCE_KINDS),
  url: z.string(),
  labelIt: z.string().nullable(),
  labelEn: z.string().nullable(),
})

/**
 * What a creation or a change proposes (phase 3, PoliNetworkOrg/backend#249): never the category or the order, which
 * only Web › Projects sets. `slug` only for a new project.
 */
export const projectContentSchema = z.object({
  title: storedText(z.string().trim().min(1).max(200)),
  slug: z.string().max(100).optional(),
  descriptionIt: storedText(z.string().trim().max(20000)),
  descriptionEn: storedText(z.string().trim().max(20000)),
  link: httpUrl.nullable(),
  logo: httpUrl.nullable(),
  resources: z
    .array(
      z.object({
        kind: z.enum(PROJECT_RESOURCE_KINDS),
        url: httpUrl,
        labelIt: storedText(z.string().trim().max(60)).nullable(),
        labelEn: storedText(z.string().trim().max(60)).nullable(),
      })
    )
    .max(30),
})
export type ProjectContent = z.infer<typeof projectContentSchema>

/** A project as the website publishes it, without its category and order. */
const publishedFields = {
  id: z.number().int(),
  title: z.string(),
  slug: z.string(),
  descriptionIt: z.string(),
  descriptionEn: z.string(),
  logo: z.string().nullable(),
  link: z.string().nullable(),
}
/** The viewer's claim on a project still waiting for the IT Lead. */
const openClaimSchema = z.object({ id: z.uuid(), revision: z.number().int() }).nullable()

export const directorySchema = z.array(
  z.object({
    ...publishedFields,
    /** Whether anyone manages it: who does is shown only to its owners and to the IT Lead. */
    hasOwners: z.boolean(),
    /** The viewer owns it. */
    mine: z.boolean(),
    openClaim: openClaimSchema,
  })
)
export type ProjectDirectory = z.infer<typeof directorySchema>

export const ownerSchema = z.object({
  sub: z.string(),
  name: z.string(),
  source: projectOwnerSourceSchema,
  since: z.string(),
})
export type ProjectOwner = z.infer<typeof ownerSchema>
/** The IT Lead's view of an owner: also the account's address, to tell accounts apart. */
export const reviewOwnerSchema = ownerSchema.extend({ email: z.string().nullable(), addedBy: z.string() })

export const projectDetailSchema = z.object({
  ...publishedFields,
  resources: z.array(projectResourceSchema),
  hasOwners: z.boolean(),
  /** The viewer owns it. */
  mine: z.boolean(),
  /** For its owners and the IT Lead only; null for everyone else. */
  owners: z.array(ownerSchema).nullable(),
  /** The project's open proposal (phase 3), for its owners only. */
  openChange: z
    .object({ id: z.uuid(), status: projectRequestStatusSchema, revision: z.number().int(), updatedAt: z.string() })
    .nullable(),
  openClaim: openClaimSchema,
})
export type ProjectDetail = z.infer<typeof projectDetailSchema>

/** A request as its requester reads it, verification included. */
export const myRequestSchema = z.object({
  id: z.uuid(),
  kind: projectRequestKindSchema,
  status: projectRequestStatusSchema,
  /** Null for a creation not yet approved, and once the project is deleted. */
  projectId: z.number().int().nullable(),
  projectTitle: z.string().nullable(),
  message: z.string(),
  /**
   * Null once the request no longer waits: cleared at once when it is withdrawn or closed, and 30 days after it is
   * approved or rejected.
   */
  verification: projectVerificationSchema.nullable(),
  /** The IT Lead's reason for a rejection, or why the request was closed. */
  decisionReason: z.string().nullable(),
  revision: z.number().int(),
  submittedAt: z.string().nullable(),
  decidedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
})
export type MyProjectRequest = z.infer<typeof myRequestSchema>

export const mineSchema = z.object({
  projects: z.array(
    z.object({
      id: z.number().int(),
      title: z.string(),
      slug: z.string(),
      logo: z.string().nullable(),
      source: projectOwnerSourceSchema,
      since: z.string(),
    })
  ),
  /** Newest first. */
  requests: z.array(myRequestSchema),
})
export type ProjectMine = z.infer<typeof mineSchema>

export const requesterIdentitySchema = z.object({
  givenName: z.string().optional(),
  familyName: z.string().optional(),
  nameVerified: z.boolean().optional(),
})
const accountSchema = z.object({ sub: z.string(), name: z.string() })
/** A request in the IT Lead's queue: never the verification, which only `review.get` returns. */
export const reviewItemSchema = z.object({
  id: z.uuid(),
  kind: projectRequestKindSchema,
  status: projectRequestStatusSchema,
  projectId: z.number().int().nullable(),
  projectTitle: z.string().nullable(),
  requester: accountSchema,
  revision: z.number().int(),
  submittedAt: z.string().nullable(),
  decidedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
})
export const reviewListSchema = z.array(reviewItemSchema)
export const reviewDetailSchema = myRequestSchema.extend({
  requester: accountSchema.extend({ email: z.string().nullable(), identity: requesterIdentitySchema.optional() }),
  decidedBy: accountSchema.nullable(),
  /** The project as it is now, with its owners; null once deleted (or for a creation not yet approved). */
  project: z
    .object({
      id: z.number().int(),
      title: z.string(),
      slug: z.string(),
      logo: z.string().nullable(),
      owners: z.array(reviewOwnerSchema),
    })
    .nullable(),
})
export type ProjectReviewItem = z.infer<typeof reviewItemSchema>
export type ProjectReviewDetail = z.infer<typeof reviewDetailSchema>

// Inputs.
const requestId = z.uuid().transform((id) => id.toLowerCase())
const projectId = z.number().int().positive()
const revision = z.number().int().nonnegative()
export const projectRefSchema = z.object({ projectId })
export const requestRefSchema = z.object({ id: requestId })
export const claimSchema = z.object({
  projectId,
  /** Who the requester is and why the project is theirs. */
  message: storedText(z.string().trim().min(1).max(1000)),
  verification: projectVerificationSchema,
})
export const withdrawSchema = z.object({ id: requestId, revision })
export const reviewFilterSchema = z
  .object({ kind: projectRequestKindSchema.optional(), status: projectRequestStatusSchema.optional() })
  .optional()
export const approveSchema = z.object({ id: requestId, revision })
export const rejectSchema = z.object({
  id: requestId,
  revision,
  /** Shown to the requester. */
  reason: storedText(z.string().trim().min(1).max(4000)),
})
export const addOwnerSchema = z.object({ projectId, email: z.email().max(320) })
export const removeOwnerSchema = z.object({ projectId, sub: z.string().min(1).max(200) })
/** What a decision or a change of owners returns: the request or the project it acted on. */
export const requestResultSchema = z.object({ id: z.uuid(), status: projectRequestStatusSchema, revision: z.number() })
