import { createHash, randomBytes, randomUUID } from "node:crypto"
import { TRPCError } from "@trpc/server"
import {
  and,
  arrayContains,
  asc,
  count,
  desc,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  max,
  ne,
  not,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm"
import { alias } from "drizzle-orm/pg-core"
import { imageKind, normalizeLogo } from "@/associations/router"
import type { DB } from "@/db"
import { mergedSubjects } from "@/db/schema/common/account-merges"
import { projectInvites, projectMail, projectOwners, projectRequests } from "@/db/schema/web/project-portal"
import { projectResources, projects } from "@/db/schema/web/projects"
import { lockAccountMerge } from "@/idp/account-merge-lock"
import { logger } from "@/logger"
import { violatedUnique } from "@/utils/db"
import { ReasonError } from "@/utils/reason"
import { freeSlug, projectSlugFromTitle } from "@/utils/slug"
import {
  MAX_DAILY_PROJECT_INVITES,
  MAX_OPEN_CREATIONS,
  MAX_PROJECT_LOGO_BYTES,
  MAX_PROJECT_OWNERS,
  type MyProjectRequest,
  PROJECT_INVITE_DAYS,
  type ProjectChangeState,
  type ProjectContent,
  type ProjectCounts,
  type ProjectDetail,
  type ProjectDirectory,
  type ProjectHome,
  type ProjectHomeItem,
  type ProjectHomeItemKind,
  type ProjectHomeUrgency,
  type ProjectInvitation,
  type ProjectInvite,
  type ProjectInviteAcceptance,
  type ProjectMine,
  type ProjectOwner,
  type ProjectOwnerSource,
  type ProjectPortalReason,
  type ProjectRequestDetail,
  type ProjectRequestKind,
  type ProjectRequestStatus,
  type ProjectReviewDetail,
  type ProjectReviewItem,
  type ProjectSupportContacts,
  type ProjectVerification,
  type PublishedProjectContent,
  whatsappNumberSchema,
} from "./contract"
import { logoDiscarder } from "./logos"
import { decisionMail, inviteMail, type QueuedProjectMail } from "./mail"

/** Who is calling. `reviewer`: the IT Lead, with `admin:access` and `projects:review`. Owners hold no permission. */
export type Viewer = { sub: string; reviewer: boolean }
/** An account's name, address and name parts as PoliNetwork Auth's directory knows them. */
export type Identity = (sub: string) => Promise<{
  name: string
  email?: string
  identity?: { givenName?: string; familyName?: string; nameVerified?: boolean }
}>
/** The account that uses an address in PoliNetwork Auth, for an owner the IT Lead adds; null when none does. */
export type FindAccount = (email: string) => Promise<{ sub: string; name: string; email: string | null } | null>
export type SupportContactStore = {
  get(): Promise<ProjectSupportContacts>
  /**
   * The contacts as `tx` sees them, under a lock `replace` waits for until `tx` commits: a claim naming one is saved
   * only while it is listed.
   */
  getShared(tx: Tx): Promise<ProjectSupportContacts>
  /** Saves the contacts and returns the ones they replaced, read under the same lock. */
  replace(
    value: ProjectSupportContacts,
    actor: string
  ): Promise<{ before: ProjectSupportContacts; after: ProjectSupportContacts }>
}

/** Where owner-uploaded logos live: Azure Blob Storage in production, memory in tests. */
export type LogoStorage = {
  upload(bytes: Buffer, extension: string, mime: string): Promise<{ url: string }>
  remove(url: string): Promise<void>
}

type Database = typeof DB
export type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0]
type Reader = Pick<Database, "select">
type Request = typeof projectRequests.$inferSelect

const OPEN_STATUSES: ProjectRequestStatus[] = ["draft", "submitted"]
/** Requests and projects an account's `mine` lists at most. */
const MINE_LIMIT = 200
/** Decided requests the queue lists after the submitted ones. */
const QUEUE_DECIDED_LIMIT = 300
/** A rejected claim or new project stays on its requester's Home this long after the decision. */
const HOME_REJECTED_DAYS = 30

/** How soon each Home item needs the viewer: a new kind must say. */
const HOME_URGENCY: Record<ProjectHomeItemKind, ProjectHomeUrgency> = {
  "change.rejected": "action",
  "invite.pending": "action",
  "creation.draft": "todo",
  "change.draft": "todo",
  "request.submitted": "info",
  "request.rejected": "info",
  "change.submitted": "info",
}
const URGENCY_RANK: Record<ProjectHomeUrgency, number> = { action: 0, todo: 1, info: 2 }
const homeItem = (
  kind: ProjectHomeItemKind,
  at: Date,
  fields: Partial<Pick<ProjectHomeItem, "projectId" | "requestId" | "requestKind" | "title">>
): ProjectHomeItem => ({
  kind,
  projectId: fields.projectId ?? null,
  requestId: fields.requestId ?? null,
  requestKind: fields.requestKind ?? null,
  title: fields.title ?? null,
  at: at.toISOString(),
  urgency: HOME_URGENCY[kind],
})
/** By urgency, then newest first. */
const byUrgency = (a: ProjectHomeItem, b: ProjectHomeItem) =>
  URGENCY_RANK[a.urgency] - URGENCY_RANK[b.urgency] ||
  b.at.localeCompare(a.at) ||
  (a.requestId ?? "").localeCompare(b.requestId ?? "")

/**
 * Where an open proposal stands. A rejected change is a draft again, with the IT Lead's reason, until it is sent
 * again (`submit` clears the reason); a change taken back from the queue is a draft without one.
 */
const changeState = (row: {
  status: ProjectRequestStatus
  decisionReason: string | null
  submittedAt: Date | null
  decidedAt: Date | null
  updatedAt: Date | null
  createdAt: Date
}): { state: ProjectChangeState; at: Date } => {
  if (row.status === "submitted") return { state: "submitted", at: row.submittedAt ?? row.createdAt }
  if (row.decisionReason !== null) return { state: "rejected", at: row.decidedAt ?? row.updatedAt ?? row.createdAt }
  return { state: "draft", at: row.updatedAt ?? row.createdAt }
}

const STATUS_OF: Record<
  ProjectPortalReason,
  "BAD_REQUEST" | "FORBIDDEN" | "NOT_FOUND" | "CONFLICT" | "TOO_MANY_REQUESTS" | "SERVICE_UNAVAILABLE"
> = {
  ALREADY_OWNER: "CONFLICT",
  CLAIM_OPEN: "CONFLICT",
  OWNER_LIMIT: "CONFLICT",
  REQUEST_DECIDED: "CONFLICT",
  STALE_REVISION: "CONFLICT",
  NOT_OWNER: "FORBIDDEN",
  PROJECT_NOT_FOUND: "NOT_FOUND",
  REQUEST_NOT_FOUND: "NOT_FOUND",
  UNLISTED_CONTACT: "BAD_REQUEST",
  ACCOUNT_NOT_FOUND: "NOT_FOUND",
  DUPLICATE_SLUG: "CONFLICT",
  INVALID_LOGO_TYPE: "BAD_REQUEST",
  LOGO_TOO_LARGE: "BAD_REQUEST",
  LOGO_NOT_UPLOADED: "BAD_REQUEST",
  REQUEST_SUBMITTED: "CONFLICT",
  VERIFICATION_REQUIRED: "BAD_REQUEST",
  MESSAGE_REQUIRED: "BAD_REQUEST",
  DESCRIPTION_REQUIRED: "BAD_REQUEST",
  NO_CHANGES: "BAD_REQUEST",
  OPEN_REQUEST_LIMIT: "CONFLICT",
  INVITE_NOT_FOUND: "NOT_FOUND",
  INVITE_OPEN: "CONFLICT",
  INVITE_LIMIT: "TOO_MANY_REQUESTS",
  ACCOUNT_AMBIGUOUS: "CONFLICT",
  ACCOUNT_MERGED: "CONFLICT",
  DIRECTORY_UNAVAILABLE: "SERVICE_UNAVAILABLE",
}
const MESSAGES: Record<ProjectPortalReason, string> = {
  ALREADY_OWNER: "This account already manages the project",
  CLAIM_OPEN: "A request to manage this project is already waiting for the IT Lead",
  OWNER_LIMIT: `A project can have at most ${MAX_PROJECT_OWNERS} owners`,
  REQUEST_DECIDED: "The request was already decided, withdrawn or closed",
  STALE_REVISION: "The request changed in the meantime. Reload it before continuing.",
  NOT_OWNER: "This account does not manage the project",
  PROJECT_NOT_FOUND: "Project not found",
  REQUEST_NOT_FOUND: "Request not found",
  UNLISTED_CONTACT: "Choose one of the projects' contacts",
  ACCOUNT_NOT_FOUND: "No account uses this address",
  DUPLICATE_SLUG: "Another project already uses this slug",
  INVALID_LOGO_TYPE: "Choose a valid PNG or JPEG logo up to 4 megapixels",
  LOGO_TOO_LARGE: "The logo can be at most 1 MiB",
  LOGO_NOT_UPLOADED: "Upload the logo through the portal",
  REQUEST_SUBMITTED: "The request is waiting for the IT Lead",
  VERIFICATION_REQUIRED: "Say how the IT Lead can verify that the project is yours",
  MESSAGE_REQUIRED: "Write a message for the IT Lead",
  DESCRIPTION_REQUIRED: "Write both the Italian and the English description",
  NO_CHANGES: "The proposal changes nothing",
  OPEN_REQUEST_LIMIT: `An account can have at most ${MAX_OPEN_CREATIONS} new projects open`,
  INVITE_NOT_FOUND: "Invitation expired, revoked or already used",
  INVITE_OPEN: "This address already has an invitation to the project",
  INVITE_LIMIT: "Too many invitations: try again tomorrow",
  ACCOUNT_AMBIGUOUS:
    "More than one account uses this address: ask the person to claim the project from the portal, then approve their request",
  ACCOUNT_MERGED: "This account was merged. Sign in again before continuing.",
  DIRECTORY_UNAVAILABLE: "The account directory is unavailable",
}

/** Fails a call with a stable reason (`error.data.reason`), which clients map to their own copy. */
export function fail(reason: ProjectPortalReason, code = STATUS_OF[reason]): never {
  const message = MESSAGES[reason]
  throw new TRPCError({ code, message, cause: new ReasonError(reason, message) })
}

const iso = (date: Date | null) => date?.toISOString() ?? null
const updatedOf = (row: { updatedAt: Date | null; createdAt: Date }) => (row.updatedAt ?? row.createdAt).toISOString()
const sameNumber = (a: string, b: string) => a.replace(/\D/g, "") === b.replace(/\D/g, "")
const ownerTarget = (projectId: number, sub: string, label?: string) => ({
  type: "web.project.owner",
  id: `${projectId}:${sub}`,
  label,
})
const requestTarget = (id: string, label?: string | null) => ({ type: "web.project.request", id, label })
/** An invitation, named by its project: never by its address. */
const inviteTarget = (id: string, label: string) => ({ type: "web.project.invite", id, label })
const projectTarget = (id: number, label: string) => ({ type: "web.project", id, label })
type AuditTarget = { type: string; id: string | number; label?: string | null }
/** What an approval records besides the request: the owner it added and the project it created or changed. */
type ApproveAudit = {
  owner: AuditTarget | null
  project: { action: "create" | "update"; target: AuditTarget } | null
}
/** What the audit log keeps of a request: never the message or the requester's contact details. */
const auditState = (row: Pick<Request, "kind" | "status" | "projectId" | "revision">) => ({
  kind: row.kind,
  status: row.status,
  projectId: row.projectId,
  revision: row.revision,
})

