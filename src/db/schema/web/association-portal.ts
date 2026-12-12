import { sql } from "drizzle-orm"
import { boolean, check, customType, index, integer, text, timestamp, uuid, varchar } from "drizzle-orm/pg-core"
import type { EventContent, EventManager, EventStatus, EventTransition } from "@/associations/contract"
import type { EventCollaborationDecisions, PublishedEvent } from "@/associations/events"
import type { QueuedMail } from "@/associations/mail-secret"
import type { Record } from "@/associations/service"
import { createTable } from "../create-table"

/**
 * jsonb that reaches PostgreSQL as an object. Drizzle's `jsonb()` with Bun SQL sends a JSON-encoded string, which is
 * stored as a jsonb *string*: reads still parse, but `state->'published'` and other JSON operators then match nothing.
 */
export const jsonObject = <T>(name?: string) =>
  customType<{ data: T; driverData: T }>({ dataType: () => "jsonb", toDriver: (value) => value })(name ?? "")

// One locked aggregate per association: requests, membership and publication change atomically.
export const associationRegistry = createTable.web("association_registry", {
  id: uuid().primaryKey(),
  state: jsonObject<Record>().notNull(),
  creationKey: text("creation_key").notNull().unique(),
})
export const associationMail = createTable.web("association_mail", {
  id: uuid().primaryKey(),
  mail: jsonObject<QueuedMail>().notNull(),
  attempts: integer().notNull().default(0),
  nextAttempt: timestamp("next_attempt", { withTimezone: true }).notNull().defaultNow(),
  sentAt: timestamp("sent_at", { withTimezone: true }),
})

// Calendar events, one row each: many per association, and an operator queue across associations.
export const associationEvent = createTable.web(
  "association_event",
  {
    id: uuid().primaryKey(),
    // Null for PoliNetwork's own event.
    associationId: uuid("association_id").references(() => associationRegistry.id),
    // Who prepares and sends it: the association's representatives, or PoliNetwork's Direttivo.
    managedBy: varchar("managed_by", { length: 16 }).$type<EventManager>().notNull().default("association"),
    status: varchar({ length: 24 }).$type<EventStatus>().notNull(),
    revision: integer().notNull().default(0),
    content: jsonObject<EventContent>().notNull(),
    collaborationDecisions: jsonObject<EventCollaborationDecisions>("collaboration_decisions")
      .notNull()
      .default(sql`'{}'::jsonb`),
    // What the website shows: the version PoliNetwork last approved, kept while a change is reviewed.
    published: jsonObject<PublishedEvent>("published"),
    // Copied from the content, so that the calendar can be filtered and sorted in SQL.
    startsAt: timestamp("starts_at", { withTimezone: true }),
    endsAt: timestamp("ends_at", { withTimezone: true }),
    createdBy: text("created_by").notNull(),
    createdByName: text("created_by_name").notNull(),
    createdByEmail: text("created_by_email").notNull(),
    submittedBy: text("submitted_by"),
    // The latest submission's history entry and the revision it reached (see `CalendarEvent`).
    submissionId: uuid("submission_id"),
    submittedRevision: integer("submitted_revision"),
    submittedByName: text("submitted_by_name").notNull().default(""),
    submittedByEmail: text("submitted_by_email").notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [
    check(
      "web_association_event_status",
      sql`${t.status} IN ('draft', 'submitted', 'changes_requested', 'approved', 'rejected', 'cancelled')`
    ),
    check("web_association_event_managed_by", sql`${t.managedBy} IN ('association', 'polinetwork')`),
    // Only the Direttivo prepares an event without an association.
    check("web_association_event_owner", sql`${t.associationId} IS NOT NULL OR ${t.managedBy} = 'polinetwork'`),
    index("web_association_event_association_idx").on(t.associationId),
    index("web_association_event_calendar_idx").on(t.status, t.startsAt),
    // The events an association co-organizes (`content->'coOrganizerIds' @> ...`).
    index("web_association_event_co_organizers_idx").using("gin", sql`(${t.content} -> 'coOrganizerIds')`),
    // And those it is credited for on the website, which a change under review may have dropped.
    index("web_association_event_published_co_organizers_idx").using(
      "gin",
      sql`(${t.published} -> 'content' -> 'coOrganizerIds')`
    ),
  ]
)
// An event's history: status changes and comments, never changed once written (a trigger enforces it).
export const associationEventTransition = createTable.web(
  "association_event_transition",
  {
    id: uuid().primaryKey(),
    eventId: uuid("event_id")
      .notNull()
      .references(() => associationEvent.id),
    kind: varchar({ length: 16 }).$type<EventTransition["kind"]>().notNull(),
    fromStatus: varchar("from_status", { length: 24 }).$type<EventStatus>(),
    toStatus: varchar("to_status", { length: 24 }).$type<EventStatus>(),
    actorName: text("actor_name").notNull(),
    note: text().notNull().default(""),
    internal: boolean().notNull().default(false),
    at: timestamp({ withTimezone: true }).notNull(),
  },
  (t) => [
    check(
      "web_association_event_transition_kind",
      sql`${t.kind} IN ('transition', 'comment', 'deleted', 'collaboration', 'restored')`
    ),
    check(
      "web_association_event_transition_from",
      sql`${t.fromStatus} IN ('draft', 'submitted', 'changes_requested', 'approved', 'rejected', 'cancelled')`
    ),
    check(
      "web_association_event_transition_to",
      sql`${t.toStatus} IN ('draft', 'submitted', 'changes_requested', 'approved', 'rejected', 'cancelled')`
    ),
    index("web_association_event_transition_event_idx").on(t.eventId, t.at),
  ]
)
// Portal-wide settings the Direttivo writes, one row per key (`supportContacts`).
export const associationSettings = createTable.web("association_settings", {
  key: varchar({ length: 64 }).primaryKey(),
  value: jsonObject<unknown>().notNull(),
  updatedBy: text("updated_by").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
})
