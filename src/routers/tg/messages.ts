import { and, desc, eq } from "drizzle-orm"
import { z } from "zod"
import { audit } from "@/audit/option"
import { DB, SCHEMA } from "@/db"
import { botReadOrDashboard, SCOPE } from "@/idp/policies"
import { logger } from "@/logger"
import { createTRPCRouter, policy } from "@/trpc"
import { type CipherContext, DecryptError, FieldCipher } from "@/utils/cipher"

export const tgMessagesCipher = new FieldCipher("tg.messages", { legacySalt: "tg.messages" })

/** The cipher context of a stored message: the ids of the row as stored, never as requested (`get` pads `chatId`). */
export function messageContext(m: { chatId: number; messageId: number; authorId: number }): CipherContext {
  return ["tg_messages", m.chatId, m.messageId, m.authorId]
}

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

function padChatId(chatId: number): number {
  if (chatId < 0) return chatId

  const str = chatId.toString()
  if (str.length === 13) return -chatId

  const padding = `1${"0".repeat(12 - str.length)}`

  // Prepend the padding to the input string
  return parseInt(`-${padding}${chatId}`, 10)
}

export default createTRPCRouter({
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
      try {
        const messages = input.messages.map(async (m) => ({
          ...m,
          message: tgMessagesCipher.encrypt(m.message, messageContext(m)),
        }))
        const awaitedMessages = await Promise.all(messages)
        await DB.insert(s.messages).values(awaitedMessages).onConflictDoNothing()
        return { error: null }
      } catch (err) {
        logger.error(
          err,
          `error while encrypting ${input.messages.length > 1 ? "some telegram messages" : "a telegam message"}`
        )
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
        .orderBy(desc(s.messages.timestamp))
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
        if (error instanceof DecryptError) {
          logger.error(error, "error while decrypting a telegram message")
          return { message: null, error: "DECRYPT_ERROR" }
        }

        return { error: "INTERNAL_SERVER_ERROR" }
      }
    }),
})
