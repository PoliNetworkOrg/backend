// The Progetti portal's contract (`web.projectPortal`). Self-contained on purpose: the admin dashboard keeps a copy.
import { z } from "zod"

/** Decides claims, new projects and proposals, together with `admin:access`. Only the IT Lead role holds it. */
export const PROJECT_REVIEW_PERMISSION = "projects:review"
/** Owners per project, open invitations included. */
export const MAX_PROJECT_OWNERS = 10
/** How long an invitation to become an owner can be accepted. */
export const PROJECT_INVITE_DAYS = 14
/** Invitations an account may send in a day, across projects. */
export const MAX_DAILY_PROJECT_INVITES = 20
/** New projects an account may have open at once, drafts and waiting ones together. */
export const MAX_OPEN_CREATIONS = 10
/** An owner-uploaded logo: PNG or JPEG only, checked by its bytes. */
export const MAX_PROJECT_LOGO_BYTES = 1024 * 1024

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
  /** Another project already uses the slug. */
  "DUPLICATE_SLUG",
  /** The logo is not a PNG or JPEG image (by its bytes, whatever its declared type), or cannot be read. */
  "INVALID_LOGO_TYPE",
  /** The logo is larger than 1 MiB. */
  "LOGO_TOO_LARGE",
  /**
   * The content names a logo that is neither one uploaded for this request (`uploadLogo`) nor, for a change, the
   * project's current one.
   */
  "LOGO_NOT_UPLOADED",
  /** The request was sent to the IT Lead: a change is withdrawn back to a draft before it is edited again. */
  "REQUEST_SUBMITTED",
  /** A new project is sent without a verification. */
  "VERIFICATION_REQUIRED",
  /** A new project is sent without a message for the IT Lead. */
  "MESSAGE_REQUIRED",
  /** A new project or a change is sent with an empty Italian or English description. */
  "DESCRIPTION_REQUIRED",
  /** The proposal changes nothing of what the website shows. */
  "NO_CHANGES",
  /** The account already has as many new projects open (drafts or waiting) as it may. */
  "OPEN_REQUEST_LIMIT",
  /** No open invitation has this token: it expired, was revoked or used, or its project was deleted. */
  "INVITE_NOT_FOUND",
  /** The project already has an open invitation to this address. */
  "INVITE_OPEN",
  /**
   * This address was invited to the project in the last day, or the account sent as many invitations today as it may
   * (`MAX_DAILY_PROJECT_INVITES`). A tRPC `TOO_MANY_REQUESTS`.
   */
  "INVITE_LIMIT",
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
 * A project's address on the website, `/progetti/<slug>`: lowercase kebab-case with at least one letter. The same rule
 * as `projectSlugSchema` in `src/utils/slug.ts`.
 */
export const projectSlugSchema = z
  .string()
  .max(100)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Use lowercase kebab-case")
  .regex(/[a-z]/, "Use at least one letter")

/**
 * What a creation or a change proposes (phase 3, PoliNetworkOrg/backend#249): never the category or the order, which
 * only Web › Projects sets. `slug` only for a new project, a suggestion the IT Lead may replace; left out, it is
 * generated from the title on approval. `logo` is an image uploaded with `uploadLogo` for the request, or for a change
 * the project's current logo.
 */
