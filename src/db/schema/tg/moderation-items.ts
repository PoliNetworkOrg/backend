import { sql } from "drizzle-orm"
import { bigint, index, integer, text, timestamp, varchar } from "drizzle-orm/pg-core"
import { timeColumns } from "@/db/columns"
import type { ItemKind, ItemOutcome } from "@/moderation/contract"
import { createTable } from "../create-table"

/**
 * The bot's cards waiting for a moderator, and how they ended (src/moderation). The bot owns them and sends their
 * state; who did what to whom is in `tg_audit_log`.
 */
export const moderationItems = createTable.tg(
  "moderation_items",
  {
    /** The bot's id of the item. */
    id: varchar("id", { length: 64 }).primaryKey(),
    kind: varchar("kind", { length: 32 }).$type<ItemKind>().notNull(),
    version: integer("version").notNull(),
    targetId: bigint("target_id", { mode: "number" }).notNull(),
    chatId: bigint("chat_id", { mode: "number" }).notNull(),
    reporterId: bigint("reporter_id", { mode: "number" }),
    /** Names, message and review as encrypted JSON; cleared some days after the item ended. */
    content: text("content"),
    cardUrl: text("card_url"),
    openedAt: timestamp("opened_at", { precision: 3, withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { precision: 3, withTimezone: true }).notNull(),
    /** Null while open, and for an item that expired without a decision. */
    outcome: varchar("outcome", { length: 32 }).$type<ItemOutcome>(),
    closedAt: timestamp("closed_at", { precision: 3, withTimezone: true }),
    closedByTgId: bigint("closed_by_tg_id", { mode: "number" }),
    closedVia: varchar("closed_via", { length: 16 }).$type<"telegram" | "dashboard">(),

    ...timeColumns,
  },
  (t) => [
    // NULLS FIRST is what `ORDER BY ... DESC` means: an index sorted NULLS LAST cannot serve it.
    index("tg_moderation_items_open_idx")
      .on(t.openedAt.desc().nullsFirst(), t.id.desc().nullsFirst())
      .where(sql`${t.outcome} is null`),
    index("tg_moderation_items_ended_idx").on(
      sql`(coalesce(${t.closedAt}, ${t.expiresAt})) desc`,
      t.id.desc().nullsFirst()
    ),
    // A new campaign review closes the person's earlier ones in the same group.
    index("tg_moderation_items_target_idx").on(t.targetId, t.chatId),
  ]
)
