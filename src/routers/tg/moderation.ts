import { TRPCError } from "@trpc/server"
import { z } from "zod"
import { audit } from "@/audit/option"
import { env } from "@/env"
import { describeActor } from "@/idp/actor-info"
import { dashboard, SCOPE } from "@/idp/policies"
import { logger } from "@/logger"
import {
  type ActReason,
  actResultSchema,
  ITEM_KINDS,
  itemActionSchema,
  itemCursorSchema,
  itemSnapshotSchema,
  itemViewSchema,
  MAX_MESSAGE_LENGTH,
  translationSchema,
} from "@/moderation/contract"
import { countOpenItems, expireItem, findItem, listItems, mayAct, mayView, storeItem } from "@/moderation/items"
import { createTranslator } from "@/moderation/translator"
import { switches } from "@/switches"
import { createTRPCRouter, policy } from "@/trpc"
import { ReasonError } from "@/utils/reason"
import { telegramBot } from "@/websocket/registry"

const translator = createTranslator({
  key: env.AZURE_TRANSLATOR_KEY,
  region: env.AZURE_TRANSLATOR_REGION,
  isOn: () => switches.isOn("tg-moderation-translation"),
  logger,
})

/** Any one of the permissions behind the cards' buttons opens the list; the policy itself can only name one. */
function assertViewer(can: (permission: string) => boolean) {
  if (!mayView(can)) throw new TRPCError({ code: "FORBIDDEN", message: "Missing permission" })
}

/** The bot's moderation cards in the dashboard (README.md, "Telegram moderation"). */
export default createTRPCRouter({
  /** Stores a card's state, sent by the bot whenever it changes; an older or repeated one changes nothing. */
  sync: policy({ service: { scope: SCOPE.tgAudit } })
    .meta(audit.none("The bot's own state; the actions behind it are in tg_audit_log"))
    .input(itemSnapshotSchema)
    .output(z.object({ stored: z.boolean() }))
    .mutation(async ({ input }) => ({ stored: await storeItem(input) })),

  /**
   * A message in English, for the bot to put on the card and in the state it then syncs. Null for one in
   * Italian or English, and when it can't be translated. A mutation, to keep the text out of addresses and their logs.
   */
  translate: policy({ service: { scope: SCOPE.tgAudit } })
    .meta(audit.none("Changes nothing: the bot sends the result with the card's state"))
    .input(z.object({ text: z.string().max(MAX_MESSAGE_LENGTH) }))
    .output(z.object({ translation: translationSchema.nullable() }))
    .mutation(async ({ input }) => ({ translation: await translator.translate(input.text) })),

  /** `open`: waiting for a moderator. `ended`: decided, superseded or expired. Newest first, paged by `cursor`. */
  list: policy(dashboard("admin:access"))
    .input(
      z.object({
        state: z.enum(["open", "ended"]),
        kind: z.enum(ITEM_KINDS).optional(),
        limit: z.number().int().min(1).max(100).default(50),
        cursor: itemCursorSchema.optional(),
      })
    )
    .output(z.object({ items: z.array(itemViewSchema), nextCursor: itemCursorSchema.nullable() }))
    .query(async ({ input, ctx }) => {
      assertViewer(ctx.can)
      return listItems(input, ctx.can)
    }),

  /** How many cards of each kind are open. */
  openCounts: policy(dashboard("admin:access"))
    .output(z.object({ report: z.number(), campaign_review: z.number(), granted_message: z.number() }))
    .query(async ({ ctx }) => {
      assertViewer(ctx.can)
      return countOpenItems()
    }),

  /**
   * Presses a card's button for the signed-in moderator. The bot runs the same action as in Telegram, under the
   * moderator's Telegram account, after checking its permission again; so an account without Telegram cannot act.
   */
  act: policy(dashboard("admin:access"))
    .meta(audit.full({ fields: ["id", "action"] }))
    .input(z.object({ id: z.string().min(1).max(64), action: itemActionSchema }))
    .output(actResultSchema)
    .mutation(async ({ input, ctx }) => {
      const { actor, can } = ctx
      assertViewer(can)
      const found = await findItem(input.id, can)
      if (!found) throw new TRPCError({ code: "NOT_FOUND", message: "This item does not exist" })
      const { view, open } = found
      ctx.audit.set({ target: { type: "tg.user", id: view.target.id } })

      const allowed = mayAct(view.kind, input.action, can)
      if (allowed === "not_an_action")
        throw new TRPCError({ code: "BAD_REQUEST", message: "This item has no such action" })
      if (allowed === "no") throw new TRPCError({ code: "FORBIDDEN", message: "Missing permission" })
      if (!open) {
        ctx.audit.skip()
        return { error: "ended", message: null, item: view }
      }

      if (!switches.isOn("tg-dashboard-actions"))
        return { error: "refused", message: "Actions from the dashboard are off for now: act in Telegram", item: view }

      const by = await describeActor(actor)
      if (by.telegramId === null) {
        const message = "Connect your Telegram account to act on this item"
        const reason: ActReason = "telegram_not_linked"
        throw new TRPCError({ code: "PRECONDITION_FAILED", message, cause: new ReasonError(reason, message) })
      }

      const answer = await telegramBot.pressModerationButton({ itemId: input.id, action: input.action, actor: by })
      const after = itemSnapshotSchema.safeParse(answer.item)
      // Stored now, so the page shows the result without waiting for the bot's own update.
      if (after.success && after.data.id === input.id) await storeItem(after.data)
      else if (answer.status === "gone") await expireItem(input.id, new Date())

      const item = (await findItem(input.id, can))?.view ?? view
      ctx.audit.set({ after: { outcome: item.resolution?.outcome ?? null, done: item.done } })
      return { error: answer.status === "done" ? null : answer.status, message: answer.message, item }
    }),
})
