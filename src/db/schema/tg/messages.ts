import { bigint, index, primaryKey, text, timestamp } from "drizzle-orm/pg-core"
import { timeColumns } from "@/db/columns"
import { createTable } from "../create-table"

export const messages = createTable.tg(
  "messages",
  {
    chatId: bigint("chat_id", {
      mode: "number",
    }).notNull(),
    messageId: bigint("message_id", {
      mode: "number",
    }).notNull(),
    authorId: bigint("author_id", { mode: "number" }).notNull(),
    timestamp: timestamp("timestamp", { precision: 0, withTimezone: true }).notNull(), // the telegram message timestamp
    // text, not a fixed width: the stored v2 ciphertext grows with the UTF-8 bytes of the text, and 4,096 emoji (a
    // message Telegram accepts) take 21,889 characters.
    message: text("message").notNull(),
    createdAt: timeColumns.createdAt,
  },
  (t) => [
    primaryKey({ columns: [t.chatId, t.messageId] }),
    index("tg_messages_chat_author_timestamp_idx").on(t.chatId, t.authorId, t.timestamp.desc()),
    // Admin's history of one user across every chat (tg.messages.getLastByUser without chatId). On a live database
    // build it beforehand with CREATE INDEX CONCURRENTLY: see drizzle/0074_tg_messages_author_timestamp.sql. NULLS FIRST
    // is what `ORDER BY timestamp DESC` means: an index sorted NULLS LAST cannot serve it, even on a NOT NULL column.
    index("tg_messages_author_timestamp_idx").on(t.authorId, t.timestamp.desc().nullsFirst()),
  ]
)