const publishedColumns = {
  id: projects.id,
  title: projects.title,
  slug: projects.slug,
  descriptionIt: projects.descriptionIt,
  descriptionEn: projects.descriptionEn,
  logo: projects.logo,
  link: projects.link,
}
const requestColumns = {
  id: projectRequests.id,
  kind: projectRequests.kind,
  status: projectRequests.status,
  projectId: projectRequests.projectId,
  projectTitle: projects.title,
  proposedTitle: sql<string | null>`${projectRequests.content}->>'title'`,
  requesterSub: projectRequests.requesterSub,
  message: projectRequests.message,
  verification: projectRequests.verification,
  decisionReason: projectRequests.decisionReason,
  decidedBy: projectRequests.decidedBy,
  revision: projectRequests.revision,
  submittedAt: projectRequests.submittedAt,
  decidedAt: projectRequests.decidedAt,
  createdAt: projectRequests.createdAt,
  updatedAt: projectRequests.updatedAt,
}
/** A request with what it proposes, for its readers' detail. */
const detailColumns = {
  ...requestColumns,
  content: projectRequests.content,
  base: projectRequests.base,
  duplicateOf: projectRequests.duplicateOf,
}
type RequestRow = {
  id: string
  kind: ProjectRequestKind
  status: ProjectRequestStatus
  projectId: number | null
  projectTitle: string | null
  proposedTitle: string | null
  requesterSub: string
  message: string
  verification: ProjectVerification | null
  decisionReason: string | null
  decidedBy: string | null
  revision: number
  submittedAt: Date | null
  decidedAt: Date | null
  createdAt: Date
  updatedAt: Date | null
}
const myRequest = (row: RequestRow): MyProjectRequest => ({
  id: row.id,
  kind: row.kind,
  status: row.status,
  projectId: row.projectId,
  projectTitle: row.projectTitle,
  proposedTitle: row.proposedTitle,
  message: row.message,
  verification: row.verification,
  decisionReason: row.decisionReason,
  revision: row.revision,
  submittedAt: iso(row.submittedAt),
  decidedAt: iso(row.decidedAt),
  createdAt: row.createdAt.toISOString(),
  updatedAt: updatedOf(row),
})

type DetailRow = RequestRow & {
  content: ProjectContent | null
  base: ProjectContent | null
  duplicateOf: number | null
}
const requestDetail = (row: DetailRow): ProjectRequestDetail => ({
  ...myRequest(row),
  content: row.content,
  // A draft keeps its base for `submit`: only what was sent says what it was sent against.
  base: row.status !== "draft" && row.base ? published(row.base) : null,
  duplicateOf: row.duplicateOf,
})
/** A change draft as its owners edit it: as `submit` would send it now, with what the website shows (`live`). */
const draftDetail = (row: DetailRow, live: PublishedProjectContent): ProjectRequestDetail => ({
  ...requestDetail({ ...row, content: row.content && rebased(row.content, row.base, live) }),
  published: live,
})
/** A request's row as `myRequest` reads it, from the row a write returned. */
const rowDetail = (row: Request, projectTitle: string | null): DetailRow => ({
  ...row,
  projectTitle,
  proposedTitle: row.content?.title ?? null,
})

/** The fields a proposal may change, in a fixed order, so that two contents compare by their JSON. */
const published = (c: PublishedProjectContent): PublishedProjectContent => ({
  title: c.title,
  descriptionIt: c.descriptionIt,
  descriptionEn: c.descriptionEn,
  link: c.link,
  logo: c.logo,
  resources: c.resources.map((r) => ({ kind: r.kind, url: r.url, labelIt: r.labelIt, labelEn: r.labelEn })),
})
const proposed = (c: ProjectContent): ProjectContent => ({
  ...published(c),
  ...(c.slug === undefined ? {} : { slug: c.slug }),
})
const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const sameVerification = (a: ProjectVerification | null, b: ProjectVerification | null) =>
  sameJson(a && Object.entries(a).sort(), b && Object.entries(b).sort())

/** The fields `review.approve` copies to the project when a change proposes them. */
const SCALAR_FIELDS = ["title", "descriptionIt", "descriptionEn", "link", "logo"] as const
/** What a change proposes, field by field: the resources, an ordered list, are one. */
const CONTENT_FIELDS = [...SCALAR_FIELDS, "resources"] as const
type ContentField = (typeof CONTENT_FIELDS)[number]
/**
 * A field as it is compared: Web › Projects saves text with the whitespace around it, which a proposal's inputs trim, so
 * that alone is never a change.
 */
const comparable = (content: PublishedProjectContent, field: ContentField) =>
  field === "resources"
    ? published(content).resources.map((r) => ({ ...r, labelIt: r.labelIt?.trim(), labelEn: r.labelEn?.trim() }))
    : content[field]?.trim()
const sameField = (a: PublishedProjectContent, b: PublishedProjectContent, field: ContentField) =>
  sameJson(comparable(a, field), comparable(b, field))
/** `from` with the fields `take` picks as `other` has them. */
const takeFields = (
  from: PublishedProjectContent,
  other: PublishedProjectContent,
  take: (field: ContentField) => boolean
): PublishedProjectContent =>
  published({
    ...from,
    ...Object.fromEntries(CONTENT_FIELDS.filter(take).map((field) => [field, other[field]])),
  })
/**
 * A change draft brought up to what the website shows (`live`): the fields it leaves as they were when it was prepared
 * (`base`) follow the direct edits made since, and the ones it changes keep what it proposes, even where a direct edit
 * changed them too (the review then compares the two). Without a base, every field that differs from `live` is proposed.
 */
const rebased = (
  content: PublishedProjectContent,
  base: PublishedProjectContent | null,
  live: PublishedProjectContent
) => takeFields(content, live, (field) => sameField(content, base ?? live, field))
/**
 * The base a saved draft keeps: `live` for a new one, and for the fields that propose nothing any more; for the others,
 * what they were first prepared against.
 */
const baseOf = (
  content: PublishedProjectContent,
  base: PublishedProjectContent | null,
  live: PublishedProjectContent
) => (base ? takeFields(base, live, (field) => sameField(content, live, field)) : live)
/** Whether two change drafts propose the same: the same fields, each with the same value. */
const sameProposal = (
  a: { content: PublishedProjectContent; base: PublishedProjectContent },
  b: { content: PublishedProjectContent; base: PublishedProjectContent }
) =>
  CONTENT_FIELDS.every((field) => {
    const untouched = sameField(a.content, a.base, field)
    return untouched === sameField(b.content, b.base, field) && (untouched || sameField(a.content, b.content, field))
  })
/** What the website shows of a project now, as a proposal would say it. */
async function publishedContent(reader: Pick<Database, "select">, projectId: number) {
  const [project] = await reader
    .select({
      title: projects.title,
      descriptionIt: projects.descriptionIt,
      descriptionEn: projects.descriptionEn,
      link: projects.link,
      logo: projects.logo,
    })
    .from(projects)
    .where(eq(projects.id, projectId))
  if (!project) return null
  const resources = await reader
    .select({
      kind: projectResources.kind,
      url: projectResources.url,
      labelIt: projectResources.labelIt,
      labelEn: projectResources.labelEn,
    })
    .from(projectResources)
    .where(eq(projectResources.projectId, projectId))
    .orderBy(asc(projectResources.order), asc(projectResources.id))
  return published({ ...project, resources })
}

/** Saves a project's resources in the order given, as the IT Lead's. */
async function insertResources(tx: Tx, projectId: number, resources: ProjectContent["resources"], sub: string) {
  if (resources.length === 0) return
  await tx.insert(projectResources).values(
    resources.map((resource, order) => ({
      projectId,
      kind: resource.kind,
      url: resource.url,
      labelIt: resource.labelIt,
      labelEn: resource.labelEn,
      order,
      createdBySub: sub,
    }))
  )
}

const DAY_MS = 86_400_000
/** What `web_project_invites` keeps of a token: its SHA-256. The token itself is only in the email. */
const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex")
/** An invitation that can still be accepted: not accepted, not revoked, not expired. */
const openInvite = (now = new Date()) =>
  and(isNull(projectInvites.acceptedAt), isNull(projectInvites.revokedAt), gt(projectInvites.expiresAt, now))
/** The claim's message when an invitation accepted with another account comes without one. */
const INVITE_CLAIM_MESSAGE = "Ho accettato un invito a gestire il progetto con un account diverso da quello invitato."
const REMOVED_OWNER_CLAIM_MESSAGE = "Ho accettato un invito a gestire di nuovo il progetto."

/** An address as the invitation's landing page shows it: its first character and its domain (`m•••@polimi.it`). */
export function maskEmail(email: string) {
  const at = email.lastIndexOf("@")
  const [first = ""] = Array.from(email.slice(0, Math.max(at, 0)))
  return `${first}•••@${at < 0 ? "" : email.slice(at + 1)}`
}

/** A request's content without its logo, for a request closed without approval: its upload is deleted. */
const withoutLogo = sql`jsonb_set(${projectRequests.content}, '{logo}', 'null'::jsonb)`

/**
 * Closes a deleted project's open requests, in the deletion's transaction, before the row goes. The caller locks first
 * `lockAccountMerge(tx, "shared")` (a merge moves these requests too), then the project: the order of every writer here.
 */
export async function closeProjectRequests(tx: Tx, projectId: number, actor: string) {
  const now = new Date()
  // The decided ones keep their outcome, but lose their project when it goes: a change their requester reads. Before
  // the open ones close, so that each request's revision rises once.
  await tx
    .update(projectRequests)
    .set({ updatedAt: now, revision: sql`${projectRequests.revision} + 1` })
    .where(and(eq(projectRequests.projectId, projectId), notInArray(projectRequests.status, OPEN_STATUSES)))
  const open = and(eq(projectRequests.projectId, projectId), inArray(projectRequests.status, OPEN_STATUSES))
  // The logos uploaded for its open proposal go with it: `discardLogos` deletes them once the deletion is saved.
  const logos = await tx
    .select({ logo: sql<string | null>`${projectRequests.content}->>'logo'` })
    .from(projectRequests)
    .where(open)
  const closed = await tx
    .update(projectRequests)
    .set({
      content: withoutLogo,
      // A draft was never sent against anything.
      base: sql`CASE WHEN ${projectRequests.status} = 'draft' THEN NULL ELSE ${projectRequests.base} END`,
      status: "closed",
      // Nobody will contact the requester any more: their address or number goes at once.
      verification: null,
      decisionReason: "Il progetto è stato eliminato.",
      decidedBy: actor,
      decidedAt: now,
      updatedAt: now,
      revision: sql`${projectRequests.revision} + 1`,
    })
    .where(open)
    .returning({ id: projectRequests.id, kind: projectRequests.kind })
  return { closed, logos: logos.flatMap((row) => (row.logo ? [row.logo] : [])) }
}

/**
 * The Progetti portal (`web.projectPortal`): any signed-in account reads the published projects and claims one; the IT
 * Lead decides and manages owners. Ownership is a row in `web_project_owners`, checked on every call.
 */
