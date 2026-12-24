import { desc, sql } from "drizzle-orm"
import { messages } from "@/db/schema/tg/messages"

/**
 * Newest first, in the order the read's index returns rows, so PostgreSQL never sorts them.
 *
 * - In one chat (chat_id, author_id): tg_messages_chat_author_timestamp_idx stores "timestamp" DESC NULLS LAST
 *   (Drizzle's `.desc()`). Plain `DESC` means NULLS FIRST, which that index cannot return: PostgreSQL would sort all
 *   of the author's messages in the chat, or walk their history in every chat. "timestamp" is NOT NULL, so NULLS LAST
 *   returns the same rows in the same order, straight from the index.
 * - Across chats (author_id): tg_messages_author_timestamp_idx stores DESC NULLS FIRST, which plain `DESC` matches.
 */
export function newestMessagesFirst(inOneChat: boolean) {
  return inOneChat ? sql`${messages.timestamp} desc nulls last` : desc(messages.timestamp)
}