export const projectContentSchema = z.object({
  title: storedText(z.string().trim().min(1).max(200)),
  slug: projectSlugSchema.optional(),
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

export const projectCountsSchema = z.object({ total: z.int().nonnegative(), withOwners: z.int().nonnegative() })
export type ProjectCounts = z.infer<typeof projectCountsSchema>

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
  /** The title a creation or a change proposes; null for a claim. */
  proposedTitle: z.string().nullable(),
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

/** What a change proposes: a project's content without its slug. */
export const publishedContentSchema = projectContentSchema.omit({ slug: true })
export type PublishedProjectContent = z.infer<typeof publishedContentSchema>
/**
 * Content as the backend returns it: a proposal, or what the website shows, which Web › Projects saves with looser rules
 * (a link that is not an http(s) address, say), so the output checks only the shape.
 */
export const storedContentSchema = z.object({
  title: z.string(),
  slug: z.string().optional(),
  descriptionIt: z.string(),
  descriptionEn: z.string(),
  link: z.string().nullable(),
  logo: z.string().nullable(),
  resources: z.array(
    z.object({
      kind: z.enum(PROJECT_RESOURCE_KINDS),
      url: z.string(),
      labelIt: z.string().nullable(),
      labelEn: z.string().nullable(),
    })
  ),
})
const storedPublishedSchema = storedContentSchema.omit({ slug: true })

/**
 * A request with what it proposes: for its requester, and for a change also for the project's owners, who share it.
 */
export const requestDetailSchema = myRequestSchema.extend({
  /** What a creation or a change proposes; null for a claim. */
  content: storedContentSchema.nullable(),
  /** For a submitted or decided change: the published content it was sent against. */
  base: storedPublishedSchema.nullable(),
  /** For a creation the IT Lead found to be an existing project: that project, now claimed. */
  duplicateOf: z.number().int().nullable(),
  /** For a change still a draft: what the website shows now, which the editor sends back as `startedFrom`. */
  published: storedPublishedSchema.nullish(),
})
export type ProjectRequestDetail = z.infer<typeof requestDetailSchema>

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
  /** The title a creation or a change proposes; null for a claim. */
  proposedTitle: z.string().nullable(),
  requester: accountSchema,
  revision: z.number().int(),
  submittedAt: z.string().nullable(),
  decidedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
})
export const reviewListSchema = z.array(reviewItemSchema)
export const reviewDetailSchema = requestDetailSchema.extend({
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
  /** For a change: what the website shows now, which direct edits may have changed since `base`. */
  published: storedPublishedSchema.nullable(),
  /**
   * For a claim opened by accepting an invitation, with an account that doesn't use the invited address or that was
   * removed from the owners since: the address and who invited it. Null for every other request.
   */
  invite: z
    .object({
      email: z.string(),
      invitedBy: accountSchema,
      createdAt: z.string(),
      /** The requester was removed from the project's owners after the invitation was sent. */
      removedOwner: z.boolean(),
    })
    .nullable(),
})
export type ProjectReviewItem = z.infer<typeof reviewItemSchema>
export type ProjectReviewDetail = z.infer<typeof reviewDetailSchema>

/**
 * What the Home lists for an account (`home`). New kinds may ship backend-first (PoliNetworkOrg/backend#251 adds
 * `invite.pending`): clients keep a kind they don't know, with a generic sentence, instead of dropping it.
 *
 * - `request.submitted`: the viewer's claim or new project, waiting for the IT Lead.
 * - `request.rejected`: the viewer's claim or new project, rejected in the last 30 days (`decisionReason` says why).
 * - `creation.draft`: a new project the viewer started and hasn't sent.
 * - `change.draft`: a proposal for one of the viewer's projects, not sent yet.
 * - `change.submitted`: a proposal for one of the viewer's projects, waiting for the IT Lead.
 * - `change.rejected`: a proposal for one of the viewer's projects the IT Lead sent back, a draft again with its reason.
 * - `invite.pending`: an open invitation to manage a project, sent to the viewer's address. The link to accept it is only
 *   in the email (`requestId` is null); accepted with this account, it makes the viewer an owner at once, or opens a
 *   claim if they were removed from the owners since it was sent.
 */
export const PROJECT_HOME_ITEM_KINDS = [
  "request.submitted",
  "request.rejected",
  "creation.draft",
  "change.draft",
  "change.submitted",
  "change.rejected",
  "invite.pending",
] as const
/**
 * How soon an item needs the viewer, in the order the Home lists them: `action` waits on them (a proposal sent back),
 * `todo` is theirs to finish (a draft), `info` waits on someone else or only reports an outcome.
 */
