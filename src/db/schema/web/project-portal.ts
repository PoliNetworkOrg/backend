import { sql } from "drizzle-orm"
import { check, index, integer, primaryKey, text, timestamp, uniqueIndex, uuid, varchar } from "drizzle-orm/pg-core"
import { timeColumns } from "@/db/columns"
import type {
  ProjectContent,
  ProjectOwnerSource,
  ProjectRequestKind,
  ProjectRequestStatus,
  ProjectVerification,
} from "@/projects/contract"
import type { StoredProjectMail } from "@/projects/mail"
import { createTable } from "../create-table"
import { jsonObject } from "./association-portal"
import { projects } from "./projects"

/**
 * The accounts that manage a project from the Progetti portal. Ownership is this row, never a role in Auth: access
 * starts when the row is written and ends when it is deleted.
 */
export const projectOwners = createTable.web(
  "project_owners",
  {
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    ownerSub: text("owner_sub").notNull(),
    /** How the account became an owner: an approved claim or creation, the IT Lead, or an accepted invitation. */
    source: varchar({ length: 16 }).$type<ProjectOwnerSource>().notNull(),
    /** Who made it an owner: the IT Lead who approved or added it, or the owner who invited it. */
    addedBy: text("added_by").notNull(),
    ...timeColumns,
  },
  (t) => [
    primaryKey({ name: "web_project_owners_pk", columns: [t.projectId, t.ownerSub] }),
    index("web_project_owners_owner_idx").on(t.ownerSub),
    check("web_project_owners_source_check", sql`${t.source} IN ('claim', 'creation', 'operator', 'invite')`),
  ]
)

/**
 * What an account asks of the IT Lead: to manage an existing project (`claim`), to publish a new one (`creation`) or
 * to change one it owns (`change`). Only the IT Lead (`projects:review`) decides. Every write raises `revision`.
 */
