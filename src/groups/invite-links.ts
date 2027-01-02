import { z } from "zod"

/** The bot replaces its links in batches of this size, and answers a request within a minute. */
export const MAX_REGENERATED_LINKS = 25

const linkStatusSchema = z.enum(["regenerated", "unsaved", "refused", "skipped", "unknown", "not_found"])

const linkResultSchema = z.object({
  telegramId: z.number(),
  /**
   * - `regenerated`: the group has a new link, and the old one no longer works.
   * - `unsaved`: the old link no longer works, and the bot keeps trying to save the new one here.
   * - `refused`: Telegram said no, and `reason` why. The old link still works.
   * - `skipped`: the bot didn't get to this group, and `reason` says why. The old link still works.
   * - `unknown`: Telegram didn't answer the bot, which finds out and saves the link by itself.
   * - `not_found`: no such group here, so the bot wasn't asked.
   */
  status: linkStatusSchema,
  reason: z.string().nullable(),
})

/** What the bot says of each group: it isn't asked about those not found. */
const botResultsSchema = z.array(
  linkResultSchema.extend({ status: linkStatusSchema.exclude(["not_found"]), reason: z.string().max(1000).nullable() })
)
export type BotLinkResult = z.infer<typeof botResultsSchema>[number]

/** The bot's answer, or why there is none: `offline`, nothing was asked; `timeout`, it may still replace the links. */
export type RegenerateAnswer = { error: "offline" | "timeout"; results: null } | { error: null; results: unknown }

export const regenerateLinksInput = z.object({
  telegramIds: z
    .array(z.number().int())
    .min(1)
    .max(MAX_REGENERATED_LINKS)
    .refine((ids) => new Set(ids).size === ids.length, "The same group twice"),
})

export const regenerateLinksOutput = z.object({
  error: z.enum(["offline", "timeout"]).nullable(),
  /** One for each group asked, in the same order; empty with an `error`. */
  groups: z.array(linkResultSchema),
})
type LinkResult = z.infer<typeof linkResultSchema>

/** Every group asked, in order, with the bot's result. One the bot says nothing of may have a new link. */
export function linkResults(asked: readonly number[], known: ReadonlySet<number>, answer: unknown): LinkResult[] {
  const parsed = botResultsSchema.safeParse(answer)
  const byId = new Map(parsed.data?.map((result) => [result.telegramId, result]))
  return asked.map((telegramId) => {
    if (!known.has(telegramId)) return { telegramId, status: "not_found", reason: null }
    return byId.get(telegramId) ?? { telegramId, status: "unknown", reason: null }
  })
}

export const countGroups = (count: number) => (count === 1 ? "1 group" : `${count} groups`)

/** The counts for the audit log. Those `unsaved` have lost the old link, and those `unknown` may have. */
export function describeLinkResults(groups: readonly LinkResult[]): string {
  const count = (...statuses: LinkResult["status"][]) =>
    groups.filter((group) => statuses.includes(group.status)).length
  return [
    [count("regenerated"), "replaced"],
    [count("unsaved"), "replaced but not saved yet"],
    [count("unknown"), "unknown"],
    [count("refused", "skipped", "not_found"), "not replaced"],
  ]
    .filter(([groupCount]) => groupCount !== 0)
    .map(([groupCount, outcome]) => `${groupCount} ${outcome}`)
    .join(", ")
}