export const PROJECT_HOME_URGENCIES = ["action", "todo", "info"] as const
/** Where a project's proposal stands: `rejected` is a draft the IT Lead sent back, with its `decisionReason`. */
export const PROJECT_CHANGE_STATES = ["draft", "submitted", "rejected"] as const
export const projectHomeItemKindSchema = z.enum(PROJECT_HOME_ITEM_KINDS)
export const projectHomeUrgencySchema = z.enum(PROJECT_HOME_URGENCIES)
export const projectChangeStateSchema = z.enum(PROJECT_CHANGE_STATES)
export type ProjectHomeItemKind = z.infer<typeof projectHomeItemKindSchema>
export type ProjectHomeUrgency = z.infer<typeof projectHomeUrgencySchema>
export type ProjectChangeState = z.infer<typeof projectChangeStateSchema>

export const homeItemSchema = z.object({
  kind: projectHomeItemKindSchema,
  /** The project it concerns; null for a new project not approved yet (or a project since deleted). */
  projectId: z.number().int().nullable(),
  /** The request to open; null for an item that is not a request. */
  requestId: z.uuid().nullable(),
  /** The request's kind, when the item is one; tells a claim from a new project. */
  requestKind: projectRequestKindSchema.nullable(),
  /** The project's title, or for a new project the title it proposes. */
  title: z.string().nullable(),
  /** When it happened: last saved for a draft, sent for a request waiting, decided for a rejection. */
  at: z.string(),
  urgency: projectHomeUrgencySchema,
})
export type ProjectHomeItem = z.infer<typeof homeItemSchema>

export const homeSchema = z.object({
  /** By urgency (`action`, `todo`, `info`), then newest first. */
  items: z.array(homeItemSchema),
  /** The projects the viewer owns, all online, by title, with their open proposal. */
  projects: z.array(
    z.object({
      id: z.number().int(),
      title: z.string(),
      slug: z.string(),
      logo: z.string().nullable(),
      since: z.string(),
      /** The project's open proposal; null when the website shows it as it is, with nothing pending. */
      change: z
        .object({ id: z.uuid(), state: projectChangeStateSchema, revision: z.number().int(), at: z.string() })
        .nullable(),
    })
  ),
  /** For the IT Lead (`admin:access` with `projects:review`) only: requests waiting, by kind. Null for everyone else. */
  counters: z.object({ claims: z.number().int(), creations: z.number().int(), changes: z.number().int() }).nullable(),
})
export type ProjectHome = z.infer<typeof homeSchema>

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
export const approveSchema = z.object({
  id: requestId,
  revision,
  /** For a new project: its slug, instead of the one the requester suggested or one generated from the title. */
  slug: projectSlugSchema.optional(),
})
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

const messageText = storedText(z.string().trim().max(1000))
/**
 * A new project, saved as a draft under the id the browser generated: the same call again saves it again, and a retry
 * of one already saved answers as it did. A draft may lack the message, the verification and the descriptions; `submit`
 * needs them all. `revision` is the draft's, when it already exists.
 */
export const saveCreationSchema = z.object({
  id: requestId,
  content: projectContentSchema,
  /** Who the requester is and why the project is theirs, for the IT Lead. */
  message: messageText,
  verification: projectVerificationSchema.nullish(),
  revision: revision.optional(),
})
/**
 * Published content sent back as it was read: only its shape is checked (see `storedContentSchema`), and that it can be
 * saved.
 */
const startedFromSchema = z.object({
  title: storedText(z.string()),
  descriptionIt: storedText(z.string()),
  descriptionEn: storedText(z.string()),
  link: storedText(z.string()).nullable(),
  logo: storedText(z.string()).nullable(),
  resources: z.array(
    z.object({
      kind: z.enum(PROJECT_RESOURCE_KINDS),
      url: storedText(z.string()),
      labelIt: storedText(z.string()).nullable(),
      labelEn: storedText(z.string()).nullable(),
    })
  ),
})
/**
 * The project's single open proposal, created or updated by any of its owners. `revision` is the proposal's, when one
 * is open; the slug cannot be proposed (and is ignored).
 */