export const projectRequests = createTable.web(
  "project_requests",
  {
    id: uuid().primaryKey(),
    kind: varchar({ length: 16 }).$type<ProjectRequestKind>().notNull(),
    status: varchar({ length: 16 }).$type<ProjectRequestStatus>().notNull(),
    /** The project claimed or changed, or the one an approved creation made. Null once the project is deleted. */
    projectId: integer("project_id").references(() => projects.id, { onDelete: "set null" }),
    requesterSub: text("requester_sub").notNull(),
    /** The requester's explanation for the IT Lead. */
    message: text().notNull().default(""),
    /** The proposed content, for creations and changes. */
    content: jsonObject<ProjectContent>("content"),
    /**
     * For a change: the published content it was prepared against (per field, for one saved again after a direct edit),
     * and from `submit` the one it was sent against.
     */
    base: jsonObject<ProjectContent>("base"),
    /** How the requester proves the project is theirs; only they and the IT Lead read it. */
    verification: jsonObject<ProjectVerification>("verification"),
    /** The IT Lead's reason for a rejection, or why the request was closed. */
    decisionReason: text("decision_reason"),
    decidedBy: text("decided_by"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    /** Null until it is sent, and for a change that is a draft again: the IT Lead reads only requests that have it. */
    submittedAt: timestamp("submitted_at", { withTimezone: true }),
    /** For a creation the IT Lead marked as a duplicate: the existing project it turned into a claim on. */
    duplicateOf: integer("duplicate_of").references(() => projects.id, { onDelete: "set null" }),
    revision: integer().notNull().default(0),
    ...timeColumns,
  },
  (t) => [
    check("web_project_requests_kind_check", sql`${t.kind} IN ('claim', 'creation', 'change')`),
    check(
      "web_project_requests_status_check",
      sql`${t.status} IN ('draft', 'submitted', 'approved', 'rejected', 'withdrawn', 'closed')`
    ),
    // One open proposal per project, shared by its owners.
    uniqueIndex("web_project_requests_open_change_idx")
      .on(t.projectId)
      .where(sql`${t.kind} = 'change' AND ${t.status} IN ('draft', 'submitted')`),
    // One claim waiting for the IT Lead per account and project.
    uniqueIndex("web_project_requests_open_claim_idx")
      .on(t.projectId, t.requesterSub)
      .where(sql`${t.kind} = 'claim' AND ${t.status} = 'submitted'`),
    // The IT Lead's queue.
    index("web_project_requests_queue_idx").on(t.status, t.kind, t.submittedAt),
    index("web_project_requests_requester_idx").on(t.requesterSub),
    index("web_project_requests_project_idx").on(t.projectId),
  ]
)

// Settings of the Progetti portal the IT Lead writes, one row per key (`supportContacts`), apart from the associations'.
export const projectSettings = createTable.web("project_settings", {
  key: varchar({ length: 64 }).primaryKey(),
  value: jsonObject<unknown>().notNull(),
  updatedBy: text("updated_by").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
})

/**
 * The Progetti portal's outbox (`src/projects/mail-outbox.ts`), shaped as the associations' first one: a row is queued
 * in the transaction that decides, claimed with a lease (`next_attempt` moves past the lease while it is sent), retried
 * with a backoff, and closed with `sent_at` once delivered, canceled or out of attempts. A closed row keeps ids only and
 * is deleted 30 days later. No account's address is stored: it is read when sending. An invitation's email keeps the
 * invited address (`to.email`), which may have no account yet, until the row closes.
 */
export const projectMail = createTable.web(
  "project_mail",
  {
    id: uuid().primaryKey(),
    mail: jsonObject<StoredProjectMail>().notNull(),
    attempts: integer().notNull().default(0),
    /** When an open row is due, or when the lease of the attempt sending it expires. */
    nextAttempt: timestamp("next_attempt", { withTimezone: true }).notNull().defaultNow(),
    /** Set exactly when the row is closed (delivered, canceled or undeliverable). */
    sentAt: timestamp("sent_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // The open rows only, in the order the outbox claims them: keep `sent_at IS NULL` in the claim to use it.
    index("web_project_mail_open_idx")
      .on(t.nextAttempt, t.id)
      .where(sql`${t.sentAt} IS NULL`),
  ]
)

/**
 * An owner's invitation to manage a project (`invites.create`). The token exists only in the email: the row keeps its
 * SHA-256 (`token_hash`). An invitation is open until it is accepted, revoked or expires; open ones count towards the
 * project's owner limit, and an address has at most one open per project (an expired one is deleted when the address is
 * invited again). Accepted by the account that uses the address, it makes that account an owner; by any other, or by an
 * owner removed since it was sent (`removed_owners`), it opens a claim for the IT Lead (`request_id`).
 */
export const projectInvites = createTable.web(
  "project_invites",
  {
    id: uuid().primaryKey(),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    /** The invited address, as the inviting owner wrote it. Never logged or audited. */
    email: varchar({ length: 320 }).notNull(),
    tokenHash: varchar("token_hash", { length: 64 }).notNull(),
    /** The owner (or the IT Lead) who invited. The invitation stays valid if they leave the project. */
    invitedBy: text("invited_by").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    acceptedBy: text("accepted_by"),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    /** The accounts the IT Lead removed from the owners while the invitation was open: only a claim brings them back. */
    removedOwners: text("removed_owners").array().notNull().default([]),
    /** The claim an acceptance by another account, or a removed owner, opened, for the IT Lead to decide. */
    requestId: uuid("request_id").references(() => projectRequests.id, { onDelete: "set null" }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    ...timeColumns,
  },
  (t) => [
    uniqueIndex("web_project_invites_token_idx").on(t.tokenHash),
    // One open invitation per address and project; expiry is checked by the service.
    uniqueIndex("web_project_invites_open_idx")
      .on(t.projectId, sql`lower(${t.email})`)
      .where(sql`${t.acceptedAt} IS NULL AND ${t.revokedAt} IS NULL`),
    // The invitations an account sent in the last day.
    index("web_project_invites_inviter_idx").on(t.invitedBy, t.createdAt),
    // The invitations to the viewer's address, for their Home.
    index("web_project_invites_email_idx").on(sql`lower(${t.email})`),
    index("web_project_invites_request_idx").on(t.requestId),
    check(
      "web_project_invites_accepted_check",
      sql`(${t.acceptedAt} IS NULL) = (${t.acceptedBy} IS NULL) AND NOT (${t.acceptedAt} IS NOT NULL AND ${t.revokedAt} IS NOT NULL)`
    ),
  ]
)
