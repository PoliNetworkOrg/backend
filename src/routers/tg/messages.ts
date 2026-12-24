import { and, asc, eq, gte, sql } from "drizzle-orm"
import { z } from "zod"
import { audit } from "@/audit/option"
import { DB, SCHEMA } from "@/db"
import { botReadOrDashboard, dashboard, SCOPE } from "@/idp/policies"
import { logger } from "@/logger"
import { createTRPCRouter, policy } from "@/trpc"
import { DayCountsSchema, DaysSchema, firstOfDays } from "@/utils/calendar"
import { DecryptError } from "@/utils/cipher"
import { messageContext, tgMessagesCipher } from "@/utils/messages"
import { newestMessagesFirst } from "./messages-order"

const s = SCHEMA.TG
const message = z.object({
  chatId: z.number(),
  messageId: z.number(),
  authorId: z.number(),
  message: z.string(),
  timestamp: z.date(),
  group: z
    .object({
      title: z.string(),
      inviteLink: z.string().nullable(),
    })
    .optional(),
})
type Message = z.infer<typeof message>

/** Rows per insert in `add`: 5 parameters each, far below PostgreSQL's limit of 65,535 per statement. */
const ADD_CHUNK_ROWS = 1000

function padChatId(chatId: number): number {
  if (chatId < 0) return chatId

  const str = chatId.toString()
  if (str.length === 13) return -chatId

  const padding = `1${"0".repeat(12 - str.length)}`

  // Prepend the padding to the input string
  return parseInt(`-${padding}${chatId}`, 10)
}

export default createTRPCRouter({
  /**
   * How many messages were sent on each of the last `days` days (Europe/Rome), oldest first; a day without any is left
   * out. The last complete day is yesterday, counted by the nightly retention job, so no message is read here.
   */
  history: policy(dashboard("tg:messages:read"))
    .input(DaysSchema)
    .output(DayCountsSchema)
    .query(({ input }) =>
      // As text: Bun's driver returns a `date` as a `Date`, whatever the column's mode.
      DB.select({ date: sql<string>`to_char(${s.messageDays.day}, 'YYYY-MM-DD')`, count: s.messageDays.messages })
        .from(s.messageDays)
        .where(gte(s.messageDays.day, firstOfDays(new Date(), input.days)))
        .orderBy(asc(s.messageDays.day))
    ),

  get: policy(botReadOrDashboard("tg:messages:read"))
    .input(z.object({ chatId: z.number(), messageId: z.number() }))
    .output(
      z.union([
        z.object({ message, error: z.null() }),
        z.object({
          message: z.null().optional(),
          error: z.enum(["NOT_FOUND", "DECRYPT_ERROR", "INTERNAL_SERVER_ERROR"]),
        }),
      ])
    )
    .query(async ({ input }) => {
      const [res] = await DB.select()
        .from(s.messages)
        .where(and(eq(s.messages.chatId, padChatId(input.chatId)), eq(s.messages.messageId, input.messageId)))
        .limit(1)

      if (!res) return { message: null, error: "NOT_FOUND" }

      try {
        const encryptedMessage = tgMessagesCipher.decrypt(res.message, messageContext(res))
        const message: Message = {
          message: encryptedMessage,
          timestamp: res.timestamp,
          authorId: res.authorId,
          chatId: res.chatId,
          messageId: res.messageId,
        }

        return { message, error: null }
      } catch (error) {
        if (error instanceof DecryptError) {
          logger.error(error, "error while decrypting a telegram message")
          return { message: null, error: "DECRYPT_ERROR" }
        }

        return { error: "INTERNAL_SERVER_ERROR" }
      }
    }),

  add: policy({ service: { scope: SCOPE.tgIngest } })
    .meta(audit.none("The bot's ingestion of group messages, not changes made by someone"))
    .input(z.object({ messages: z.array(message) }))
    .output(z.object({ error: z.union([z.null(), z.enum(["ENCRYPT_ERROR"])]) }))
    .mutation(async ({ input }) => {
      let rows: (typeof s.messages.$inferInsert)[]
      try {
        rows = input.messages.map((m) => ({ ...m, message: tgMessagesCipher.encrypt(m.message, messageContext(m)) }))
      } catch (err) {
        logger.error(err, "error while encrypting telegram messages")
        return { error: "ENCRYPT_ERROR" }
      }

      // The bot sends again every message of a failed batch, with the newer ones: stored chunk by chunk, a batch of any
      // size stays under PostgreSQL's 65,535 parameters per statement. A resent row is skipped by the primary key, so a
      // chunk stored before a failure needs no transaction. The output keeps its one error: the bot retries on any.
      try {
        for (let at = 0; at < rows.length; at += ADD_CHUNK_ROWS) {
          await DB.insert(s.messages)
            .values(rows.slice(at, at + ADD_CHUNK_ROWS))
            .onConflictDoNothing()
        }
        return { error: null }
      } catch (err) {
        logger.error(err, `error while storing ${rows.length} telegram messages`)
        return { error: "ENCRYPT_ERROR" }
      }
    }),

  getLastByUser: policy(botReadOrDashboard("tg:messages:read"))
    .input(
      z.object({ userId: z.number(), limit: z.number().min(1).max(100).default(12), chatId: z.number().optional() })
    )
    .output(
      z.union([
        z.object({ messages: z.array(message), error: z.null() }),
        z.object({
          messages: z.null().optional(),
          error: z.enum(["NOT_FOUND", "DECRYPT_ERROR", "INTERNAL_SERVER_ERROR"]),
        }),
      ])
    )
    .query(async ({ input }) => {
      const res = await DB.select()
        .from(s.messages)
        .where(
          input.chatId
            ? and(eq(s.messages.authorId, input.userId), eq(s.messages.chatId, input.chatId))
            : eq(s.messages.authorId, input.userId)
        )
        .leftJoin(SCHEMA.TG.groups, eq(s.messages.chatId, SCHEMA.TG.groups.telegramId))
        .orderBy(newestMessagesFirst(Boolean(input.chatId)))
        .limit(input.limit)

      if (!res) return { messages: null, error: "NOT_FOUND" }

      try {
        const messages = res.map(({ messages: e, groups: group }) => {
          const decryptedMessage = tgMessagesCipher.decrypt(e.message, messageContext(e))
          const message: Message = {
            message: decryptedMessage,
            timestamp: e.timestamp,
            authorId: e.authorId,
            chatId: e.chatId,
            messageId: e.messageId,
            group: group
              ? {
                  title: group.title,
                  inviteLink: group.link,
                }
              : undefined,
          }
          return message
        })

        return { messages, error: null }
      } catch (error) {
        // The output schema drops any other key: callers receive `{ error }` alone, as before.
        if (error instanceof DecryptError) {
          logger.error(error, "error while decrypting a telegram message")
          return { error: "DECRYPT_ERROR" }
        }

        return { error: "INTERNAL_SERVER_ERROR" }
      }
    }),
})
