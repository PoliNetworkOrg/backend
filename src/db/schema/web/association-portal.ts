import { sql } from "drizzle-orm"
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  customType,
  index,
  integer,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core"
import type {
  CreditBucket,
  CreditEntryKind,
  CreditRules,
  EventContent,
  EventManager,
  EventStatus,
  EventTransition,
  PromotionContent,
  PromotionDeliveryMode,
  PromotionDeliveryReason,
  PromotionDeliveryState,
  PromotionGroupChoice,
  PromotionPublished,
  PromotionStatus,
  PromotionTransition,
} from "@/associations/contract"
import type { FinalCost } from "@/associations/credits"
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
/**
 * Where a queued email is in its delivery (drizzle/0075_association_mail_state.sql):
 * - `pending`: waiting for `next_attempt` (its first try, a retry after a definite failure, or a pause).
 * - `leased`: claimed by a worker until `next_attempt`, the lease expiry in database time; reclaimable once it passes.
 * - `dispatching`: the worker recorded at `dispatched_at` that it is handing the email to the provider. Whether the
 *   provider accepted it is not known until the worker records the outcome.
 * - `unknown`: a dispatch whose outcome was lost (timeout, interruption, crash after the marker). Never sent again
 *   automatically: an operator records a `resolution`.
 * - `delivered`, `canceled` (no longer to be sent), `undeliverable` (out of attempts, or definitely refused): closed,
 *   with `sent_at` set. Workers from before this column close rows by setting `sent_at` alone: a trigger then derives
 *   the state from the scrubbed text (`Delivered`, `Canceled`, anything else `undeliverable`).
 */
export const ASSOCIATION_MAIL_STATES = [
  "pending",
  "leased",
  "dispatching",
  "unknown",
  "delivered",
  "canceled",
  "undeliverable",
] as const
export type AssociationMailState = (typeof ASSOCIATION_MAIL_STATES)[number]
/** How an operator settled an `unknown` delivery. */
export type AssociationMailResolution = "delivered" | "not_delivered"