export const saveChangeSchema = z.object({
  projectId,
  content: publishedContentSchema,
  /**
   * The published content the editor started from: `published` in a draft's `request`, the project as read otherwise. A
   * field of `content` equal to it is untouched and follows the website; any other is proposed. Without it, the backend
   * works out what changed from what it knows.
   */
  startedFrom: startedFromSchema.optional(),
  revision: revision.optional(),
})
/** Sends a draft creation or change to the IT Lead. */
export const submitSchema = z.object({ id: requestId, revision })
/** The IT Lead finds that a new project already exists: the request becomes a claim on it. */
export const markDuplicateSchema = z.object({ id: requestId, revision, projectId })
export const markDuplicateResultSchema = requestResultSchema.extend({
  /** The claim the request became, waiting for the IT Lead; null when the requester already manages the project. */
  claim: requestResultSchema.nullable(),
})
/**
 * A logo uploaded for a draft: saved in its content at once. `uploadLogo` takes form data: `requestId`, `file` and,
 * optionally, `revision`, the draft's as the client read it (`STALE_REVISION` when it changed since).
 */
export const uploadLogoResultSchema = z.object({ url: httpUrl, revision: z.number().int() })

/** An invitation's token, as the email's link carries it. */
const inviteToken = z.string().min(32).max(128)
/** Invites an address to manage a project: any owner of it, or the IT Lead. */
export const createInviteSchema = z.object({ projectId, email: z.email().max(320) })
export const inviteRefSchema = z.object({ id: requestId })
export const invitationRefSchema = z.object({ token: inviteToken })
/**
 * Accepts an invitation. With the account that uses the invited address the viewer becomes an owner at once and the
 * rest is ignored; with any other account, or one removed from the owners since the invitation was sent, it opens a
 * claim for the IT Lead, which needs `verification` (as `claim` does) and keeps `message`, or a sentence saying it came
 * from an invitation.
 */
export const acceptInviteSchema = z.object({
  token: inviteToken,
  verification: projectVerificationSchema.nullish(),
  message: messageText.optional(),
})

/** An open invitation, for the project's owners and the IT Lead (`invites.list`, `invites.create`). */
export const projectInviteSchema = z.object({
  id: z.uuid(),
  projectId: z.number().int(),
  /** The invited address, in full: only the project's owners and the IT Lead read it. */
  email: z.string(),
  invitedBy: accountSchema,
  expiresAt: z.string(),
  createdAt: z.string(),
})
export type ProjectInvite = z.infer<typeof projectInviteSchema>
export const revokeInviteResultSchema = z.object({ id: z.uuid(), projectId: z.number().int() })

/** What the landing page shows of an open invitation (`invitation`): never the token or the full address. */
export const invitationSchema = z.object({
  projectId: z.number().int(),
  title: z.string(),
  slug: z.string(),
  logo: z.string().nullable(),
  /** The invited address, masked (`m•••@polimi.it`), to tell which account to accept with. */
  email: z.string(),
  /** The name of whoever invited. */
  invitedBy: z.string(),
  expiresAt: z.string(),
  /**
   * The signed-in account uses the invited address: accepting makes it an owner at once. Otherwise, and whenever
   * `removedOwner`, accepting opens a claim for the IT Lead, with a verification.
   */
  addressMatches: z.boolean(),
  /** The viewer was removed from the project's owners after the invitation was sent. */
  removedOwner: z.boolean(),
  /** The viewer already owns the project: accepting fails with `ALREADY_OWNER`. */
  mine: z.boolean(),
})
export type ProjectInvitation = z.infer<typeof invitationSchema>

export const PROJECT_INVITE_OUTCOMES = ["owner", "claim"] as const
export const acceptInviteResultSchema = z.object({
  projectId: z.number().int(),
  /** `owner`: the viewer manages the project now. `claim`: the IT Lead decides `request`. */
  outcome: z.enum(PROJECT_INVITE_OUTCOMES),
  /** The claim the acceptance opened; null when the viewer became an owner. */
  request: myRequestSchema.nullable(),
})
export type ProjectInviteAcceptance = z.infer<typeof acceptInviteResultSchema>
