import { randomUUID } from "node:crypto"
import { TRPCError } from "@trpc/server"
import { and, asc, count, desc, eq, inArray, ne, notInArray, type SQL, sql } from "drizzle-orm"
import type { DB } from "@/db"
import { mergedSubjects } from "@/db/schema/common/account-merges"
import { projectOwners, projectRequests } from "@/db/schema/web/project-portal"
import { projectResources, projects } from "@/db/schema/web/projects"
import { lockAccountMerge } from "@/idp/account-merge-lock"
import { violatedUnique } from "@/utils/db"
import { ReasonError } from "@/utils/reason"
import {
  MAX_PROJECT_OWNERS,
  type MyProjectRequest,
  type ProjectDetail,
  type ProjectDirectory,
  type ProjectMine,
  type ProjectOwner,
  type ProjectOwnerSource,
  type ProjectPortalReason,
  type ProjectRequestKind,
  type ProjectRequestStatus,
  type ProjectReviewDetail,
  type ProjectReviewItem,
  type ProjectSupportContacts,
  type ProjectVerification,
  whatsappNumberSchema,
} from "./contract"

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

type Database = typeof DB
export type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0]
type Reader = Pick<Database, "select">
type Request = typeof projectRequests.$inferSelect

const OPEN_STATUSES: ProjectRequestStatus[] = ["draft", "submitted"]
/** Requests and projects an account's `mine` lists at most. */
const MINE_LIMIT = 200
/** Decided requests the queue lists after the submitted ones. */
const QUEUE_DECIDED_LIMIT = 300

const STATUS_OF: Record<
  ProjectPortalReason,
  "BAD_REQUEST" | "FORBIDDEN" | "NOT_FOUND" | "CONFLICT" | "SERVICE_UNAVAILABLE"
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
type RequestRow = {
  id: string
  kind: ProjectRequestKind
  status: ProjectRequestStatus
  projectId: number | null
  projectTitle: string | null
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
  message: row.message,
  verification: row.verification,
  decisionReason: row.decisionReason,
  revision: row.revision,
  submittedAt: iso(row.submittedAt),
  decidedAt: iso(row.decidedAt),
  createdAt: row.createdAt.toISOString(),
  updatedAt: updatedOf(row),
})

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
  const closed = await tx
    .update(projectRequests)
    .set({
      status: "closed",
      // Nobody will contact the requester any more: their address or number goes at once.
      verification: null,
      decisionReason: "Il progetto è stato eliminato.",
      decidedBy: actor,
      decidedAt: now,
      updatedAt: now,
      revision: sql`${projectRequests.revision} + 1`,
    })
    .where(and(eq(projectRequests.projectId, projectId), inArray(projectRequests.status, OPEN_STATUSES)))
    .returning({ id: projectRequests.id, kind: projectRequests.kind })
  return closed
}

/**
 * The Progetti portal (`web.projectPortal`): any signed-in account reads the published projects and claims one; the IT
 * Lead decides and manages owners. Ownership is a row in `web_project_owners`, checked on every call.
 */