export const associationMail = createTable.web(
  "association_mail",
  {
    id: uuid().primaryKey(),
    mail: jsonObject<QueuedMail>().notNull(),
    attempts: integer().notNull().default(0),
    /** When a pending row is due, or when a leased or dispatching row's lease expires. */
    nextAttempt: timestamp("next_attempt", { withTimezone: true }).notNull().defaultNow(),
    /** Set exactly when the row is closed (delivered, canceled or undeliverable). */
    sentAt: timestamp("sent_at", { withTimezone: true }),
    state: varchar({ length: 16 }).$type<AssociationMailState>().notNull().default("pending"),
    /** Opaque id of the current claim, new at every claim: fences each later write. Null on legacy claims. */
    attemptId: uuid("attempt_id"),
    /** When the worker recorded, before calling the provider, that it was sending this attempt. */
    dispatchedAt: timestamp("dispatched_at", { withTimezone: true }),
    resolution: varchar({ length: 16 }).$type<AssociationMailResolution>(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    /** The operator's IdP subject. */
    resolvedBySub: text("resolved_by_sub"),
  },
  (t) => [
    // The open rows only, in the order the outbox claims them: keep `sent_at IS NULL` in the claim to use it.
    index("web_association_mail_open_idx")
      .on(t.nextAttempt, t.id)
      .where(sql`${t.sentAt} IS NULL`),
    check(
      "web_association_mail_state_check",
      sql`${t.state} IN ('pending', 'leased', 'dispatching', 'unknown', 'delivered', 'canceled', 'undeliverable')`
    ),
    check(
      "web_association_mail_closed_check",
      sql`(${t.sentAt} IS NOT NULL) = (${t.state} IN ('delivered', 'canceled', 'undeliverable'))`
    ),
    check(
      "web_association_mail_dispatched_check",
      sql`${t.state} NOT IN ('dispatching', 'unknown') OR ${t.dispatchedAt} IS NOT NULL`
    ),
    check(
      "web_association_mail_resolution_check",
      sql`(${t.resolution} IS NULL) = (${t.resolvedAt} IS NULL) AND (${t.resolution} IS NULL OR ${t.resolution} IN ('delivered', 'not_delivered'))`
    ),
  ]
)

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
// Requests to post a message in PoliNetwork's channels and groups (RRI reg. 4 art. 7), one row each.
export const associationPromotion = createTable.web(
  "association_promotion",
  {
    // Picked by the client, so that a retried creation finds the promotion it already made.
    id: uuid().primaryKey(),
    associationId: uuid("association_id")
      .notNull()
      .references(() => associationRegistry.id),
    // The calendar event it promotes, when it was created from one.
    eventId: uuid("event_id").references(() => associationEvent.id),
    authorSub: text("author_sub").notNull(),
    authorName: text("author_name").notNull(),
    submittedBySub: text("submitted_by_sub"),
    submittedByName: text("submitted_by_name"),
    status: varchar({ length: 24 }).$type<PromotionStatus>().notNull(),
    revision: integer().notNull().default(0),
    content: jsonObject<PromotionContent>().notNull(),
    // Copied from the content, so that the reviewers' queue can be filtered and sorted in SQL.
    desiredAt: timestamp("desired_at", { withTimezone: true }).notNull(),
    deadlineAt: timestamp("deadline_at", { withTimezone: true }),
    // The groups and channels the reviewer confirmed at approval.
    resolution: jsonObject<{ groups: PromotionGroupChoice[] }>("resolution"),
    scheduledAt: timestamp("scheduled_at", { withTimezone: true }),
    // Who posts it in its Telegram groups: a reviewer by hand, or the bot (`association_promotion_delivery`).
    delivery: varchar({ length: 8 }).$type<PromotionDeliveryMode>().notNull().default("manual"),
    published: jsonObject<PromotionPublished>("published"),
    // What approval charged in credits; null when credits were off, and before the approval.
    cost: jsonObject<FinalCost>("cost"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    check(
      "web_association_promotion_status",
      sql`${t.status} IN ('draft', 'submitted', 'changes_requested', 'approved', 'scheduled', 'published', 'rejected', 'withdrawn')`
    ),
    check("web_association_promotion_delivery_mode", sql`${t.delivery} IN ('manual', 'bot')`),
    index("web_association_promotion_association_idx").on(t.associationId, t.updatedAt.desc()),
    index("web_association_promotion_queue_idx").on(t.status, t.desiredAt),
  ]
)
// A promotion's history: status changes and comments, never changed once written (a trigger enforces it, except for
// the account an actor was merged into).
export const associationPromotionTransition = createTable.web(
  "association_promotion_transition",
  {
    id: uuid().primaryKey(),
    promotionId: uuid("promotion_id")
      .notNull()
      .references(() => associationPromotion.id),
    kind: varchar({ length: 16 }).$type<PromotionTransition["kind"]>().notNull(),
    fromStatus: varchar("from_status", { length: 24 }).$type<PromotionStatus>(),
    toStatus: varchar("to_status", { length: 24 }).$type<PromotionStatus>(),
    // `system` for what no one did by hand (an archived or deleted association).
    actorSub: text("actor_sub").notNull(),
    actorName: text("actor_name").notNull(),
    body: text().notNull().default(""),
    internal: boolean().notNull().default(false),
    data: jsonObject<NonNullable<PromotionTransition["data"]>>("data"),
    at: timestamp({ withTimezone: true }).notNull(),
  },
  (t) => [
    check("web_association_promotion_transition_kind", sql`${t.kind} IN ('transition', 'comment')`),
    check(
      "web_association_promotion_transition_from",
      sql`${t.fromStatus} IN ('draft', 'submitted', 'changes_requested', 'approved', 'scheduled', 'published', 'rejected', 'withdrawn')`
    ),
    check(
      "web_association_promotion_transition_to",
      sql`${t.toStatus} IN ('draft', 'submitted', 'changes_requested', 'approved', 'scheduled', 'published', 'rejected', 'withdrawn')`
    ),
    index("web_association_promotion_transition_promotion_idx").on(t.promotionId, t.at),
  ]
)
// The Telegram groups an approved, scheduled or published promotion takes, for the 15-day rule: never channels.
export const associationPromotionGroup = createTable.web(
  "association_promotion_group",
  {
    promotionId: uuid("promotion_id")
      .notNull()
      .references(() => associationPromotion.id),
    telegramId: bigint("telegram_id", { mode: "number" }).notNull(),
    // When the promotion is there: published, else scheduled, else desired.
    at: timestamp({ withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.promotionId, t.telegramId] }),
    index("web_association_promotion_group_telegram_idx").on(t.telegramId, t.at),
  ]
)
// The same for WhatsApp groups, apart: a release that knows only Telegram's keeps reading and writing that table.
export const associationPromotionWhatsappGroup = createTable.web(
  "association_promotion_whatsapp_group",
  {
    promotionId: uuid("promotion_id")
      .notNull()
      .references(() => associationPromotion.id),
    // `wa_groups.group_id`, without a foreign key: a group removed from the directory keeps its history.
    whatsappId: bigint("whatsapp_id", { mode: "number" }).notNull(),
    at: timestamp({ withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({
      name: "web_association_promotion_whatsapp_group_pk",
      columns: [t.promotionId, t.whatsappId],
    }),
    index("web_association_promotion_whatsapp_group_idx").on(t.whatsappId, t.at),
  ]
)
// What the bot posts: one row per Telegram group of a promotion scheduled with it, written only under the promotion's
// lock (see "Posts by the bot" in docs/associations/README.md).
export const associationPromotionDelivery = createTable.web(
  "association_promotion_delivery",
  {
    promotionId: uuid("promotion_id")
      .notNull()
      .references(() => associationPromotion.id),
    telegramId: bigint("telegram_id", { mode: "number" }).notNull(),
    state: varchar({ length: 8 }).$type<PromotionDeliveryState>().notNull(),
    // The times the bot was asked, its last ID and when: never the same ID twice.
    attempts: integer().notNull().default(0),
    sendId: uuid("send_id"),
    askedAt: timestamp("asked_at", { withTimezone: true }),
    messageId: bigint("message_id", { mode: "number" }),
    link: text(),
    reason: varchar({ length: 24 }).$type<PromotionDeliveryReason>(),
    // The scheduled time, or when a reviewer asked to try again: the 15-day rule counts from it.
    postAt: timestamp("post_at", { withTimezone: true }).notNull(),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull(),
    // An hour after `postAt`, or the promotion's deadline if it comes first.
    notAfter: timestamp("not_after", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({
      name: "web_association_promotion_delivery_pk",
      columns: [t.promotionId, t.telegramId],
    }),
    check(
      "web_association_promotion_delivery_state",
      sql`${t.state} IN ('pending', 'sending', 'sent', 'failed', 'unknown')`
    ),
    index("web_association_promotion_delivery_state_idx").on(t.state, t.nextAttemptAt),
  ]
)
// Portal-wide settings the Direttivo writes, one row per key (`supportContacts`).
export const associationSettings = createTable.web("association_settings", {
  key: varchar({ length: 64 }).primaryKey(),
  value: jsonObject<unknown>().notNull(),
  updatedBy: text("updated_by").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
})

// Promotion credits (see "Credits" in docs/associations/README.md). Amounts are integers in hundredths of a credit.
// Triggers keep the rules, the entries and the sanctions append-only, except for the account an actor was merged into.

// The rules, one row per save: the last one applies.
export const associationCreditRules = createTable.web("association_credit_rules", {
  id: integer().primaryKey().generatedAlwaysAsIdentity(),
  rules: jsonObject<CreditRules>().notNull(),
  actorSub: text("actor_sub").notNull(),
  at: timestamp({ withTimezone: true }).notNull().defaultNow(),
})
// The semesters opened, each named by its first day in Rome (`2027-02-01`): a row means its credits were assigned.
export const associationCreditPeriod = createTable.web("association_credit_period", {
  period: varchar({ length: 10 }).primaryKey(),
  openedAt: timestamp("opened_at", { withTimezone: true }).notNull(),
  openedBy: text("opened_by").notNull(),
  openedByName: text("opened_by_name").notNull(),
})
// Every movement of an association's credits: a bucket's balance is the sum of its amounts.
export const associationCreditEntry = createTable.web(
  "association_credit_entry",
  {
    id: uuid().primaryKey(),
    // The order the movements were written in: those of one command share their time.
    seq: bigint({ mode: "number" }).notNull().generatedAlwaysAsIdentity(),
    associationId: uuid("association_id")
      .notNull()
      .references(() => associationRegistry.id),
    period: varchar({ length: 10 }).notNull(),
    kind: varchar({ length: 16 }).$type<CreditEntryKind>().notNull(),
    bucket: varchar({ length: 16 }).$type<CreditBucket>().notNull(),
    // Signed: a debit is negative.
    amount: integer().notNull(),
    promotionId: uuid("promotion_id").references(() => associationPromotion.id),
    reversesId: uuid("reverses_id").references((): AnyPgColumn => associationCreditEntry.id),
    // An adjustment's or a sanction's reason, which the association's representatives read.
    reason: text(),
    actorSub: text("actor_sub").notNull(),
    at: timestamp({ withTimezone: true }).notNull(),
  },
  (t) => [
    check(
      "web_association_credit_entry_kind",
      sql`${t.kind} IN ('grant', 'bonus', 'expiry', 'debit', 'reversal', 'adjustment', 'sanction')`
    ),
    check("web_association_credit_entry_bucket", sql`${t.bucket} IN ('general', 'bonus')`),
    check(
      "web_association_credit_entry_amount",
      sql`CASE WHEN ${t.kind} IN ('grant', 'bonus', 'reversal') THEN ${t.amount} > 0 WHEN ${t.kind} = 'adjustment' THEN ${t.amount} <> 0 ELSE ${t.amount} < 0 END`
    ),
    check(
      "web_association_credit_entry_promotion",
      sql`(${t.kind} IN ('debit', 'reversal')) = (${t.promotionId} IS NOT NULL)`
    ),
    check("web_association_credit_entry_reverses", sql`(${t.kind} = 'reversal') = (${t.reversesId} IS NOT NULL)`),
    index("web_association_credit_entry_association_idx").on(t.associationId, t.seq),
    uniqueIndex("web_association_credit_entry_semester_idx")
      .on(t.associationId, t.period, t.kind, t.bucket)
      .where(sql`${t.kind} IN ('grant', 'bonus', 'expiry')`),
    uniqueIndex("web_association_credit_entry_debit_idx").on(t.promotionId, t.bucket).where(sql`${t.kind} = 'debit'`),
    uniqueIndex("web_association_credit_entry_reversal_idx").on(t.reversesId).where(sql`${t.kind} = 'reversal'`),
  ]
)
// A violation (RRI reg. 4 art. 7 c. 10): `periods` semesters from `from_period` on assign nothing to the association.
export const associationCreditSanction = createTable.web(
  "association_credit_sanction",
  {
    id: uuid().primaryKey(),
    associationId: uuid("association_id")
      .notNull()
      .references(() => associationRegistry.id),
    fromPeriod: varchar("from_period", { length: 10 }).notNull(),
    periods: integer().notNull(),
    reason: text().notNull(),
    actorSub: text("actor_sub").notNull(),
    at: timestamp({ withTimezone: true }).notNull(),
  },
  (t) => [index("web_association_credit_sanction_association_idx").on(t.associationId, t.at)]
)
