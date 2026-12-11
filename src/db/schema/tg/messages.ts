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
    // Encrypted, so up to about 2 characters per UTF-8 byte of the text: no length limit fits every Telegram message.
    message: text("message").notNull(),
    createdAt: timeColumns.createdAt,
  },
  (t) => [
    primaryKey({ columns: [t.chatId, t.messageId] }),
    index("tg_messages_chat_author_timestamp_idx").on(t.chatId, t.authorId, t.timestamp.desc()),
  ]
)