export function createProjectPortalService(deps: {
  db: Database
  identity: Identity
  findAccount: FindAccount
  contacts: SupportContactStore
}) {
  const { db, identity, findAccount, contacts } = deps
  /**
   * Reads that must agree with each other (owners and claims, the queue's two halves) from one snapshot: an approval
   * writes both at once, and Read Committed would let each read see a different side of it.
   */
  const snapshot = <T>(read: (tx: Tx) => Promise<T>) =>
    db.transaction(read, { isolationLevel: "repeatable read", accessMode: "read only" })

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
    decisionReason: string | null = null
  ) => {
    const now = new Date()
    const [saved] = await tx
      .update(projectRequests)
      .set({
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

  /** Inserts an owner, under the project's lock, unless the project already has as many as it may. */
  const addOwner = async (tx: Tx, projectId: number, sub: string, source: ProjectOwnerSource, addedBy: string) => {
    const owners = await ownersOf(projectId, tx)
    if (owners.some((owner) => owner.sub === sub)) return false
    if (owners.length >= MAX_PROJECT_OWNERS) fail("OWNER_LIMIT")
    await tx.insert(projectOwners).values({ projectId, ownerSub: sub, source, addedBy, updatedAt: new Date() })
    return true
  }

  return {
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
              .where(eq(projectRequests.requesterSub, viewer.sub))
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

    /** One of the viewer's requests; anyone else's is not found. */
    async request(viewer: Viewer, id: string): Promise<MyProjectRequest> {
      const [row] = await db
        .select(requestColumns)
        .from(projectRequests)
        .leftJoin(projects, eq(projects.id, projectRequests.projectId))
        .where(and(eq(projectRequests.id, id), eq(projectRequests.requesterSub, viewer.sub)))
      return row ? myRequest(row) : fail("REQUEST_NOT_FOUND")
    },

    /** Asks the IT Lead to make the viewer an owner of a project. */
    async claim(viewer: Viewer, input: { projectId: number; message: string; verification: ProjectVerification }) {
      const { verification } = input
      // A number is compared by its digits only once it reads as one: "office +39 300…" is not the listed number.
      if (
        verification.method === "message" &&
        verification.channel === "whatsapp" &&
        !whatsappNumberSchema.safeParse(verification.to).success
      )
        fail("UNLISTED_CONTACT")
      return db
        .transaction(async (tx) => {
          await awaitMerges(tx, viewer.sub)
          // Shared with other claims, exclusive with deletions, decisions and changes of owners.
          const project = await lockProject(tx, input.projectId, "key share")
          if (verification.method === "message") {
            // Only a contact listed until this claim commits: the IT Lead looks for the message there.
            const current = await contacts.getShared(tx)
            const listed =
              verification.channel === "email"
                ? current.emails.some((email) => email.toLowerCase() === verification.to.toLowerCase())
                : current.whatsapp.some((number) => sameNumber(number, verification.to))
            if (!listed) fail("UNLISTED_CONTACT")
          }
          const owners = await ownersOf(project.id, tx)
          if (owners.some((owner) => owner.sub === viewer.sub)) fail("ALREADY_OWNER")
          if (owners.length >= MAX_PROJECT_OWNERS) fail("OWNER_LIMIT")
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
            request: myRequest({ ...row, projectTitle: project.title }),
            target: requestTarget(row.id, project.title),
            after: { ...auditState(row), verification: verification.method },
          }
        })
        .catch((error: unknown) => {
          if (violatedUnique(error) === "web_project_requests_open_claim_idx") fail("CLAIM_OPEN")
          throw error
        })
    },

    /** The requester takes back a claim the IT Lead has not decided yet. */
    async withdraw(viewer: Viewer, input: { id: string; revision: number }) {
      return db.transaction(async (tx) => {
        await awaitMerges(tx, viewer.sub)
        const { row, project } = await lockRequest(tx, input.id, (r) => r.requesterSub === viewer.sub)
        if (row.kind !== "claim" || row.status !== "submitted") fail("REQUEST_DECIDED")
        if (row.revision !== input.revision) fail("STALE_REVISION")
        const now = new Date()
        const [saved] = await tx
          .update(projectRequests)
          .set({ status: "withdrawn", verification: null, updatedAt: now, revision: row.revision + 1 })
          .where(eq(projectRequests.id, row.id))
          .returning()
        return {
          result: { id: saved.id, status: saved.status, revision: saved.revision },
          target: requestTarget(row.id, project?.title),
          before: auditState(row),
          after: auditState(saved),
        }
      })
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
        const conditions: SQL[] = [ne(projectRequests.status, "draft")]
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
          .select(requestColumns)
          .from(projectRequests)
          .leftJoin(projects, eq(projects.id, projectRequests.projectId))
          .where(and(eq(projectRequests.id, id), ne(projectRequests.status, "draft")))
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
        return {
          ...myRequest(row),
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

      /** Approves a claim: its requester becomes an owner at once, within the owner limit. */
      async approve(viewer: Viewer, input: { id: string; revision: number }) {
        return db.transaction(async (tx) => {
          await awaitMerges(tx)
          const { row, project } = await lockRequest(tx, input.id, (r) => r.status !== "draft")
          if (row.status !== "submitted") fail("REQUEST_DECIDED")
          if (row.revision !== input.revision) fail("STALE_REVISION")
          // New projects and proposals are decided from phase 3 (PoliNetworkOrg/backend#249).
          if (row.kind !== "claim")
            throw new TRPCError({ code: "BAD_REQUEST", message: "Only claims can be decided for now" })
          if (!project) fail("PROJECT_NOT_FOUND")
          // An owner already (added by the IT Lead meanwhile): the claim is granted all the same.
          const added = await addOwner(tx, project.id, row.requesterSub, "claim", viewer.sub)
          const saved = await decide(tx, row, viewer, "approved")
          return {
            result: { id: saved.id, status: saved.status, revision: saved.revision },
            target: requestTarget(row.id, project.title),
            before: auditState(row),
            after: auditState(saved),
            owner: added ? ownerTarget(project.id, row.requesterSub, project.title) : null,
          }
        })
      },

      /** Rejects a request, with the reason its requester reads. */
      async reject(viewer: Viewer, input: { id: string; revision: number; reason: string }) {
        return db.transaction(async (tx) => {
          await awaitMerges(tx)
          const { row, project } = await lockRequest(tx, input.id, (r) => r.status !== "draft")
          if (row.status !== "submitted") fail("REQUEST_DECIDED")
          if (row.revision !== input.revision) fail("STALE_REVISION")
          if (row.kind !== "claim")
            throw new TRPCError({ code: "BAD_REQUEST", message: "Only claims can be decided for now" })
          const saved = await decide(tx, row, viewer, "rejected", input.reason)
          return {
            result: { id: saved.id, status: saved.status, revision: saved.revision },
            target: requestTarget(row.id, project?.title),
            before: auditState(row),
            after: auditState(saved),
          }
        })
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
        return db.transaction(async (tx) => {
          await awaitMerges(tx, account.sub)
          const project = await lockProject(tx, input.projectId)
          if (!(await addOwner(tx, project.id, account.sub, "operator", viewer.sub))) fail("ALREADY_OWNER")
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
            .returning({ id: projectRequests.id })
          return {
            result: { projectId: project.id, sub: account.sub },
            target: ownerTarget(project.id, account.sub, project.title),
            before: { owner: false },
            after: { owner: true, source: "operator" as const },
            approvedClaims: claims.map((claim) => requestTarget(claim.id, project.title)),
          }
        })
      },

      async remove(input: { projectId: number; sub: string }) {
        return db.transaction(async (tx) => {
          await awaitMerges(tx)
          const project = await lockProject(tx, input.projectId)
          const [removed] = await tx
            .delete(projectOwners)
            .where(and(eq(projectOwners.projectId, project.id), eq(projectOwners.ownerSub, input.sub)))
            .returning()
          if (!removed) fail("NOT_OWNER", "NOT_FOUND")
          return {
            result: { projectId: project.id, sub: input.sub },
            target: ownerTarget(project.id, input.sub, project.title),
            before: { owner: true, source: removed.source },
            after: { owner: false },
          }
        })
      },
    },
  }
}
export type ProjectPortalService = ReturnType<typeof createProjectPortalService>
