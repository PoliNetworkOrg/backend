import { type CipherContext, FieldCipher } from "./cipher"

export const tgMessagesCipher = new FieldCipher("tg.messages", { legacySalt: "tg.messages" })

/** The cipher context of a stored message: the ids of the row as stored, never as requested (`get` pads `chatId`). */
export function messageContext(m: { chatId: number; messageId: number; authorId: number }): CipherContext {
  return ["tg_messages", m.chatId, m.messageId, m.authorId]
}
