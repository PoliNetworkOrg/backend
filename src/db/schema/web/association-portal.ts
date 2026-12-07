import { sql } from "drizzle-orm"
import { bigint, boolean, check, customType, index, integer, text, timestamp, uuid } from "drizzle-orm/pg-core"
import type { Mail, Record } from "@/associations/service"
import { createTable } from "../create-table"

/**
 * jsonb that reaches PostgreSQL as an object. Drizzle's `jsonb()` with Bun SQL sends a JSON-encoded string, which is
 * stored as a jsonb *string*: reads still parse, but `state->'published'` and other JSON operators then match nothing.
 */
export const jsonObject = <T>() =>
  customType<{ data: T; driverData: T }>({ dataType: () => "jsonb", toDriver: (value) => value })()

// One locked aggregate per association: requests, membership and publication change atomically.
export const associationRegistry = createTable.web("association_registry", {
  id: uuid().primaryKey(),
  state: jsonObject<Record>().notNull(),
  creationKey: text("creation_key").notNull().unique(),
})
export const associationMail = createTable.web("association_mail", {
  id: uuid().primaryKey(),
  mail: jsonObject<Mail>().notNull(),
  attempts: integer().notNull().default(0),
  nextAttempt: timestamp("next_attempt", { withTimezone: true }).notNull().defaultNow(),
  sentAt: timestamp("sent_at", { withTimezone: true }),
})

/**
 * Representative role changes for PoliNetwork Auth, written with the change that causes them and delivered by
 * `deliverAssociationRoles`. `seq` is the order a person's changes reach Auth in: assigned while holding that person's
 * enqueue lock (see `queueRoleSync`), so it follows commit order, not transaction start. `intent` is `give`, `drop`, or
 * `sync` (follow the records either way, after an account merge). `active` is decided on the first attempt and kept,
 * since Auth applies a command ID once: the payload of a row ever claimed never changes. `lease` names the attempt that
 * holds the row until `leasedUntil`; writes from an attempt that lost it are ignored, and a person's later changes wait
 * for it. `outcome` is `applied`, `skipped` (nothing to change), `dismissed` by an operator, `merged` (replaced after an
 * account merge), or why Auth didn't change the role. `lastError` is why the last attempt went unanswered. An operator
 * resolves a refusal (retrying it or dismissing it): `resolvedAt`.
 */
export const associationRoleSync = createTable.web(
  "association_role_sync",
  {
    id: uuid().primaryKey(),
    seq: bigint({ mode: "number" }).notNull().generatedByDefaultAsIdentity(),
    sub: text().notNull(),
    actor: text().notNull(),
    intent: text().notNull(),
    reason: text().notNull(),
    active: boolean(),
    attempts: integer().notNull().default(0),
    nextAttempt: timestamp("next_attempt", { withTimezone: true }).notNull().defaultNow(),
    lease: uuid(),
    retryRequested: boolean("retry_requested").notNull().default(false),
    leasedUntil: timestamp("leased_until", { withTimezone: true }),
    doneAt: timestamp("done_at", { withTimezone: true }),
    outcome: text(),
    lastError: text("last_error"),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolvedBy: text("resolved_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("web_association_role_sync_intent_check", sql`${t.intent} in ('give', 'drop', 'sync')`),
    index("web_association_role_sync_due_idx").on(t.nextAttempt).where(sql`${t.doneAt} is null`),
    index("web_association_role_sync_sub_idx").on(t.sub, t.seq),
  ]
)