export function createProjectPortalService(deps: {
  db: Database
  /** The admin dashboard's address, for the links in the emails. */
  dashboardUrl: string
  identity: Identity
  /**
   * An account's address where a missing one matters more than an answer at once: unlike `identity`, it waits for the
   * directory when it doesn't know the account. Without a readable directory, the address last known, if any.
   */
  address?: (sub: string) => Promise<string | undefined>
  /**
   * As `address`, but always from a new directory read: revoking the invitations to an account must find those sent to
   * an address it has only just taken.
   */
  freshAddress?: (sub: string) => Promise<string | undefined>
  findAccount: FindAccount
  contacts: SupportContactStore
  /** Whether a URL names an image `storage` holds (see `uploadedImages`): only those are ever deleted. */
  isUpload?: (url: string) => boolean
  storage?: LogoStorage
  /** Counts a logo upload against the account's rolling window; false when it is full. */
  reserveUpload?: (sub: string) => Promise<boolean>
}) {
  const { db, identity, findAccount, contacts } = deps
  /** An account's address as invitations are compared with; null when nothing is known, which stops nothing. */
  const addressOf = async (sub: string, { fresh = false } = {}) => {
    const cached = deps.address ?? (async (id: string) => (await identity(id)).email)
    const read = fresh ? (deps.freshAddress ?? cached) : cached
    return (await read(sub).catch(() => undefined))?.trim().toLowerCase() || null
  }
  /**
   * An account's address read fresh and the one last known before that read: an invitation may have been sent to either,
   * when the account changed address in between.
   */
  const addressesOf = async (sub: string) => {
    // In this order: the fresh read replaces the address last known.
    const known = await addressOf(sub)
    const fresh = await addressOf(sub, { fresh: true })
    return [...new Set([known, fresh])]
  }
  /**
   * Reads that must agree with each other (owners and claims, the queue's two halves) from one snapshot: an approval
   * writes both at once, and Read Committed would let each read see a different side of it.
   */
  const snapshot = <T>(read: (tx: Tx) => Promise<T>) =>
    db.transaction(read, { isolationLevel: "repeatable read", accessMode: "read only" })
  const isUpload = deps.isUpload ?? (() => false)
  const storage: LogoStorage = deps.storage ?? {
    upload: async () => {
      throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: "Logo upload is unavailable" })
    },
    remove: async () => {},
  }
  const reserveUpload = deps.reserveUpload ?? (async () => true)

  const discardLogos = logoDiscarder(db, isUpload, storage.remove)

  /**
   * Queues a decision's emails (`web_project_mail`) in its transaction: they are sent only if the decision is saved,
   * and always then. The outbox (`./mail-outbox.ts`) reads each recipient's address when it sends.
   */
  const queueMail = async (tx: Tx, mails: QueuedProjectMail[]) => {
    if (mails.length) await tx.insert(projectMail).values(mails.map((mail) => ({ id: mail.id, mail })))
  }
  const decisionMails = (
    row: Request,
    viewer: Viewer,
    decision: Parameters<typeof decisionMail>[0]["decision"],
    projectId: number | null,
    title: string,
    extra: Pick<Parameters<typeof decisionMail>[0], "existing" | "owners"> = {}
  ) =>
    decisionMail({
      dashboardUrl: deps.dashboardUrl,
      decision,
      requestId: row.id,
      requesterSub: row.requesterSub,
      deciderSub: viewer.sub,
      projectId,
      title,
      ...extra,
    })

  /**
   * A logo the content may name: none, the one the request already has (uploaded with `uploadLogo`, the only way a new
   * image gets in), or for a change the project's current one. Anything else could be an image that is not the
   * request's to show, or to delete.
   */
  const checkLogo = (logo: string | null, ...allowed: (string | null | undefined)[]) => {
    if (logo !== null && !allowed.includes(logo)) fail("LOGO_NOT_UPLOADED")
  }

  /**
   * Only a contact listed until `tx` commits: the IT Lead looks for the message there. A number is compared by its
   * digits only once it reads as one: "office +39 300…" is not the listed number.
   */
  const checkContact = async (tx: Tx, verification: ProjectVerification | null | undefined) => {
    if (verification?.method !== "message") return
    if (verification.channel === "whatsapp" && !whatsappNumberSchema.safeParse(verification.to).success)
      fail("UNLISTED_CONTACT")
    const current = await contacts.getShared(tx)
    const listed =
      verification.channel === "email"
        ? current.emails.some((email) => email.toLowerCase() === verification.to.toLowerCase())
        : current.whatsapp.some((number) => sameNumber(number, verification.to))
    if (!listed) fail("UNLISTED_CONTACT")
  }

  const slugTaken = async (reader: Pick<Database, "select">, slug: string) =>
    (await reader.select({ id: projects.id }).from(projects).where(eq(projects.slug, slug)).limit(1)).length > 0

  const owns = async (reader: Pick<Database, "select">, projectId: number, sub: string) =>
    (
      await reader
        .select({ sub: projectOwners.ownerSub })
        .from(projectOwners)
        .where(and(eq(projectOwners.projectId, projectId), eq(projectOwners.ownerSub, sub)))
    ).length > 0

  const ownersOf = async (projectId: number, reader: Reader = db) =>
    reader
      .select({
        sub: projectOwners.ownerSub,
        source: projectOwners.source,
        addedBy: projectOwners.addedBy,
        createdAt: projectOwners.createdAt,
      })
      .from(projectOwners)
      .where(eq(projectOwners.projectId, projectId))
      .orderBy(asc(projectOwners.createdAt), asc(projectOwners.ownerSub))

  const named = async (owners: Awaited<ReturnType<typeof ownersOf>>): Promise<ProjectOwner[]> =>
    Promise.all(
      owners.map(async (owner) => ({
        sub: owner.sub,
        name: (await identity(owner.sub)).name,
        source: owner.source,
        since: owner.createdAt.toISOString(),
      }))
    )

  /** The viewer's claim on each project still waiting for the IT Lead. */
  const openClaims = async (sub: string, projectId?: number, reader: Reader = db) => {
    const conditions: SQL[] = [
      eq(projectRequests.requesterSub, sub),
      eq(projectRequests.kind, "claim"),
      eq(projectRequests.status, "submitted"),
    ]
    if (projectId !== undefined) conditions.push(eq(projectRequests.projectId, projectId))
    const rows = await reader
      .select({ id: projectRequests.id, projectId: projectRequests.projectId, revision: projectRequests.revision })
      .from(projectRequests)
      .where(and(...conditions))
    return new Map(rows.map((row) => [row.projectId, { id: row.id, revision: row.revision }]))
  }

  /**
   * Every write here first waits for an account merge running (`applyProjectMerge`) and holds it off until it commits,
   * so no row is written under a subject a merge has just retired. `subs` must not be one: the viewer's own
   * (its session predates the merge) or an account the IT Lead names.
   */
  const awaitMerges = async (tx: Tx, ...subs: string[]) => {
    await lockAccountMerge(tx, "shared")
    if (!subs.length) return
    const [alias] = await tx
      .select({ sub: mergedSubjects.sub })
      .from(mergedSubjects)
      .where(inArray(mergedSubjects.sub, subs))
    if (alias) fail("ACCOUNT_MERGED")
  }

  /** Locks a project for a write that changes its owners or decides one of its requests. */
  const lockProject = async (tx: Tx, projectId: number, strength: "update" | "key share" = "update") => {
    const [project] = await tx
      .select({ id: projects.id, title: projects.title })
      .from(projects)
      .where(eq(projects.id, projectId))
      .for(strength)
    return project ?? fail("PROJECT_NOT_FOUND")
  }

  /**
   * Locks a request for a decision, after its project (see `closeProjectRequests` for the order). Drafts are their
   * requester's own: nobody else finds them.
   */
  const lockRequest = async (tx: Tx, id: string, check: (row: Request) => boolean) => {
    const [peek] = await tx
      .select({ projectId: projectRequests.projectId })
      .from(projectRequests)
      .where(eq(projectRequests.id, id))
    if (!peek) fail("REQUEST_NOT_FOUND")
    const project =
      peek.projectId === null
        ? null
        : ((
            await tx
              .select({ id: projects.id, title: projects.title })
              .from(projects)
              .where(eq(projects.id, peek.projectId))
              .for("update")
          )[0] ?? null)
    const [row] = await tx.select().from(projectRequests).where(eq(projectRequests.id, id)).for("update")
    if (!row || !check(row)) fail("REQUEST_NOT_FOUND")
    // Deleted in between: its deletion closed the request.
    return { row, project: project && project.id === row.projectId ? project : null }
  }

  const decide = async (
    tx: Tx,
    row: Request,
    viewer: Viewer,
    status: ProjectRequestStatus,
    decisionReason: string | null = null,
    also: Parameters<ReturnType<Tx["update"]>["set"]>[0] = {}
  ) => {
    const now = new Date()
    const [saved] = await tx
      .update(projectRequests)
      .set({
        ...also,
        status,
        decisionReason,
        decidedBy: viewer.sub,
        decidedAt: now,
        updatedAt: now,
        revision: row.revision + 1,
      })
      .where(eq(projectRequests.id, row.id))
      .returning()
    return saved
  }

  /**
   * Locks a request its reader may change: a creation is its requester's, a change every owner's of its project.
   * Anyone else finds nothing; a requester who no longer owns the project is told so.
   */
  const lockOwn = async (tx: Tx, viewer: Viewer, id: string) => {
    const locked = await lockRequest(tx, id, (r) => r.requesterSub === viewer.sub || r.kind === "change")
    if (locked.row.kind === "change" && !(locked.project && (await owns(tx, locked.project.id, viewer.sub))))
      fail(locked.row.requesterSub === viewer.sub ? "NOT_OWNER" : "REQUEST_NOT_FOUND")
    return locked
  }
  /** Only a draft is edited or sent: a change waiting for the IT Lead is withdrawn first. */
  const draftOnly = (row: Request) => {
    if (row.status === "submitted") fail("REQUEST_SUBMITTED")
    if (row.status !== "draft") fail("REQUEST_DECIDED")
  }
  /** The IT Lead finds only what was sent to them: never a draft, nor one discarded before it was sent. */
  const wasSent = (row: Request) => row.status !== "draft" && row.submittedAt !== null
  const sentOnly = and(ne(projectRequests.status, "draft"), isNotNull(projectRequests.submittedAt)) as SQL
  /** Closes a request without approval, deleting its uploaded logo once the transaction is saved. */
  const closeWithoutLogo = { content: withoutLogo }
  const resultOf = (row: Request) => ({ id: row.id, status: row.status, revision: row.revision })

  /** The project's open invitations, which hold a place among its owners until they are accepted or close. */
  const openInvites = async (reader: Pick<Database, "select">, projectId: number) => {
    const [row] = await reader
      .select({ count: count() })
      .from(projectInvites)
      .where(and(eq(projectInvites.projectId, projectId), openInvite()))
    return row?.count ?? 0
  }

  /** Revokes, under the project's lock, its open invitations that `which` picks; how many there were. */
  const revokeInvites = async (tx: Tx, projectId: number, which: SQL | undefined) => {
    if (!which) return 0
    const now = new Date()
    const revoked = await tx
      .update(projectInvites)
      .set({ revokedAt: now, updatedAt: now })
      .where(and(eq(projectInvites.projectId, projectId), openInvite(now), which))
      .returning({ id: projectInvites.id })
    return revoked.length
  }
  /** The invitations sent to an account, by its addresses as `addressOf` gives them; none when they are unknown. */
  const sentTo = (addresses: (string | null)[]) => {
    const known = addresses.filter((address) => address !== null)
    return known.length ? inArray(sql`lower(${projectInvites.email})`, known) : undefined
  }

  /**
   * Inserts an owner, under the project's lock, unless the project already has as many as it may, counting its open
   * invitations. The ones to the new owner's `addresses` (read before the transaction) are revoked first: the owner takes
   * the place they held, and once removed cannot come back through them.
   */
  const addOwner = async (
    tx: Tx,
    projectId: number,
    account: { sub: string; addresses: (string | null)[] },
    source: ProjectOwnerSource,
    addedBy: string
  ) => {
    const revokedInvites = await revokeInvites(tx, projectId, sentTo(account.addresses))
    const owners = await ownersOf(projectId, tx)
    if (owners.some((owner) => owner.sub === account.sub)) return { added: false, revokedInvites }
    if (owners.length + (await openInvites(tx, projectId)) >= MAX_PROJECT_OWNERS) fail("OWNER_LIMIT")
    await tx.insert(projectOwners).values({ projectId, ownerSub: account.sub, source, addedBy, updatedAt: new Date() })
    return { added: true, revokedInvites }
  }

  /**
   * Whether an address means this account: the only one the directory, read fresh, finds for it. An address more than one
   * account uses says nothing about which one is meant. Throws when the directory cannot be read.
   */
  const usesAddress = async (sub: string, email: string) => {
    const account = await findAccount(email).catch((error: unknown) => {
      if (error instanceof TRPCError && error.code === "CONFLICT") return null
      throw error
    })
    return account?.sub === sub
  }

  /** An open invitation as its project's owners and the IT Lead read it. */
  const inviteOut = (row: typeof projectInvites.$inferSelect, inviterName: string): ProjectInvite => ({
    id: row.id,
    projectId: row.projectId,
    email: row.email,
    invitedBy: { sub: row.invitedBy, name: inviterName },
    expiresAt: row.expiresAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
  })

  /** What an acceptance answered, for the account that made it: the claim it opened, or that it became an owner. */
  const replayAcceptance = async (viewer: Viewer, inviteId: string) => {
    const [invite] = await db
      .select({ projectId: projectInvites.projectId, requestId: projectInvites.requestId })
      .from(projectInvites)
      .where(eq(projectInvites.id, inviteId))
    if (!invite) fail("INVITE_NOT_FOUND")
    const [request] = invite.requestId
      ? await db
          .select(requestColumns)
          .from(projectRequests)
          .leftJoin(projects, eq(projects.id, projectRequests.projectId))
          .where(and(eq(projectRequests.id, invite.requestId), eq(projectRequests.requesterSub, viewer.sub)))
      : []
    const result: ProjectInviteAcceptance = {
      projectId: invite.projectId,
      outcome: invite.requestId ? "claim" : "owner",
      request: request ? myRequest(request) : null,
    }
    return { result, replay: true as const }
  }

  return {
    /** How many projects {@link directory} lists, and how many of them someone manages. */
    async counts(): Promise<ProjectCounts> {
      const owned = db.select({ one: sql`1` }).from(projectOwners).where(eq(projectOwners.projectId, projects.id))
      const [row] = await db
        .select({ total: count(), withOwners: sql`count(*) filter (where ${exists(owned)})`.mapWith(Number) })
        .from(projects)
      return row
    },
    /** Every published project, by title: never its category or its order. */
    async directory(viewer: Viewer): Promise<ProjectDirectory> {
      const [rows, owners, claims] = await snapshot(
        async (tx) =>
          [
            await tx
              .select(publishedColumns)
              .from(projects)
              .orderBy(asc(sql`lower(${projects.title})`), asc(projects.id)),
            await tx.select({ projectId: projectOwners.projectId, sub: projectOwners.ownerSub }).from(projectOwners),
            await openClaims(viewer.sub, undefined, tx),
          ] as const
      )
      const owned = new Set(owners.map((owner) => owner.projectId))
      const mine = new Set(owners.filter((owner) => owner.sub === viewer.sub).map((owner) => owner.projectId))
      return rows.map((row) => ({
        ...row,
        hasOwners: owned.has(row.id),
        mine: mine.has(row.id),
        openClaim: claims.get(row.id) ?? null,
      }))
    },

    /** The viewer's projects and requests, read afresh: a claim approved a moment ago is already here. */
    async mine(viewer: Viewer): Promise<ProjectMine> {
      const [owned, requests] = await snapshot(
        async (tx) =>
          [
            await tx
              .select({
                id: projects.id,
                title: projects.title,
                slug: projects.slug,
                logo: projects.logo,
                source: projectOwners.source,
                createdAt: projectOwners.createdAt,
              })
              .from(projectOwners)
              .innerJoin(projects, eq(projects.id, projectOwners.projectId))
              .where(eq(projectOwners.ownerSub, viewer.sub))
              .orderBy(asc(sql`lower(${projects.title})`), asc(projects.id))
              .limit(MINE_LIMIT),
            await tx
              .select(requestColumns)
              .from(projectRequests)
              .leftJoin(projects, eq(projects.id, projectRequests.projectId))
              .where(
                and(
                  eq(projectRequests.requesterSub, viewer.sub),
                  // An open proposal is its owners': its sender loses it with the project, as in `request`.
                  or(
                    ne(projectRequests.kind, "change"),
                    notInArray(projectRequests.status, OPEN_STATUSES),
                    exists(
                      tx
                        .select({ sub: projectOwners.ownerSub })
                        .from(projectOwners)
                        .where(
                          and(
                            eq(projectOwners.projectId, projectRequests.projectId),
                            eq(projectOwners.ownerSub, viewer.sub)
                          )
                        )
                    )
                  )
                )
              )
              .orderBy(
                desc(projectRequests.createdAt),
                sql`${projectRequests.submittedAt} DESC NULLS LAST`,
                desc(projectRequests.id)
              )
              .limit(MINE_LIMIT),
          ] as const
      )
      return {
        projects: owned.map(({ createdAt, ...project }) => ({ ...project, since: createdAt.toISOString() })),
        requests: requests.map(myRequest),
      }
    },

    /**
     * What the viewer's Home shows: their projects with their open proposal, the items to follow (their own claims and
     * new projects, and the proposals of the projects they own, which all owners share), and for the IT Lead the
     * requests waiting, by kind. Nobody else's claim or new project ever appears.
     */
    async home(viewer: Viewer): Promise<ProjectHome> {
      // The account's later claims on a claim's project, however they ended, or one waiting. A claim's creation is kept to
      // the second, so two within it are told apart by when they were sent. One closed by an account merge was never
      // decided: it says nothing about the claim that stayed.
      const later = alias(projectRequests, "later")
      const claimedAgain = and(
        eq(projectRequests.kind, "claim"),
        exists(
          db
            .select({ id: later.id })
            .from(later)
            .where(
              and(
                eq(later.kind, "claim"),
                ne(later.status, "closed"),
                eq(later.requesterSub, projectRequests.requesterSub),
                eq(later.projectId, projectRequests.projectId),
                or(
                  eq(later.status, "submitted"),
                  sql`(${later.createdAt}, ${later.submittedAt}) > (${projectRequests.createdAt}, ${projectRequests.submittedAt})`
                )
              )
            )
        )
      ) as SQL
      const rejectedSince = new Date(Date.now() - HOME_REJECTED_DAYS * 86_400_000)
      // Invitations to the address PoliNetwork Auth knows for the viewer: the token is in the email, not here.
      const invitations = addressOf(viewer.sub).then((address) => {
        if (!address) return []
        return db
          .select({ projectId: projects.id, title: projects.title, createdAt: projectInvites.createdAt })
          .from(projectInvites)
          .innerJoin(projects, eq(projects.id, projectInvites.projectId))
          .where(and(sql`lower(${projectInvites.email}) = ${address}`, openInvite()))
          .orderBy(desc(projectInvites.createdAt), desc(projectInvites.id))
          .limit(MINE_LIMIT)
      })
      const [[owned, requests, waiting], invited] = await Promise.all([
        snapshot(
          async (tx) =>
            [
              // At most one open change per project (`web_project_requests_open_change_idx`): one row per project.
              await tx
                .select({
                  id: projects.id,
                  title: projects.title,
                  slug: projects.slug,
                  logo: projects.logo,
                  since: projectOwners.createdAt,
                  change: {
                    id: projectRequests.id,
                    status: projectRequests.status,
                    revision: projectRequests.revision,
                    decisionReason: projectRequests.decisionReason,
                    submittedAt: projectRequests.submittedAt,
                    decidedAt: projectRequests.decidedAt,
                    updatedAt: projectRequests.updatedAt,
                    createdAt: projectRequests.createdAt,
                  },
                })
                .from(projectOwners)
                .innerJoin(projects, eq(projects.id, projectOwners.projectId))
                .leftJoin(
                  projectRequests,
                  and(
                    eq(projectRequests.projectId, projects.id),
                    eq(projectRequests.kind, "change"),
                    inArray(projectRequests.status, OPEN_STATUSES)
                  )
                )
                .where(eq(projectOwners.ownerSub, viewer.sub))
                .orderBy(asc(sql`lower(${projects.title})`), asc(projects.id))
                .limit(MINE_LIMIT),
              await tx
                .select({
                  id: projectRequests.id,
                  kind: projectRequests.kind,
                  status: projectRequests.status,
                  projectId: projectRequests.projectId,
                  projectTitle: projects.title,
                  proposedTitle: sql<string | null>`${projectRequests.content}->>'title'`,
                  submittedAt: projectRequests.submittedAt,
                  decidedAt: projectRequests.decidedAt,
                  updatedAt: projectRequests.updatedAt,
                  createdAt: projectRequests.createdAt,
                })
                .from(projectRequests)
                .leftJoin(projects, eq(projects.id, projectRequests.projectId))
                .where(
                  and(
                    eq(projectRequests.requesterSub, viewer.sub),
                    inArray(projectRequests.kind, ["claim", "creation"]),
                    or(
                      inArray(projectRequests.status, OPEN_STATUSES),
                      and(
                        eq(projectRequests.status, "rejected"),
                        gt(projectRequests.decidedAt, rejectedSince),
                        // A deleted project leaves nothing to follow or claim again.
                        or(ne(projectRequests.kind, "claim"), isNotNull(projectRequests.projectId)),
                        not(claimedAgain)
                      )
                    )
                  )
                )
                .orderBy(desc(projectRequests.createdAt), desc(projectRequests.id))
                .limit(MINE_LIMIT),
              viewer.reviewer
                ? await tx
                    .select({ kind: projectRequests.kind, count: count() })
                    .from(projectRequests)
                    .where(eq(projectRequests.status, "submitted"))
                    .groupBy(projectRequests.kind)
                : null,
            ] as const
        ),
        invitations,
      ])

      const items: ProjectHomeItem[] = []
      const homeProjects = owned.map(({ change, since, ...project }) => {
        if (!change) return { ...project, since: since.toISOString(), change: null }
        const { state, at } = changeState(change)
        items.push(
          homeItem(`change.${state}`, at, {
            projectId: project.id,
            requestId: change.id,
            requestKind: "change",
            title: project.title,
          })
        )
        return {
          ...project,
          since: since.toISOString(),
          change: { id: change.id, state, revision: change.revision, at: at.toISOString() },
        }
      })
      const ownedIds = new Set(owned.map((project) => project.id))
      // An invitation to a project the viewer already manages has nothing left to give them.
      for (const invite of invited)
        if (!ownedIds.has(invite.projectId))
          items.push(homeItem("invite.pending", invite.createdAt, { projectId: invite.projectId, title: invite.title }))
      for (const request of requests) {
        const fields = {
          projectId: request.projectId,
          requestId: request.id,
          requestKind: request.kind,
          title: request.kind === "creation" ? (request.proposedTitle ?? request.projectTitle) : request.projectTitle,
        }
        if (request.status === "submitted")
          items.push(homeItem("request.submitted", request.submittedAt ?? request.createdAt, fields))
        else if (request.status === "draft" && request.kind === "creation")
          items.push(homeItem("creation.draft", request.updatedAt ?? request.createdAt, fields))
        else if (request.status === "rejected") {
          // A rejected claim is old news once the account manages the project; one claimed again was not read.
          const superseded = request.kind === "claim" && request.projectId !== null && ownedIds.has(request.projectId)
          if (!superseded)
            items.push(
              homeItem("request.rejected", request.decidedAt ?? request.updatedAt ?? request.createdAt, fields)
            )
        }
      }

      const counted = (kind: ProjectRequestKind) => waiting?.find((row) => row.kind === kind)?.count ?? 0
      return {
        items: items.sort(byUrgency),
        projects: homeProjects,
        counters: waiting && { claims: counted("claim"), creations: counted("creation"), changes: counted("change") },
      }
    },

    /** A project: its owners see who the others are and their open proposal; everyone else only whether it has any. */
    async get(viewer: Viewer, projectId: number): Promise<ProjectDetail> {
      const read = await snapshot(async (tx) => {
        const [project] = await tx.select(publishedColumns).from(projects).where(eq(projects.id, projectId))
        if (!project) return null
        const resources = await tx
          .select({
            id: projectResources.id,
            kind: projectResources.kind,
            url: projectResources.url,
            labelIt: projectResources.labelIt,
            labelEn: projectResources.labelEn,
          })
          .from(projectResources)
          .where(eq(projectResources.projectId, projectId))
          .orderBy(asc(projectResources.order), asc(projectResources.id))
        const owners = await ownersOf(projectId, tx)
        const claims = await openClaims(viewer.sub, projectId, tx)
        const mine = owners.some((owner) => owner.sub === viewer.sub)
        const [change] = mine
          ? await tx
              .select({
                id: projectRequests.id,
                status: projectRequests.status,
                revision: projectRequests.revision,
                createdAt: projectRequests.createdAt,
                updatedAt: projectRequests.updatedAt,
              })
              .from(projectRequests)
              .where(
                and(
                  eq(projectRequests.projectId, projectId),
                  eq(projectRequests.kind, "change"),
                  inArray(projectRequests.status, OPEN_STATUSES)
                )
              )
          : []
        return { project, resources, owners, claims, mine, change }
      })
      if (!read) fail("PROJECT_NOT_FOUND")
      const { project, resources, owners, claims, mine, change } = read
      return {
        ...project,
        resources,
        hasOwners: owners.length > 0,
        mine,
        owners: mine || viewer.reviewer ? await named(owners) : null,
        openChange: change
          ? { id: change.id, status: change.status, revision: change.revision, updatedAt: updatedOf(change) }
          : null,
        openClaim: claims.get(projectId) ?? null,
      }
    },

    /**
     * One of the viewer's requests, with what it proposes; a change also for every owner of its project, who share it. An
     * open change is only theirs: whoever sent it reads it once decided, but not after leaving the project while it is
     * open. Anyone else's is not found. A change draft reads as `submit` would send it now: the direct edits made in
     * Web › Projects since show in the fields it doesn't change.
     */
    async request(viewer: Viewer, id: string): Promise<ProjectRequestDetail> {
      const [row] = await db
        .select(detailColumns)
        .from(projectRequests)
        .leftJoin(projects, eq(projects.id, projectRequests.projectId))
        .where(eq(projectRequests.id, id))
      if (!row) fail("REQUEST_NOT_FOUND")
      const openChange = row.kind === "change" && OPEN_STATUSES.includes(row.status)
      const readable =
        (row.requesterSub === viewer.sub && !openChange) ||
        (row.kind === "change" && row.projectId !== null && (await owns(db, row.projectId, viewer.sub)))
      if (!readable) fail("REQUEST_NOT_FOUND")
      if (row.kind !== "change" || row.status !== "draft" || !row.content || row.projectId === null)
        return requestDetail(row)
      const live = await publishedContent(db, row.projectId)
      return live ? draftDetail(row, live) : requestDetail(row)
    },

    /** Asks the IT Lead to make the viewer an owner of a project. */
    async claim(viewer: Viewer, input: { projectId: number; message: string; verification: ProjectVerification }) {
      const { verification } = input
      return db
        .transaction(async (tx) => {
          await awaitMerges(tx, viewer.sub)
          // Shared with other claims, exclusive with deletions, decisions and changes of owners.
          const project = await lockProject(tx, input.projectId, "key share")
          await checkContact(tx, verification)
          const owners = await ownersOf(project.id, tx)
          if (owners.some((owner) => owner.sub === viewer.sub)) fail("ALREADY_OWNER")
          if (owners.length + (await openInvites(tx, project.id)) >= MAX_PROJECT_OWNERS) fail("OWNER_LIMIT")
          const now = new Date()
          const [row] = await tx
            .insert(projectRequests)
            .values({
              id: randomUUID(),
              kind: "claim",
              status: "submitted",
              projectId: project.id,
              requesterSub: viewer.sub,
              message: input.message,
              verification,
              submittedAt: now,
              createdAt: now,
              updatedAt: now,
            })
            .returning()
          return {
            request: myRequest({ ...row, projectTitle: project.title, proposedTitle: null }),
            target: requestTarget(row.id, project.title),
            after: { ...auditState(row), verification: verification.method },
          }
        })
        .catch((error: unknown) => {
          if (violatedUnique(error) === "web_project_requests_open_claim_idx") fail("CLAIM_OPEN")
          throw error
        })
    },

    /**
     * Takes a request back one step: a claim or a new project is withdrawn, a change waiting for the IT Lead goes back
     * to a draft, and a draft change is discarded (withdrawn). A creation's requester or any owner of a change.
     */
    async withdraw(viewer: Viewer, input: { id: string; revision: number }) {
      const outcome = await db.transaction(async (tx) => {
        await awaitMerges(tx, viewer.sub)
        const { row, project } = await lockOwn(tx, viewer, input.id)
        const open = row.kind === "claim" ? row.status === "submitted" : OPEN_STATUSES.includes(row.status)
        if (!open) fail("REQUEST_DECIDED")
        if (row.revision !== input.revision) fail("STALE_REVISION")
        const now = new Date()
        const back = row.kind === "change" && row.status === "submitted"
        const [saved] = await tx
          .update(projectRequests)
          .set(
            back
              ? // Its base stays: sent again, it still follows the direct edits made since.
                { status: "draft", submittedAt: null, updatedAt: now, revision: row.revision + 1 }
              : {
                  ...closeWithoutLogo,
                  base: null,
                  status: "withdrawn",
                  verification: null,
                  updatedAt: now,
                  revision: row.revision + 1,
                }
          )
          .where(eq(projectRequests.id, row.id))
          .returning()
        return {
          result: resultOf(saved),
          target: requestTarget(row.id, project?.title ?? row.content?.title),
          before: auditState(row),
          after: auditState(saved),
          discard: back ? null : (row.content?.logo ?? null),
        }
      })
      await discardLogos([outcome.discard])
      return outcome
    },

    /**
     * Saves a new project as a draft under the id the browser generated. The same call again answers as the first did;
     * a different one updates the draft at its revision.
     */
    async saveCreation(
      viewer: Viewer,
      input: {
        id: string
        content: ProjectContent
        message: string
        verification?: ProjectVerification | null
        revision?: number
      }
    ) {
      const content = proposed(input.content)
      const verification = input.verification ?? null
      const save = () =>
        db.transaction(async (tx) => {
          await awaitMerges(tx, viewer.sub)
          const [row] = await tx.select().from(projectRequests).where(eq(projectRequests.id, input.id)).for("update")
          if (row && (row.requesterSub !== viewer.sub || row.kind !== "creation")) fail("REQUEST_NOT_FOUND")
          // A retry of a save that went through: nothing to change.
          if (
            row?.content &&
            sameJson(proposed(row.content), content) &&
            row.message === input.message &&
            sameVerification(row.verification, verification)
          )
            return { request: requestDetail(rowDetail(row, null)), replay: true as const }
          if (row) {
            draftOnly(row)
            if (row.revision !== input.revision) fail("STALE_REVISION")
          } else {
            const [open] = await tx
              .select({ count: count() })
              .from(projectRequests)
              .where(
                and(
                  eq(projectRequests.requesterSub, viewer.sub),
                  eq(projectRequests.kind, "creation"),
                  inArray(projectRequests.status, OPEN_STATUSES)
                )
              )
            if ((open?.count ?? 0) >= MAX_OPEN_CREATIONS) fail("OPEN_REQUEST_LIMIT")
          }
          checkLogo(content.logo, row?.content?.logo)
          await checkContact(tx, verification)
          if (content.slug && (await slugTaken(tx, content.slug))) fail("DUPLICATE_SLUG")
          const now = new Date()
          const values = { content, message: input.message, verification, updatedAt: now }
          const [saved] = row
            ? await tx
                .update(projectRequests)
                .set({ ...values, revision: row.revision + 1 })
                .where(eq(projectRequests.id, row.id))
                .returning()
            : await tx
                .insert(projectRequests)
                .values({
                  ...values,
                  id: input.id,
                  kind: "creation",
                  status: "draft",
                  requesterSub: viewer.sub,
                  createdAt: now,
                })
                .returning()
          return {
            request: requestDetail(rowDetail(saved, null)),
            replay: false as const,
            target: requestTarget(saved.id, content.title),
            before: row ? auditState(row) : undefined,
            after: auditState(saved),
            discard: row?.content?.logo !== content.logo ? row?.content?.logo : null,
          }
        })
      // Two first saves of one draft at once: the second finds the first's row.
      const outcome = await save().catch((error: unknown) => {
        if (violatedUnique(error) === "web_project_requests_pkey") return save()
        throw error
      })
      if (!outcome.replay) await discardLogos([outcome.discard])
      return outcome
    },

    /**
     * Creates or updates the project's single open proposal, which all its owners share. `startedFrom`, the published
     * content the editor started from, tells the fields its owner edited from the ones that follow the website: without
     * it, a direct edit made meanwhile would read as theirs.
     */
    async saveChange(
      viewer: Viewer,
      input: {
        projectId: number
        content: PublishedProjectContent
        startedFrom?: PublishedProjectContent
        revision?: number
      }
    ) {
      const outcome = await db.transaction(async (tx) => {
        await awaitMerges(tx, viewer.sub)
        // Exclusive: two owners' saves, a decision and a change of owners wait for each other.
        const project = await lockProject(tx, input.projectId)
        if (!(await owns(tx, project.id, viewer.sub))) fail("NOT_OWNER")
        const current = (await publishedContent(tx, project.id)) ?? fail("PROJECT_NOT_FOUND")
        const [row] = await tx
          .select()
          .from(projectRequests)
          .where(
            and(
              eq(projectRequests.projectId, project.id),
              eq(projectRequests.kind, "change"),
              inArray(projectRequests.status, OPEN_STATUSES)
            )
          )
          .for("update")
        const sent = published(input.content)
        const from = input.startedFrom && published(input.startedFrom)
        // Untouched fields are saved as the website has them now, never as the client says it did: a logo among them
        // could be anyone's.
        const content = from ? rebased(sent, from, current) : sent
        const detail = (saved: Request) => {
          const read = rowDetail(saved, project.title)
          return saved.status === "draft" ? draftDetail(read, current) : requestDetail(read)
        }
        const replay =
          row?.content &&
          (from
            ? sameProposal({ content: row.content, base: row.base ?? current }, { content: sent, base: from })
            : sameJson(published(row.content), sent))
        if (row && replay) return { request: detail(row), replay: true as const }
        if (row) {
          draftOnly(row)
          if (row.revision !== input.revision) fail("STALE_REVISION")
          // The proposal was decided or withdrawn meanwhile: the client is showing one that no longer exists.
        } else if (input.revision !== undefined) fail("STALE_REVISION")
        checkLogo(content.logo, row?.content?.logo, current.logo)
        const base = from
          ? takeFields(from, current, (field) => sameField(sent, from, field))
          : row
            ? baseOf(content, row.base, current)
            : current
        const now = new Date()
        const [saved] = row
          ? await tx
              .update(projectRequests)
              .set({
                content,
                base,
                updatedAt: now,
                revision: row.revision + 1,
              })
              .where(eq(projectRequests.id, row.id))
              .returning()
          : await tx
              .insert(projectRequests)
              .values({
                id: randomUUID(),
                kind: "change",
                status: "draft",
                projectId: project.id,
                requesterSub: viewer.sub,
                content,
                base,
                createdAt: now,
                updatedAt: now,
              })
              .returning()
        return {
          request: detail(saved),
          replay: false as const,
          target: requestTarget(saved.id, project.title),
          before: row ? auditState(row) : undefined,
          after: auditState(saved),
          discard: row?.content?.logo !== content.logo ? row?.content?.logo : null,
        }
      })
      if (!outcome.replay) await discardLogos([outcome.discard])
      return outcome
    },

    /**
     * Sends a draft to the IT Lead, with both descriptions. A new project needs a message and a verification; a change first follows the direct
     * edits made since it was prepared (`rebased`), then stores the published content it is sent against (`base`), which
     * `review.approve` compares it with, and becomes the sender's.
     */
    async submit(viewer: Viewer, input: { id: string; revision: number }) {
      return db.transaction(async (tx) => {
        await awaitMerges(tx, viewer.sub)
        const { row, project } = await lockOwn(tx, viewer, input.id)
        draftOnly(row)
        if (row.revision !== input.revision) fail("STALE_REVISION")
        let content = row.content ?? fail("REQUEST_NOT_FOUND")
        let base: PublishedProjectContent | null = null
        if (row.kind === "creation") {
          if (!row.message.trim()) fail("MESSAGE_REQUIRED")
          if (!row.verification) fail("VERIFICATION_REQUIRED")
          await checkContact(tx, row.verification)
          if (content.slug && (await slugTaken(tx, content.slug))) fail("DUPLICATE_SLUG")
        } else {
          const live = (project && (await publishedContent(tx, project.id))) ?? fail("PROJECT_NOT_FOUND")
          content = rebased(content, row.base, live)
          if (CONTENT_FIELDS.every((field) => sameField(content, live, field))) fail("NO_CHANGES")
          base = live
        }
        // The website shows both.
        if (!content.descriptionIt.trim() || !content.descriptionEn.trim()) fail("DESCRIPTION_REQUIRED")
        const now = new Date()
        const [saved] = await tx
          .update(projectRequests)
          .set({
            status: "submitted",
            content,
            base,
            // A change is the sender's from now on: the IT Lead's queue says who sent it.
            requesterSub: row.kind === "change" ? viewer.sub : row.requesterSub,
            submittedAt: now,
            decisionReason: null,
            decidedBy: null,
            decidedAt: null,
            updatedAt: now,
            revision: row.revision + 1,
          })
          .where(eq(projectRequests.id, row.id))
          .returning()
        return {
          result: resultOf(saved),
          target: requestTarget(row.id, project?.title ?? content.title),
          before: auditState(row),
          after: auditState(saved),
        }
      })
    },

    /**
     * Uploads a draft's logo, PNG or JPEG only (by its bytes) up to 1 MiB, re-encoded, and saves it in the draft at once.
     * The logo it replaces is deleted, unless it is the project's own: `revision` keeps it from replacing one saved
     * since the client read the draft.
     */
    async uploadLogo(viewer: Viewer, input: { requestId: string; file: File; revision?: number }) {
      const { file } = input
      const check = (row: Request) => {
        draftOnly(row)
        if (input.revision !== undefined && row.revision !== input.revision) fail("STALE_REVISION")
      }
      if (file.size > MAX_PROJECT_LOGO_BYTES) fail("LOGO_TOO_LARGE")
      // Checked before anything is stored, and again under the lock once it is.
      await db.transaction(async (tx) => check((await lockOwn(tx, viewer, input.requestId)).row))
      const bytes = Buffer.from(await file.arrayBuffer())
      const kind = imageKind(bytes)
      if (!kind || file.type !== (kind === "png" ? "image/png" : "image/jpeg")) fail("INVALID_LOGO_TYPE")
      if (!(await reserveUpload(viewer.sub)))
        throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "Too many logo uploads. Try later." })
      const normalized = await normalizeLogo(bytes, file.type).catch(() => fail("INVALID_LOGO_TYPE"))
      const { url } = await storage.upload(normalized.bytes, normalized.extension, file.type)
      const outcome = await db
        .transaction(async (tx) => {
          await awaitMerges(tx, viewer.sub)
          const { row, project } = await lockOwn(tx, viewer, input.requestId)
          check(row)
          const content = row.content ?? fail("REQUEST_NOT_FOUND")
          const [saved] = await tx
            .update(projectRequests)
            .set({ content: { ...content, logo: url }, updatedAt: new Date(), revision: row.revision + 1 })
            .where(eq(projectRequests.id, row.id))
            .returning()
          return {
            result: { url, revision: saved.revision },
            target: requestTarget(row.id, project?.title ?? content.title),
            before: { ...auditState(row), logo: content.logo !== null },
            after: { ...auditState(saved), logo: true },
            discard: content.logo,
          }
        })
        .catch(async (error: unknown) => {
          // Saved nowhere: nobody will ever name it.
          await storage
            .remove(url)
            .catch((err: unknown) => logger.error({ err, file: url }, "[projects] could not delete a logo"))
          throw error
        })
      await discardLogos([outcome.discard])
      return outcome
    },

    /** The viewer stops managing a project at once; the last owner may leave too. */
    async leave(viewer: Viewer, projectId: number) {
      return db.transaction(async (tx) => {
        await awaitMerges(tx, viewer.sub)
        const project = await lockProject(tx, projectId)
        const [removed] = await tx
          .delete(projectOwners)
          .where(and(eq(projectOwners.projectId, projectId), eq(projectOwners.ownerSub, viewer.sub)))
          .returning()
        if (!removed) fail("NOT_OWNER")
        return {
          result: { projectId },
          target: ownerTarget(projectId, viewer.sub, project.title),
          before: { owner: true, source: removed.source },
          after: { owner: false },
        }
      })
    },

    review: {
      /** The IT Lead's queue: submitted requests first, oldest first, then the decided ones, newest first. */
      async list(filter: { kind?: ProjectRequestKind; status?: ProjectRequestStatus } = {}) {
        const conditions: SQL[] = [sentOnly]
        if (filter.kind) conditions.push(eq(projectRequests.kind, filter.kind))
        if (filter.status) conditions.push(eq(projectRequests.status, filter.status))
        const query = (tx: Tx, status: SQL, ...order: SQL[]) =>
          tx
            .select(requestColumns)
            .from(projectRequests)
            .leftJoin(projects, eq(projects.id, projectRequests.projectId))
            .where(and(...conditions, status))
            .orderBy(...order)
        const [submitted, decided] = await snapshot(
          async (tx) =>
            [
              await query(
                tx,
                eq(projectRequests.status, "submitted"),
                asc(projectRequests.submittedAt),
                asc(projectRequests.id)
              ),
              await query(
                tx,
                ne(projectRequests.status, "submitted"),
                desc(
                  sql`coalesce(${projectRequests.decidedAt}, ${projectRequests.updatedAt}, ${projectRequests.createdAt})`
                ),
                desc(projectRequests.id)
              ).limit(QUEUE_DECIDED_LIMIT),
            ] as const
        )
        return Promise.all(
          [...submitted, ...decided].map(
            async (row): Promise<ProjectReviewItem> => ({
              id: row.id,
              kind: row.kind,
              status: row.status,
              projectId: row.projectId,
              projectTitle: row.projectTitle,
              proposedTitle: row.proposedTitle,
              requester: { sub: row.requesterSub, name: (await identity(row.requesterSub)).name },
              revision: row.revision,
              submittedAt: iso(row.submittedAt),
              decidedAt: iso(row.decidedAt),
              createdAt: row.createdAt.toISOString(),
              updatedAt: updatedOf(row),
            })
          )
        )
      },

      /** A request with how its requester proves the project is theirs, and the project's owners. */
      async get(id: string): Promise<ProjectReviewDetail> {
        const [row] = await db
          .select(detailColumns)
          .from(projectRequests)
          .leftJoin(projects, eq(projects.id, projectRequests.projectId))
          .where(and(eq(projectRequests.id, id), sentOnly))
        if (!row) fail("REQUEST_NOT_FOUND")
        const requester = await identity(row.requesterSub)
        const [project] =
          row.projectId === null
            ? []
            : await db
                .select({ id: projects.id, title: projects.title, slug: projects.slug, logo: projects.logo })
                .from(projects)
                .where(eq(projects.id, row.projectId))
        const owners = project ? await ownersOf(project.id) : []
        const [invite] =
          row.kind === "claim"
            ? await db
                .select({
                  email: projectInvites.email,
                  invitedBy: projectInvites.invitedBy,
                  createdAt: projectInvites.createdAt,
                  removedOwners: projectInvites.removedOwners,
                })
                .from(projectInvites)
                .where(eq(projectInvites.requestId, row.id))
            : []
        return {
          ...requestDetail(row),
          invite: invite
            ? {
                email: invite.email,
                invitedBy: { sub: invite.invitedBy, name: (await identity(invite.invitedBy)).name },
                createdAt: invite.createdAt.toISOString(),
                removedOwner: invite.removedOwners.includes(row.requesterSub),
              }
            : null,
          published: row.kind === "change" && project ? await publishedContent(db, project.id) : null,
          requester: {
            sub: row.requesterSub,
            name: requester.name,
            email: requester.email ?? null,
            ...(requester.identity && { identity: requester.identity }),
          },
          decidedBy: row.decidedBy ? { sub: row.decidedBy, name: (await identity(row.decidedBy)).name } : null,
          project: project
            ? {
                ...project,
                owners: await Promise.all(
                  owners.map(async (owner) => {
                    const account = await identity(owner.sub)
                    return {
                      sub: owner.sub,
                      name: account.name,
                      email: account.email ?? null,
                      source: owner.source,
                      since: owner.createdAt.toISOString(),
                      addedBy: owner.addedBy,
                    }
                  })
                ),
              }
            : null,
        }
      },

      /**
       * Approves a request. A claim makes its requester an owner, within the owner limit. A new project goes online in
       * News, last, with the slug given here, the one its requester suggested or one generated from its title, and its
       * requester as owner. A change applies only the fields it changed from `base`, so that a direct edit made in
       * Web › Projects since it was sent stays; the category, the slug and the order never change.
       */
      async approve(viewer: Viewer, input: { id: string; revision: number; slug?: string }) {
        // Before the transaction, which must not wait for the directory: only a claim's requester can have invitations.
        const [peek] = await db
          .select({ sub: projectRequests.requesterSub })
          .from(projectRequests)
          .where(and(eq(projectRequests.id, input.id), eq(projectRequests.kind, "claim")))
        const addresses = peek ? await addressesOf(peek.sub) : []
        return db
          .transaction(async (tx) => {
            await awaitMerges(tx)
            const { row, project } = await lockRequest(tx, input.id, wasSent)
            if (row.status !== "submitted") fail("REQUEST_DECIDED")
            if (row.revision !== input.revision) fail("STALE_REVISION")
            const requester = { sub: row.requesterSub, addresses }
            const decided = (saved: Request, label: string, extra: Partial<ApproveAudit & { after: object }> = {}) => ({
              result: resultOf(saved),
              target: requestTarget(row.id, label),
              before: auditState(row),
              after: auditState(saved),
              owner: null,
              project: null,
              ...extra,
            })

            if (row.kind === "claim") {
              if (!project) fail("PROJECT_NOT_FOUND")
              // An owner already (added by the IT Lead meanwhile): the claim is granted all the same.
              const { added, revokedInvites } = await addOwner(tx, project.id, requester, "claim", viewer.sub)
              const saved = await decide(tx, row, viewer, "approved")
              await queueMail(
                tx,
                decisionMails(row, viewer, { kind: "claim", outcome: "approved" }, project.id, project.title)
              )
              return decided(saved, project.title, {
                after: { ...auditState(saved), revokedInvites },
                owner: added ? ownerTarget(project.id, row.requesterSub, project.title) : null,
              })
            }

            const content = row.content ?? fail("REQUEST_NOT_FOUND")
            if (row.kind === "creation") {
              const chosen = input.slug ?? content.slug
              if (chosen && (await slugTaken(tx, chosen))) fail("DUPLICATE_SLUG")
              // Every slug, as Web › Projects does: freeSlug may shorten the title's. There are a few dozen projects.
              const slug =
                chosen ??
                freeSlug(
                  projectSlugFromTitle(content.title),
                  new Set((await tx.select({ slug: projects.slug }).from(projects)).map((p) => p.slug))
                )
              const [last] = await tx
                .select({ order: max(projects.order) })
                .from(projects)
                .where(eq(projects.category, "news"))
              const [created] = await tx
                .insert(projects)
                .values({
                  title: content.title,
                  slug,
                  descriptionIt: content.descriptionIt,
                  descriptionEn: content.descriptionEn,
                  link: content.link,
                  logo: content.logo,
                  category: "news",
                  order: (last?.order ?? -1) + 1,
                  createdBySub: viewer.sub,
                })
                .returning()
              await insertResources(tx, created.id, content.resources, viewer.sub)
              await addOwner(tx, created.id, requester, "creation", viewer.sub)
              const saved = await decide(tx, row, viewer, "approved", null, { projectId: created.id })
              await queueMail(
                tx,
                decisionMails(row, viewer, { kind: "creation", outcome: "approved" }, created.id, created.title)
              )
              return decided(saved, created.title, {
                owner: ownerTarget(created.id, row.requesterSub, created.title),
                project: { action: "create", target: projectTarget(created.id, created.title) },
              })
            }

            // A change: a project deleted meanwhile closed it.
            if (!project) fail("PROJECT_NOT_FOUND")
            const base = row.base ?? fail("REQUEST_NOT_FOUND")
            const proposal = published(content)
            const scalars: Partial<Pick<PublishedProjectContent, (typeof SCALAR_FIELDS)[number]>> = {}
            for (const field of SCALAR_FIELDS)
              if (!sameField(proposal, base, field)) Object.assign(scalars, { [field]: proposal[field] })
            const resources = !sameField(proposal, base, "resources")
            if (Object.keys(scalars).length > 0)
              await tx
                .update(projects)
                .set({ ...scalars, modifiedBySub: viewer.sub, legacyModifiedByTgId: null, updatedAt: new Date() })
                .where(eq(projects.id, project.id))
            if (resources) {
              await tx.delete(projectResources).where(eq(projectResources.projectId, project.id))
              await insertResources(tx, project.id, proposal.resources, viewer.sub)
            }
            const saved = await decide(tx, row, viewer, "approved")
            const title = scalars.title ?? project.title
            await queueMail(
              tx,
              decisionMails(row, viewer, { kind: "change", outcome: "approved" }, project.id, title, {
                owners: (await ownersOf(project.id, tx)).map((owner) => owner.sub),
              })
            )
            return decided(saved, title, {
              after: { ...auditState(saved), fields: [...Object.keys(scalars), ...(resources ? ["resources"] : [])] },
              project: { action: "update", target: projectTarget(project.id, title) },
            })
          })
          .catch((error: unknown) => {
            // A project saved meanwhile took the slug.
            if (violatedUnique(error) === "web_projects_slug_unique") fail("DUPLICATE_SLUG")
            throw error
          })
      },

      /**
       * Rejects a request, with the reason its requester reads. A change goes back to a draft its owners may fix and
       * send again; a new project is closed for good, and its logo deleted.
       */
      async reject(viewer: Viewer, input: { id: string; revision: number; reason: string }) {
        const outcome = await db.transaction(async (tx) => {
          await awaitMerges(tx)
          const { row, project } = await lockRequest(tx, input.id, wasSent)
          if (row.status !== "submitted") fail("REQUEST_DECIDED")
          if (row.revision !== input.revision) fail("STALE_REVISION")
          const saved =
            row.kind === "change"
              ? await decide(tx, row, viewer, "draft", input.reason, { submittedAt: null })
              : await decide(tx, row, viewer, "rejected", input.reason, closeWithoutLogo)
          const title = project?.title ?? row.content?.title ?? ""
          await queueMail(
            tx,
            row.kind === "change"
              ? project
                ? decisionMails(row, viewer, { kind: "change", outcome: "rejected" }, project.id, title, {
                    owners: (await ownersOf(project.id, tx)).map((owner) => owner.sub),
                  })
                : []
              : decisionMails(row, viewer, { kind: row.kind, outcome: "rejected" }, project?.id ?? null, title)
          )
          return {
            result: resultOf(saved),
            target: requestTarget(row.id, project?.title ?? row.content?.title),
            before: auditState(row),
            after: auditState(saved),
            discard: row.kind === "creation" ? (row.content?.logo ?? null) : null,
          }
        })
        await discardLogos([outcome.discard])
        return outcome
      },

      /**
       * The IT Lead finds that a new project already exists: the request is closed and becomes a claim on that project,
       * with the same message and verification, in the queue where the request was.
       */
      async markDuplicate(viewer: Viewer, input: { id: string; revision: number; projectId: number }) {
        const outcome = await db.transaction(async (tx) => {
          await awaitMerges(tx)
          // A creation has no project of its own: lock the existing one first, then the request.
          const project = await lockProject(tx, input.projectId)
          const { row } = await lockRequest(tx, input.id, wasSent)
          if (row.kind !== "creation")
            throw new TRPCError({ code: "BAD_REQUEST", message: "Only a new project can be a duplicate" })
          if (row.status !== "submitted") fail("REQUEST_DECIDED")
          if (row.revision !== input.revision) fail("STALE_REVISION")
          const saved = await decide(
            tx,
            row,
            viewer,
            "closed",
            `Il progetto esiste già: la richiesta è diventata una richiesta di gestione di «${project.title}».`,
            // The claim it becomes keeps the verification.
            { ...closeWithoutLogo, duplicateOf: project.id, verification: null }
          )
          // Already an owner, or already waiting for the IT Lead on that project: nothing more to ask.
          const [waiting] = await tx
            .select()
            .from(projectRequests)
            .where(
              and(
                eq(projectRequests.projectId, project.id),
                eq(projectRequests.requesterSub, row.requesterSub),
                eq(projectRequests.kind, "claim"),
                eq(projectRequests.status, "submitted")
              )
            )
          const owner = await owns(tx, project.id, row.requesterSub)
          const [claim] =
            owner || waiting
              ? [waiting ?? null]
              : await tx
                  .insert(projectRequests)
                  .values({
                    id: randomUUID(),
                    kind: "claim",
                    status: "submitted",
                    projectId: project.id,
                    requesterSub: row.requesterSub,
                    message: row.message,
                    verification: row.verification,
                    submittedAt: row.submittedAt,
                    createdAt: new Date(),
                    updatedAt: new Date(),
                  })
                  .returning()
          await queueMail(
            tx,
            decisionMails(
              row,
              viewer,
              { kind: "creation", outcome: "duplicate", claim: owner ? "owner" : waiting ? "waiting" : "opened" },
              project.id,
              row.content?.title ?? project.title,
              { existing: { id: project.id, title: project.title } }
            )
          )
          return {
            result: { ...resultOf(saved), claim: claim ? resultOf(claim) : null },
            target: requestTarget(row.id, row.content?.title),
            before: auditState(row),
            after: { ...auditState(saved), duplicateOf: project.id },
            claim: claim && !waiting ? requestTarget(claim.id, project.title) : null,
            discard: row.content?.logo ?? null,
          }
        })
        await discardLogos([outcome.discard])
        return outcome
      },

      /** Requests waiting for the IT Lead, for the navigation's counter. */
      async pendingCount() {
        const [row] = await db
          .select({ count: count() })
          .from(projectRequests)
          .where(eq(projectRequests.status, "submitted"))
        return row?.count ?? 0
      },
    },

    owners: {
      async list(projectId: number) {
        const [project] = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId))
        if (!project) fail("PROJECT_NOT_FOUND")
        return Promise.all(
          (await ownersOf(projectId)).map(async (owner) => {
            const account = await identity(owner.sub)
            return {
              sub: owner.sub,
              name: account.name,
              email: account.email ?? null,
              source: owner.source,
              since: owner.createdAt.toISOString(),
              addedBy: owner.addedBy,
            }
          })
        )
      },

      /**
       * Makes the account that uses `email` an owner at once, as associations' "Aggiungi referente". A claim it had on
       * the project waiting for the IT Lead is approved with it.
       */
      async add(viewer: Viewer, input: { projectId: number; email: string }) {
        const account = await findAccount(input.email)
        if (!account) fail("ACCOUNT_NOT_FOUND")
        const addresses = [input.email, account.email].map((email) => email?.trim().toLowerCase() || null)
        return db.transaction(async (tx) => {
          await awaitMerges(tx, account.sub)
          const project = await lockProject(tx, input.projectId)
          const { added, revokedInvites } = await addOwner(
            tx,
            project.id,
            { sub: account.sub, addresses },
            "operator",
            viewer.sub
          )
          if (!added) fail("ALREADY_OWNER")
          const now = new Date()
          const claims = await tx
            .update(projectRequests)
            .set({
              status: "approved",
              decidedBy: viewer.sub,
              decidedAt: now,
              updatedAt: now,
              revision: sql`${projectRequests.revision} + 1`,
            })
            .where(
              and(
                eq(projectRequests.projectId, project.id),
                eq(projectRequests.requesterSub, account.sub),
                eq(projectRequests.kind, "claim"),
                eq(projectRequests.status, "submitted")
              )
            )
            .returning()
          for (const claim of claims)
            await queueMail(
              tx,
              decisionMails(claim, viewer, { kind: "claim", outcome: "approved" }, project.id, project.title)
            )
          return {
            result: { projectId: project.id, sub: account.sub },
            target: ownerTarget(project.id, account.sub, project.title),
            before: { owner: false },
            after: { owner: true, source: "operator" as const, revokedInvites },
            approvedClaims: claims.map((claim) => requestTarget(claim.id, project.title)),
          }
        })
      },

      async remove(input: { projectId: number; sub: string }) {
        // Before the transaction, and never in the way of the removal.
        const addresses = await addressesOf(input.sub)
        return db.transaction(async (tx) => {
          await awaitMerges(tx)
          const project = await lockProject(tx, input.projectId)
          const [removed] = await tx
            .delete(projectOwners)
            .where(and(eq(projectOwners.projectId, project.id), eq(projectOwners.ownerSub, input.sub)))
            .returning()
          if (!removed) fail("NOT_OWNER", "NOT_FOUND")
          // Whoever is removed must not come back, or bring someone in, through an invitation sent before: one to their
          // address (sent before they became an owner another way), or one they sent, also as an account since merged into
          // theirs.
          const revokedInvites = await revokeInvites(
            tx,
            project.id,
            or(
              sentTo(addresses),
              eq(projectInvites.invitedBy, input.sub),
              inArray(
                projectInvites.invitedBy,
                tx.select({ sub: mergedSubjects.sub }).from(mergedSubjects).where(eq(mergedSubjects.intoSub, input.sub))
              )
            )
          )
          // The others stay for whoever they were sent to, but take the removed account back only with the IT Lead's yes.
          await tx
            .update(projectInvites)
            .set({ removedOwners: sql`array_append(${projectInvites.removedOwners}, ${input.sub})` })
            .where(
              and(
                eq(projectInvites.projectId, project.id),
                openInvite(),
                not(arrayContains(projectInvites.removedOwners, [input.sub]))
              )
            )
          return {
            result: { projectId: project.id, sub: input.sub },
            target: ownerTarget(project.id, input.sub, project.title),
            before: { owner: true, source: removed.source },
            after: { owner: false, revokedInvites },
          }
        })
      },
    },

    /**
     * An open invitation, for its landing page: the project, who invited, the address masked, and whether the viewer
     * uses it (accepting then makes them an owner at once, unless they were removed from the owners since), as
     * `invites.accept` judges it. Never the token or the full address. One no longer open (accepted, revoked or expired)
     * is still told to an owner of the project, who has nothing left to accept (adding someone as an owner revokes their
     * invitation); anyone else finds nothing.
     */
    async invitation(viewer: Viewer, token: string): Promise<ProjectInvitation> {
      const [row] = await db
        .select({
          projectId: projects.id,
          title: projects.title,
          slug: projects.slug,
          logo: projects.logo,
          email: projectInvites.email,
          invitedBy: projectInvites.invitedBy,
          removedOwners: projectInvites.removedOwners,
          expiresAt: projectInvites.expiresAt,
          open: sql<boolean>`${openInvite()}`,
        })
        .from(projectInvites)
        .innerJoin(projects, eq(projects.id, projectInvites.projectId))
        .where(eq(projectInvites.tokenHash, tokenHash(token)))
      if (!row) fail("INVITE_NOT_FOUND")
      const mine = await owns(db, row.projectId, viewer.sub)
      if (!row.open && !mine) fail("INVITE_NOT_FOUND")
      const [addressMatches, inviter] = await Promise.all([
        // Only a preview: without the directory, the address last known for the viewer. `accept` never settles for it.
        usesAddress(viewer.sub, row.email).catch(
          async () => (await identity(viewer.sub)).email?.trim().toLowerCase() === row.email.toLowerCase()
        ),
        identity(row.invitedBy),
      ])
      const removedOwner = row.removedOwners.includes(viewer.sub)
      return {
        projectId: row.projectId,
        title: row.title,
        slug: row.slug,
        logo: row.logo,
        email: maskEmail(row.email),
        invitedBy: inviter.name,
        expiresAt: row.expiresAt.toISOString(),
        addressMatches: addressMatches && !removedOwner,
        removedOwner,
        mine,
      }
    },

    invites: {
      /** A project's open invitations, oldest first: for its owners and the IT Lead. */
      async list(viewer: Viewer, projectId: number): Promise<ProjectInvite[]> {
        const [project] = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId))
        if (!project) fail("PROJECT_NOT_FOUND")
        if (!viewer.reviewer && !(await owns(db, projectId, viewer.sub))) fail("NOT_OWNER")
        const rows = await db
          .select()
          .from(projectInvites)
          .where(and(eq(projectInvites.projectId, projectId), openInvite()))
          .orderBy(asc(projectInvites.createdAt), asc(projectInvites.id))
        return Promise.all(rows.map(async (row) => inviteOut(row, (await identity(row.invitedBy)).name)))
      },

      /**
       * Invites an address to manage a project, for 14 days, and queues the email with the link to accept it: any owner
       * of the project, or the IT Lead. The invitation holds one of the project's owner places while it is open. An
       * address is invited to a project at most once a day, and an account sends at most 20 invitations a day.
       */
      async create(viewer: Viewer, input: { projectId: number; email: string }) {
        const email = input.email.trim()
        const address = email.toLowerCase()
        const token = randomBytes(32).toString("base64url")
        // Imported here, as the cipher reads its key when loaded: `closeProjectRequests` and the tests need none.
        const { sealInviteMail } = await import("./mail-secret")
        // Before the transaction, so that it finds the directory and the merges already cached.
        const { name: inviterName } = await identity(viewer.sub)
        await Promise.all((await ownersOf(input.projectId)).map((owner) => addressOf(owner.sub)))
        return db
          .transaction(async (tx) => {
            await awaitMerges(tx, viewer.sub)
            const project = await lockProject(tx, input.projectId)
            if (!viewer.reviewer && !(await owns(tx, project.id, viewer.sub))) fail("NOT_OWNER")
            const owners = await ownersOf(project.id, tx)
            const addresses = await Promise.all(owners.map(async (owner) => (await identity(owner.sub)).email))
            if (addresses.some((owner) => owner?.trim().toLowerCase() === address)) fail("ALREADY_OWNER")
            const now = new Date()
            const sameAddress = and(
              eq(projectInvites.projectId, project.id),
              sql`lower(${projectInvites.email}) = ${address}`
            )
            // An expired invitation to the address gives way to the new one: it holds nothing any more.
            await tx
              .delete(projectInvites)
              .where(
                and(
                  sameAddress,
                  isNull(projectInvites.acceptedAt),
                  isNull(projectInvites.revokedAt),
                  lte(projectInvites.expiresAt, now)
                )
              )
            const previous = await tx
              .select({ acceptedAt: projectInvites.acceptedAt, revokedAt: projectInvites.revokedAt })
              .from(projectInvites)
              .where(
                and(
                  sameAddress,
                  or(
                    and(isNull(projectInvites.acceptedAt), isNull(projectInvites.revokedAt)),
                    gt(projectInvites.createdAt, new Date(now.getTime() - DAY_MS))
                  )
                )
              )
            if (previous.some((invite) => !invite.acceptedAt && !invite.revokedAt)) fail("INVITE_OPEN")
            if (previous.length) fail("INVITE_LIMIT")
            // The account's invitations of the last day, counted one call at a time across its projects.
            await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`project-invites:${viewer.sub}`}, 0))`)
            const [sent] = await tx
              .select({ count: count() })
              .from(projectInvites)
              .where(
                and(
                  eq(projectInvites.invitedBy, viewer.sub),
                  gt(projectInvites.createdAt, new Date(now.getTime() - DAY_MS))
                )
              )
            if ((sent?.count ?? 0) >= MAX_DAILY_PROJECT_INVITES) fail("INVITE_LIMIT")
            if (owners.length + (await openInvites(tx, project.id)) >= MAX_PROJECT_OWNERS) fail("OWNER_LIMIT")

            const expiresAt = new Date(now.getTime() + PROJECT_INVITE_DAYS * DAY_MS)
            const [row] = await tx
              .insert(projectInvites)
              .values({
                id: randomUUID(),
                projectId: project.id,
                email,
                tokenHash: tokenHash(token),
                invitedBy: viewer.sub,
                expiresAt,
                updatedAt: now,
              })
              .returning()
            const mail = inviteMail({
              dashboardUrl: deps.dashboardUrl,
              inviteId: row.id,
              email,
              token,
              title: project.title,
              inviterName,
              expiresAt,
            })
            await queueMail(tx, [sealInviteMail(mail)])
            return {
              invite: inviteOut(row, inviterName),
              target: inviteTarget(row.id, project.title),
              after: { projectId: project.id, state: "open", expiresAt: expiresAt.toISOString() },
            }
          })
          .catch((error: unknown) => {
            if (error instanceof TRPCError) throw error
            if (violatedUnique(error) === "web_project_invites_open_idx") fail("INVITE_OPEN")
            // Not the error: the driver's message and parameters carry the address and the sealed link.
            logger.error({ projectId: input.projectId }, "Project invitation not saved")
            throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Could not save the invitation" })
          })
      },

      /** Revokes an open invitation: any owner of its project, or the IT Lead. Its email, if not sent yet, is not. */
      async revoke(viewer: Viewer, id: string) {
        return db.transaction(async (tx) => {
          await awaitMerges(tx, viewer.sub)
          const [peek] = await tx
            .select({ projectId: projectInvites.projectId })
            .from(projectInvites)
            .where(eq(projectInvites.id, id))
          if (!peek) fail("INVITE_NOT_FOUND")
          const project = await lockProject(tx, peek.projectId)
          if (!viewer.reviewer && !(await owns(tx, project.id, viewer.sub))) fail("NOT_OWNER")
          const now = new Date()
          const [revoked] = await tx
            .update(projectInvites)
            .set({ revokedAt: now, updatedAt: now })
            .where(and(eq(projectInvites.id, id), openInvite(now)))
            .returning({ id: projectInvites.id })
          if (!revoked) fail("INVITE_NOT_FOUND")
          return {
            result: { id, projectId: project.id },
            target: inviteTarget(id, project.title),
            before: { state: "open" },
            after: { state: "revoked" },
          }
        })
      },

      /**
       * Accepts an invitation, once. The account that uses the invited address (as PoliNetwork Auth's directory knows it)
       * becomes an owner at once, vouched for by whoever invited it, and a claim it had waiting on the project is
       * approved with it. Any other account, and an owner removed since the invitation was sent, opens a claim for the IT
       * Lead instead, with a verification as every claim needs. While the directory cannot be read nobody accepts
       * (`SERVICE_UNAVAILABLE`) and the invitation stays open: a guess could make the invited account wait for the IT
       * Lead, and use up its invitation. The same account accepting again gets the same answer (`replay`).
       */
      async accept(
        viewer: Viewer,
        input: { token: string; verification?: ProjectVerification | null; message?: string }
      ) {
        const digest = tokenHash(input.token)
        const [peek] = await db
          .select({
            id: projectInvites.id,
            projectId: projectInvites.projectId,
            email: projectInvites.email,
            acceptedBy: projectInvites.acceptedBy,
            removedOwners: projectInvites.removedOwners,
            open: sql<boolean>`${openInvite()}`,
          })
          .from(projectInvites)
          .where(eq(projectInvites.tokenHash, digest))
        if (!peek) fail("INVITE_NOT_FOUND")
        if (peek.acceptedBy === viewer.sub) return replayAcceptance(viewer, peek.id)
        // Told before the verification is asked for; the transaction checks both again under its locks.
        if (await owns(db, peek.projectId, viewer.sub)) fail("ALREADY_OWNER")
        if (!peek.open) fail("INVITE_NOT_FOUND")
        const sameAddress = await usesAddress(viewer.sub, peek.email)
        const atOnce = (invite: { removedOwners: string[] }) =>
          sameAddress && !invite.removedOwners.includes(viewer.sub)
        const verification = input.verification ?? null
        if (!atOnce(peek) && !verification) fail("VERIFICATION_REQUIRED")
        const outcome = await db
          .transaction(async (tx) => {
            await awaitMerges(tx, viewer.sub)
            const [invite] = await tx.select().from(projectInvites).where(eq(projectInvites.id, peek.id))
            if (!invite) fail("INVITE_NOT_FOUND")
            // The project, then the invitation: the order every writer here locks them in.
            const [project] = await tx
              .select({ id: projects.id, title: projects.title })
              .from(projects)
              .where(eq(projects.id, invite.projectId))
              .for("update")
            if (!project) fail("INVITE_NOT_FOUND")
            const [locked] = await tx.select().from(projectInvites).where(eq(projectInvites.id, peek.id)).for("update")
            if (locked?.acceptedBy === viewer.sub) return null
            const now = new Date()
            if (await owns(tx, project.id, viewer.sub)) fail("ALREADY_OWNER")
            if (!locked || locked.acceptedAt || locked.revokedAt || locked.expiresAt <= now) fail("INVITE_NOT_FOUND")
            // Only once this is no replay, which keeps its answer whatever the Recapiti are now. They stay as they are until
            // this commits.
            const invited = atOnce(locked)
            // Removed since the first read.
            if (!invited && !verification) fail("VERIFICATION_REQUIRED")
            if (!invited) await checkContact(tx, verification)
            const accepted = { acceptedBy: viewer.sub, acceptedAt: now, updatedAt: now }
            const target = inviteTarget(locked.id, project.title)

            if (invited) {
              await tx.update(projectInvites).set(accepted).where(eq(projectInvites.id, locked.id))
              // Its own place is free now that it is accepted: the owner takes it.
              await addOwner(
                tx,
                project.id,
                { sub: viewer.sub, addresses: [locked.email.toLowerCase()] },
                "invite",
                locked.invitedBy
              )
              const claims = await tx
                .update(projectRequests)
                .set({
                  status: "approved",
                  decidedBy: locked.invitedBy,
                  decidedAt: now,
                  updatedAt: now,
                  revision: sql`${projectRequests.revision} + 1`,
                })
                .where(
                  and(
                    eq(projectRequests.projectId, project.id),
                    eq(projectRequests.requesterSub, viewer.sub),
                    eq(projectRequests.kind, "claim"),
                    eq(projectRequests.status, "submitted")
                  )
                )
                .returning({ id: projectRequests.id })
              return {
                result: { projectId: project.id, outcome: "owner" as const, request: null },
                target,
                after: { state: "accepted", outcome: "owner" },
                owner: ownerTarget(project.id, viewer.sub, project.title),
                claim: null,
                approvedClaims: claims.map((claim) => requestTarget(claim.id, project.title)),
              }
            }

            const owners = await ownersOf(project.id, tx)
            // This invitation's place is given up: the IT Lead decides the claim within the limit, as any other.
            if (owners.length + (await openInvites(tx, project.id)) - 1 >= MAX_PROJECT_OWNERS) fail("OWNER_LIMIT")
            const [claim] = await tx
              .insert(projectRequests)
              .values({
                id: randomUUID(),
                kind: "claim",
                status: "submitted",
                projectId: project.id,
                requesterSub: viewer.sub,
                message: input.message?.trim() || (sameAddress ? REMOVED_OWNER_CLAIM_MESSAGE : INVITE_CLAIM_MESSAGE),
                verification,
                submittedAt: now,
                createdAt: now,
                updatedAt: now,
              })
              .returning()
            await tx
              .update(projectInvites)
              .set({ ...accepted, requestId: claim.id })
              .where(eq(projectInvites.id, locked.id))
            return {
              result: {
                projectId: project.id,
                outcome: "claim" as const,
                request: myRequest({ ...claim, projectTitle: project.title, proposedTitle: null }),
              },
              target,
              after: { state: "accepted", outcome: "claim", verification: verification?.method ?? null },
              owner: null,
              claim: requestTarget(claim.id, project.title),
              approvedClaims: [],
            }
          })
          .catch((error: unknown) => {
            if (violatedUnique(error) === "web_project_requests_open_claim_idx") fail("CLAIM_OPEN")
            throw error
          })
        // Accepted by this account in the meantime: answered as the first time.
        if (!outcome) return replayAcceptance(viewer, peek.id)
        return { ...outcome, replay: false as const, before: { state: "open" } }
      },
    },
  }
}
export type ProjectPortalService = ReturnType<typeof createProjectPortalService>
