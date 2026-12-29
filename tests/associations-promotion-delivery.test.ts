import { randomUUID } from "node:crypto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { PromotionContent, PromotionGroupChoice } from "@/associations/contract"
import {
  ANSWER_LOST_MS,
  DELIVERY_WINDOW_MS,
  type DeliveryOutcome,
  deliverPromotions,
  moveDelivery,
  type PromotionDeliveryDependencies,
  pendingDelivery,
} from "@/associations/promotion-delivery"
import { withdrawForAssociation } from "@/associations/promotions"
import type { PostPromotion } from "@/websocket/telegram"
import { owner, uploadedUrl } from "./associations-fixture"
import { DAY, GROUPS, inDays, infoGroup, promotionHarness, reviewer, WHATSAPP } from "./associations-promotions-fixture"

const MINUTE = 60_000
const START = Date.parse("2026-11-02T09:00:00.000Z")
const later = (ms: number) => vi.setSystemTime(Date.now() + ms)

beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"], now: START }))
afterEach(() => void vi.useRealTimers())

const sent = (messageId = 7) => ({
  status: "sent" as const,
  messageId,
  link: `https://t.me/c/1/${messageId}`,
})
const refused = (reason: string, retryable = false) => ({ status: "refused", reason, retryable })

/** Three Telegram groups of three targets, each with its own choice. */
const threeGroups: { patch: Partial<PromotionContent>; choices: PromotionGroupChoice[] } = {
  patch: {
    targets: [
      { kind: "courseAll", courseCode: 531 },
      { kind: "levelGeneral", level: "master" },
      { kind: "examGroup", examCode: "088983", courseCode: null },
    ],
  },
  choices: [
    { targetIndex: 0, telegramId: GROUPS.info, title: "Informatica" },
    { targetIndex: 1, telegramId: GROUPS.math, title: "Matematica" },
    { targetIndex: 2, telegramId: GROUPS.exam, title: "Fondamenti" },
  ],
}

/** The promotions with the switch on and a fake bot: `answers` by group, `sent` without one. */
function setup() {
  const t = promotionHarness()
  t.botSwitch.on = true
  const asked: PostPromotion[] = []
  const answers = new Map<number, unknown>()
  const bot = {
    onAsk: async (_data: PostPromotion) => {},
    async postPromotion(data: PostPromotion): Promise<unknown> {
      asked.push(data)
      await bot.onAsk(data)
      const answer = answers.get(data.chatId) ?? sent(asked.length)
      if (answer instanceof Error) throw answer
      return answer
    },
  }
  const log = { error: vi.fn(), warn: vi.fn() }
  const deps: PromotionDeliveryDependencies = {
    isOnNow: async () => t.botSwitch.on,
    bot,
    log,
    expired: t.promotions.expiredDeliveries,
    expire: t.promotions.expireDeliveries,
    claim: t.promotions.claimDelivery,
    record: t.promotions.recordDelivery,
    pause: async () => {},
  }
  const run = (patch: Partial<PromotionDeliveryDependencies> = {}, signal?: AbortSignal) =>
    deliverPromotions({ ...deps, ...patch }, signal)
  /** Approved and scheduled now, with the bot. */
  async function scheduled(
    associationId: string,
    { patch, choices }: { patch?: Partial<PromotionContent>; choices?: PromotionGroupChoice[] } = {},
    at = inDays(0)
  ) {
    const id = await t.approved(associationId, patch, choices)
    await t.command(reviewer, id, { action: "schedule", at, delivery: "bot" })
    return id
  }
  const seen = (id: string) => t.promotions.get(reviewer, id)
  const states = async (id: string) =>
    Object.fromEntries((await seen(id)).deliveries.map((d) => [d.telegramId, d.reason ?? d.state]))
  return { ...t, asked, answers, bot, log, deps, run, scheduled, seen, states }
}

describe("Choosing the bot", () => {
  it("changes nothing with the switch off, and refuses the bot", async () => {
    const t = setup()
    t.botSwitch.on = false
    const id = await t.approved(await t.association())
    expect(await t.seen(id)).toMatchObject({ canUseBot: false, delivery: "manual", deliveries: [], posts: [] })
    await expect(t.command(reviewer, id, { action: "schedule", at: inDays(1), delivery: "bot" })).rejects.toMatchObject(
      { code: "CONFLICT", message: "The bot's posts are turned off" }
    )
    await t.command(reviewer, id, { action: "schedule", at: inDays(0) })
    await t.run()
    later(2 * DELIVERY_WINDOW_MS)
    await t.run()
    expect(t.asked).toEqual([])
    expect(await t.seen(id)).toMatchObject({ status: "scheduled", delivery: "manual", deliveries: [] })
    await t.command(reviewer, id, {
      action: "markPublished",
      at: inDays(0),
      links: [{ resolutionIndex: 0, url: "https://t.me/c/1/2" }],
    })
    expect((await t.seen(id)).status).toBe("published")
  })

  it("stays manual unless asked, with the switch on", async () => {
    const t = setup()
    const id = await t.approved(await t.association())
    expect((await t.seen(id)).canUseBot).toBe(true)
    await t.command(reviewer, id, { action: "schedule", at: inDays(0) })
    await t.run()
    expect(t.asked).toEqual([])
  })

  it("needs a Telegram group that is not a channel", async () => {
    const t = setup()
    const associationId = await t.association()
    for (const [patch, choices] of [
      [
        { targets: [{ kind: "poliassociazioni" }, { kind: "courseBroadcast", courseCode: 531 }] },
        [
          { targetIndex: 0, telegramId: GROUPS.info, title: "PoliAssociazioni" },
          { targetIndex: 1, telegramId: GROUPS.math, title: "Canale" },
        ],
      ],
      [{}, [{ targetIndex: 0, telegramId: null, whatsappId: WHATSAPP.info, title: "Informatica WA" }]],
    ] as [Partial<PromotionContent>, PromotionGroupChoice[]][]) {
      const id = await t.approved(associationId, patch, choices)
      expect((await t.seen(id)).canUseBot).toBe(false)
      await expect(t.command(reviewer, id, { action: "schedule", at: inDays(1), delivery: "bot" })).rejects.toThrow(
        "The bot posts only in Telegram groups"
      )
    }
  })

  it("counts the link in the limit, when it is sent and when the bot is chosen", async () => {
    const t = setup()
    const associationId = await t.association()
    const link = "https://example.org/x"
    const room = (max: number) => "a".repeat(max - link.length - 1)
    for (const [max, poster] of [
      [4096, null],
      [1024, uploadedUrl()],
    ] as const) {
      const long = await t.draft(associationId, { text: `${room(max)}a`, link, poster })
      await expect(t.command(owner, long, { action: "submit" })).rejects.toThrow("at most 4096 characters, or 1024")
      const id = await t.approved(associationId, { text: room(max), link, poster })
      // One sent before the limit counted the link.
      t.promotionRows.get(id)!.content.text += "a"
      await expect(t.command(reviewer, id, { action: "schedule", at: inDays(1), delivery: "bot" })).rejects.toThrow(
        "at most 4096 characters, or 1024"
      )
      t.promotionRows.get(id)!.content.text = room(max)
      await t.command(reviewer, id, { action: "schedule", at: inDays(1), delivery: "bot" })
      await t.command(reviewer, id, { action: "reject", reason: "No" })
    }
  })

  it("refuses a poster the bot could not download", async () => {
    const t = setup()
    const id = await t.approved(await t.association(), { poster: uploadedUrl() })
    t.promotionRows.get(id)!.content.poster = "https://example.org/poster.png"
    await expect(t.command(reviewer, id, { action: "schedule", at: inDays(1), delivery: "bot" })).rejects.toThrow(
      "uploaded through the portal"
    )
  })
})

describe("What the bot is asked", () => {
  it("gets the text with its link, the poster, a UUID and a UTC deadline, whatever offset the time had", async () => {
    const t = setup()
    const poster = uploadedUrl()
    await t.scheduled(
      await t.association(),
      { patch: { link: "https://example.org/serata", poster } },
      "2026-11-02T10:00:00+01:00"
    )
    await t.run()
    expect(t.asked).toEqual([
      {
        sendId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
        chatId: GROUPS.info,
        text: "Vieni a giocare con noi\nhttps://example.org/serata",
        posterUrl: poster,
        notAfter: "2026-11-02T10:00:00.000Z",
      },
    ])
    // The bot refuses any other way to write it.
    expect(new Date(t.asked[0].notAfter).toISOString()).toBe(t.asked[0].notAfter)
  })

  it("is one message per group, never in a channel, not before its time", async () => {
    const t = setup()
    const id = await t.scheduled(
      await t.association(),
      {
        patch: {
          targets: [
            { kind: "courseAll", courseCode: 531 },
            { kind: "levelGeneral", level: "bachelor" },
            { kind: "poliassociazioni" },
          ],
        },
        choices: [
          { targetIndex: 0, telegramId: GROUPS.info, title: "Informatica" },
          { targetIndex: 1, telegramId: GROUPS.info, title: "Informatica" },
          { targetIndex: 2, telegramId: GROUPS.math, title: "PoliAssociazioni" },
        ],
      },
      inDays(1)
    )
    await t.run()
    expect(t.asked).toEqual([])
    later(DAY)
    await t.run()
    await t.run()
    expect(t.asked.map((a) => a.chatId)).toEqual([GROUPS.info])
    // The channel is by hand.
    expect((await t.seen(id)).status).toBe("scheduled")
    await t.command(reviewer, id, {
      action: "markPublished",
      at: inDays(0),
      links: [{ resolutionIndex: 2, url: "https://t.me/poliassociazioni/9" }],
    })
    expect((await t.seen(id)).published?.links.map((l) => l.url)).toEqual([
      "https://t.me/c/1/1",
      "https://t.me/c/1/1",
      "https://t.me/poliassociazioni/9",
    ])
  })
})

describe("Posting", () => {
  it("publishes the promotion once the bot posted everywhere, and tells its representatives", async () => {
    const t = setup()
    const id = await t.scheduled(await t.association(), threeGroups)
    t.mails.length = 0
    await t.run()
    const p = await t.seen(id)
    expect(p).toMatchObject({ status: "published", deliveryIssues: { failed: 0, unknown: 0 } })
    expect(p.published).toEqual({
      at: new Date(START).toISOString(),
      links: threeGroups.choices.map(({ telegramId, title }) => ({
        telegramId,
        title,
        url: p.deliveries.find((d) => d.telegramId === telegramId)?.link,
      })),
    })
    expect(t.mails.map((m) => m.promotion?.status)).toEqual(["published", "published"])
    expect(p.transitions.at(-1)).toMatchObject({ to: "published", actorName: "PoliNetwork" })
  })

  it("waits for the WhatsApp part of a mixed promotion, starting from the bot's links", async () => {
    const t = setup()
    const id = await t.scheduled(await t.association(), {
      choices: [...infoGroup, { targetIndex: 0, telegramId: null, whatsappId: WHATSAPP.info, title: "WA" }],
    })
    await t.run()
    expect(await t.seen(id)).toMatchObject({ status: "scheduled", published: null })
    await expect(t.command(reviewer, id, { action: "markPublished", at: inDays(0), links: [] })).rejects.toThrow(
      "Give one link for each confirmed group"
    )
    await t.command(reviewer, id, {
      action: "markPublished",
      at: inDays(0),
      links: [{ resolutionIndex: 1, url: null }],
    })
    expect((await t.seen(id)).published?.links).toEqual([
      { telegramId: GROUPS.info, title: "Informatica", url: "https://t.me/c/1/1" },
      { telegramId: null, whatsappId: WHATSAPP.info, title: "WA", url: null },
    ])
  })

  it("stops between one group and the next when the switch is turned off", async () => {
    const t = setup()
    const id = await t.scheduled(await t.association(), threeGroups)
    t.bot.onAsk = async () => {
      if (t.asked.length === 2) t.botSwitch.on = false
    }
    await t.run()
    await t.run()
    expect(t.asked).toHaveLength(2)
    expect(Object.values(await t.states(id)).toSorted()).toEqual(["pending", "sent", "sent"])
    // On again within the hour, only the group left.
    t.botSwitch.on = true
    await t.run()
    expect(new Set(t.asked.map((a) => a.chatId)).size).toBe(3)
    expect(t.asked).toHaveLength(3)
  })

  it("goes on after a refusal, and a reviewer retries that group alone with a new ID", async () => {
    const t = setup()
    const id = await t.scheduled(await t.association(), threeGroups)
    t.answers.set(GROUPS.info, refused("no_rights"))
    await t.run()
    await t.run()
    expect(t.asked).toHaveLength(3)
    expect(await t.states(id)).toEqual({ [GROUPS.info]: "no_rights", [GROUPS.math]: "sent", [GROUPS.exam]: "sent" })
    expect((await t.seen(id)).deliveryIssues).toEqual({ failed: 1, unknown: 0 })
    expect((await t.home.home(reviewer)).counters).toMatchObject({ promotionsToCheck: 1 })

    const retry = (telegramIds: number[]) => t.command(reviewer, id, { action: "retryDelivery", telegramIds })
    await expect(retry([GROUPS.math])).rejects.toThrow("Only a group the bot did not post in")
    await expect(retry([GROUPS.info, -9])).rejects.toThrow("Only a group the bot did not post in")
    t.botSwitch.on = false
    await expect(retry([GROUPS.info])).rejects.toThrow("turned off")
    t.botSwitch.on = true
    await expect(t.command(owner, id, { action: "retryDelivery", telegramIds: [GROUPS.info] })).rejects.toMatchObject({
      code: "FORBIDDEN",
    })
    later(3 * DELIVERY_WINDOW_MS)
    t.answers.clear()
    await retry([GROUPS.info])
    await t.run()
    expect(t.asked).toHaveLength(4)
    expect(t.asked[3]).toMatchObject({
      chatId: GROUPS.info,
      notAfter: new Date(Date.now() + DELIVERY_WINDOW_MS).toISOString(),
    })
    expect(new Set(t.asked.map((a) => a.sendId)).size).toBe(4)
    expect((await t.seen(id)).status).toBe("published")
    expect((await t.home.home(reviewer)).counters).toMatchObject({ promotionsToCheck: 0 })
  })

  it("does not retry past the promotion's deadline", async () => {
    const t = setup()
    const id = await t.scheduled(await t.association(), { patch: { deadlineAt: inDays(11) } })
    t.answers.set(GROUPS.info, refused("not_in_group"))
    await t.run()
    later(12 * DAY)
    await expect(t.command(reviewer, id, { action: "retryDelivery", telegramIds: [GROUPS.info] })).rejects.toThrow(
      "deadline has passed"
    )
  })

  it("never posts past the promotion's deadline, on the first attempt or on a retry", async () => {
    const t = setup()
    const deadline = START + 10 * DAY
    const at = (minutes: number) => new Date(deadline + minutes * MINUTE).toISOString()
    const id = await t.approved(await t.association(), { ...threeGroups.patch, deadlineAt: at(0) }, threeGroups.choices)
    await expect(t.command(reviewer, id, { action: "schedule", at: at(0), delivery: "bot" })).rejects.toThrow(
      "Schedule the promotion before its deadline"
    )
    await t.command(reviewer, id, { action: "schedule", at: at(-20), delivery: "bot" })
    t.answers.set(GROUPS.info, refused("no_rights"))
    t.answers.set(GROUPS.math, refused("rate_limited", true))
    vi.setSystemTime(deadline - 20 * MINUTE)
    await t.run()
    expect(new Set(t.asked.map((a) => a.notAfter))).toEqual(new Set([at(0)]))
    later(10 * MINUTE)
    await t.command(reviewer, id, { action: "retryDelivery", telegramIds: [GROUPS.info] })
    expect((await t.seen(id)).deliveries.find((d) => d.telegramId === GROUPS.info)?.notAfter).toBe(at(0))
    t.answers.clear()
    const before = t.asked.length
    vi.setSystemTime(deadline)
    await t.run()
    expect(t.asked).toHaveLength(before)
    expect(await t.states(id)).toEqual({ [GROUPS.info]: "late", [GROUPS.math]: "late", [GROUPS.exam]: "sent" })
    await expect(t.command(reviewer, id, { action: "retryDelivery", telegramIds: [GROUPS.info] })).rejects.toThrow(
      "deadline has passed"
    )
  })

  it("counts the 15 days from the scheduled time, also with a deadline within the hour", async () => {
    const t = setup()
    const at = new Date(START + 10 * DAY).toISOString()
    await t.scheduled(
      await t.association(),
      { patch: { deadlineAt: new Date(Date.parse(at) + 5 * MINUTE).toISOString() } },
      at
    )
    const other = await t.submitted(await t.association())
    const { conflicts } = await t.promotions.checkGroups(reviewer, {
      promotionId: other,
      groups: infoGroup,
      at: new Date(START + 12 * DAY).toISOString(),
    })
    expect(conflicts.map((c) => c.at)).toEqual([at])
  })

  it("is published without a group the bot could not post in, which is then free", async () => {
    const t = setup()
    const id = await t.scheduled(await t.association(), {
      patch: { targets: [...threeGroups.patch.targets!, { kind: "courseBroadcast", courseCode: 531 }] },
      choices: [...threeGroups.choices, { targetIndex: 3, telegramId: null, title: "Canale" }],
    })
    t.answers.set(GROUPS.math, refused("not_in_group"))
    await t.run()
    const publish = (links: number[], notPosted?: number[]) =>
      t.command(reviewer, id, {
        action: "markPublished",
        at: inDays(0),
        links: links.map((resolutionIndex) => ({ resolutionIndex, url: null })),
        notPosted,
      })
    await expect(publish([3])).rejects.toThrow("Give one link for each confirmed group")
    // Posted by the bot, posted by hand, given a link too, and not there.
    for (const [links, notPosted] of [
      [[3], [0, 1]],
      [[], [1, 3]],
      [[1, 3], [1]],
      [[3], [1, 9]],
    ])
      await expect(publish(links, notPosted)).rejects.toThrow("Leave out only groups the bot did not post in")
    await publish([3], [1])
    const p = await t.seen(id)
    expect(p.status).toBe("published")
    expect(p.published?.links.map((l) => l.title)).toEqual(["Informatica", "Fondamenti", "Canale"])
    const { conflicts } = await t.promotions.checkGroups(reviewer, {
      promotionId: await t.submitted(await t.association(), threeGroups.patch),
      groups: threeGroups.choices,
      at: inDays(1),
    })
    expect(conflicts.map((c) => c.telegramId).toSorted()).toEqual([GROUPS.info, GROUPS.exam].toSorted())
  })

  it("is not published with every group left out", async () => {
    const t = setup()
    const id = await t.scheduled(await t.association())
    t.answers.set(GROUPS.info, refused("not_in_group"))
    await t.run()
    await expect(
      t.command(reviewer, id, { action: "markPublished", at: inDays(0), links: [], notPosted: [0] })
    ).rejects.toThrow("not every destination")
  })

  it.each([
    ["offline", { status: "offline" }, 0, 0],
    ["rate_limited", refused("rate_limited", true), 1, 30_000],
  ])("keeps a group pending while the bot is %s, then closes it after the hour", async (reason, answer, attempts, wait) => {
    const t = setup()
    const id = await t.scheduled(await t.association(), threeGroups)
    for (const { telegramId } of threeGroups.choices) t.answers.set(telegramId!, answer)
    await t.run()
    // Offline: the others would find the same, so only one was asked.
    expect(t.asked).toHaveLength(attempts ? 3 : 1)
    expect((await t.seen(id)).deliveries.find((d) => d.telegramId === t.asked[0].chatId)).toMatchObject({
      state: "pending",
      reason,
      attempts,
    })
    const before = t.asked.length
    if (wait) {
      later(wait - 1)
      await t.run()
      expect(t.asked).toHaveLength(before)
      later(1)
    }
    await t.run()
    expect(t.asked.length).toBeGreaterThan(before)
    expect(new Set(t.asked.map((a) => a.sendId)).size).toBe(t.asked.length)
    const asked = t.asked.length
    later(DELIVERY_WINDOW_MS)
    t.answers.clear()
    await t.run()
    expect(t.asked).toHaveLength(asked)
    expect(new Set(Object.values(await t.states(id)))).toEqual(new Set(["late"]))
  })

  it("closes what is late with the switch off too, so that reviewers see it", async () => {
    const t = setup()
    const id = await t.scheduled(await t.association())
    t.botSwitch.on = false
    later(DELIVERY_WINDOW_MS - 1)
    await t.run()
    expect(await t.states(id)).toEqual({ [GROUPS.info]: "pending" })
    later(1)
    await t.run()
    expect(await t.states(id)).toEqual({ [GROUPS.info]: "late" })
    expect(t.asked).toEqual([])
  })

  it.each([
    ["does not answer", { status: "unknown" }],
    ["cannot be asked", new Error("socket")],
    ["answers something else", { status: "posted" }],
    ["answers nothing", undefined],
  ])("leaves the group in doubt when the bot %s, and never asks again by itself", async (_, answer) => {
    const t = setup()
    const id = await t.scheduled(await t.association())
    t.bot.postPromotion = async (data) => {
      t.asked.push(data)
      if (answer instanceof Error) throw answer
      return answer
    }
    await t.run()
    later(DELIVERY_WINDOW_MS)
    await t.run()
    expect(t.asked).toHaveLength(1)
    expect(await t.seen(id)).toMatchObject({
      deliveries: [{ state: "unknown", reason: "no_answer" }],
      deliveryIssues: { failed: 0, unknown: 1 },
    })
    await expect(t.command(reviewer, id, { action: "retryDelivery", telegramIds: [GROUPS.info] })).rejects.toThrow(
      "Only a group the bot did not post in"
    )
  })

  it("keeps a posted message whose link the portal cannot show", async () => {
    const t = setup()
    const id = await t.scheduled(await t.association())
    t.answers.set(GROUPS.info, { status: "sent", messageId: 3, link: "https://evil.example/3" })
    await t.run()
    expect((await t.seen(id)).deliveries).toMatchObject([{ state: "sent", messageId: 3, link: null }])
  })

  it("does not ask again when the process dies after claiming", async () => {
    const t = setup()
    const id = await t.scheduled(await t.association())
    expect(await t.promotions.claimDelivery(new Date(), randomUUID())).toMatchObject({ telegramId: GROUPS.info })
    await t.run()
    expect(await t.states(id)).toEqual({ [GROUPS.info]: "sending" })
    later(ANSWER_LOST_MS)
    await t.run()
    expect(await t.states(id)).toEqual({ [GROUPS.info]: "no_answer" })
    expect(t.asked).toEqual([])
  })

  it("tries again to save an answer, and leaves the group in doubt when it cannot", async () => {
    const t = setup()
    const id = await t.scheduled(await t.association())
    const record = vi.fn(t.deps.record).mockRejectedValue(new Error("database down"))
    await t.run({ record })
    expect(record).toHaveBeenCalledTimes(3)
    later(ANSWER_LOST_MS)
    await t.run()
    expect(await t.states(id)).toEqual({ [GROUPS.info]: "no_answer" })
    expect(t.asked).toHaveLength(1)
  })

  it("stops at shutdown before the next group", async () => {
    const t = setup()
    await t.scheduled(await t.association(), threeGroups)
    const stop = new AbortController()
    t.bot.onAsk = async () => stop.abort()
    await t.run({}, stop.signal)
    expect(t.asked).toHaveLength(1)
  })

  it.each([
    "switch",
    "claim",
  ])("asks nobody when shutdown begins during the %s, and leaves the group free", async (step) => {
    const t = setup()
    const id = await t.scheduled(await t.association())
    const stop = new AbortController()
    await t.run(
      {
        isOnNow: async () => {
          if (step === "switch") stop.abort()
          return true
        },
        claim: async (...args) => {
          const claim = await t.deps.claim(...args)
          stop.abort()
          return claim
        },
      },
      stop.signal
    )
    expect(t.asked).toEqual([])
    expect((await t.seen(id)).deliveries).toMatchObject([{ state: "pending", attempts: 0 }])
    await t.run()
    expect((await t.seen(id)).status).toBe("published")
  })
})

describe("A group in doubt", () => {
  async function doubtful(choices = infoGroup) {
    const t = setup()
    const id = await t.scheduled(await t.association(), { choices })
    t.answers.set(GROUPS.info, { status: "unknown" })
    await t.run()
    return { t, id }
  }

  it("is settled as posted by a reviewer, with its link", async () => {
    const { t, id } = await doubtful()
    const settle = {
      action: "settleDelivery" as const,
      telegramId: GROUPS.info,
      posted: true,
      url: "https://t.me/c/1/9",
    }
    await expect(t.command(owner, id, settle)).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(t.command(reviewer, id, { ...settle, telegramId: -9 })).rejects.toThrow("Only a group in doubt")
    // With the switch off too: it posts nothing.
    t.botSwitch.on = false
    expect(await t.command(reviewer, id, settle)).toMatchObject({
      to: "published",
      deliveries: [{ telegramId: GROUPS.info, state: "sent" }],
    })
    expect((await t.seen(id)).published?.links).toMatchObject([{ url: "https://t.me/c/1/9" }])
    await expect(t.command(reviewer, id, settle)).rejects.toThrow("Only a group in doubt")
  })

  it("can be tried again once a reviewer says it was not posted", async () => {
    const { t, id } = await doubtful()
    await t.command(reviewer, id, { action: "settleDelivery", telegramId: GROUPS.info, posted: false })
    expect(await t.states(id)).toEqual({ [GROUPS.info]: "not_posted" })
    await t.run()
    expect(t.asked).toHaveLength(1)
    t.answers.clear()
    await t.command(reviewer, id, { action: "retryDelivery", telegramIds: [GROUPS.info] })
    await t.run()
    expect(t.asked).toHaveLength(2)
    expect((await t.seen(id)).status).toBe("published")
  })

  it("counts an answer that arrives late, unless another attempt began", async () => {
    const { t, id } = await doubtful()
    const claim = { promotionId: id, sendId: t.asked[0].sendId } as Parameters<typeof t.promotions.recordDelivery>[0]
    const late = (outcome: DeliveryOutcome) => t.promotions.recordDelivery(claim, outcome)
    await t.command(reviewer, id, { action: "settleDelivery", telegramId: GROUPS.info, posted: false })
    expect(await late({ status: "offline" })).toBe(false)
    expect(await late({ status: "unknown" })).toBe(false)
    await t.command(reviewer, id, { action: "retryDelivery", telegramIds: [GROUPS.info] })
    expect(await late(sent())).toBe(true)
    await t.run()
    expect(t.asked).toHaveLength(1)
    expect((await t.seen(id)).status).toBe("published")
    expect(await late(sent(8))).toBe(false)
    expect(await t.promotions.recordDelivery({ ...claim, sendId: randomUUID() }, sent())).toBe(false)
  })

  it("counts it after a reviewer published the promotion too, keeping what they entered", async () => {
    for (const byHand of [true, false]) {
      const { t, id } = await doubtful([...infoGroup, { targetIndex: 0, telegramId: GROUPS.math, title: "Matematica" }])
      const { sendId } = t.asked.find((a) => a.chatId === GROUPS.info)!
      await t.command(reviewer, id, { action: "settleDelivery", telegramId: GROUPS.info, posted: false })
      const url = "https://t.me/c/1/90"
      await t.command(reviewer, id, {
        action: "markPublished",
        at: inDays(0),
        links: [{ resolutionIndex: 1, url }, ...(byHand ? [{ resolutionIndex: 0, url }] : [])],
        notPosted: byHand ? undefined : [0],
      })
      const claim = { promotionId: id, sendId } as Parameters<typeof t.promotions.recordDelivery>[0]
      expect(await t.promotions.recordDelivery(claim, sent(8))).toBe(true)
      const p = await t.seen(id)
      expect(p.status).toBe("published")
      expect(new Map(p.published?.links.map((l) => [l.telegramId, l.url]))).toEqual(
        new Map([
          [GROUPS.math, url],
          [GROUPS.info, byHand ? url : "https://t.me/c/1/8"],
        ])
      )
      expect(p.published?.links).toHaveLength(2)
    }
  })

  it("keeps the promotion from being marked published until it is settled", async () => {
    const { t, id } = await doubtful()
    const publish = {
      action: "markPublished" as const,
      at: inDays(0),
      links: [{ resolutionIndex: 0, url: null }],
    }
    await expect(t.command(reviewer, id, publish)).rejects.toThrow("has to be checked first")
    await t.command(reviewer, id, { action: "settleDelivery", telegramId: GROUPS.info, posted: false })
    // Posted by hand instead.
    await t.command(reviewer, id, publish)
    expect(await t.seen(id)).toMatchObject({ status: "published", deliveryIssues: { failed: 0, unknown: 0 } })
  })
})

describe("Closing or moving a promotion the bot posts", () => {
  it("cancels what has not started, and refuses once a group has, or may have, the message", async () => {
    for (const answer of [sent(), { status: "unknown" }]) {
      const t = setup()
      const associationId = await t.association()
      const choices = [...infoGroup, { targetIndex: 0, telegramId: null, whatsappId: WHATSAPP.info, title: "WA" }]
      t.answers.set(GROUPS.info, answer)
      const id = await t.scheduled(associationId, { choices })
      await t.run()
      expect((await t.promotions.get(owner, id)).canWithdraw).toBe(false)
      for (const [who, action] of [
        [owner, { action: "withdraw" }],
        [reviewer, { action: "reject", reason: "No" }],
        [reviewer, { action: "schedule", at: inDays(2) }],
        [reviewer, { action: "schedule", at: inDays(2), delivery: "bot" }],
      ] as const)
        await expect(t.command(who, id, action)).rejects.toMatchObject({
          code: "CONFLICT",
          message: "The bot has already posted in a group, or may have: mark the promotion published instead",
        })
    }
    const t = setup()
    const associationId = await t.association()
    for (const [who, action, status] of [
      [owner, { action: "withdraw" }, "withdrawn"],
      [reviewer, { action: "reject", reason: "No" }, "rejected"],
      [reviewer, { action: "schedule", at: inDays(2) }, "scheduled"],
    ] as const) {
      const id = await t.scheduled(associationId)
      await t.command(who, id, action)
      await t.run()
      expect(t.asked).toEqual([])
      expect(await t.seen(id)).toMatchObject({ status, deliveries: [] })
    }
  })

  it("moves the bot's time with a new schedule, with a refused group again among the ones to post in", async () => {
    const t = setup()
    const id = await t.scheduled(await t.association())
    t.answers.set(GROUPS.info, refused("not_in_group"))
    await t.run()
    await t.command(reviewer, id, { action: "schedule", at: inDays(1), delivery: "bot" })
    t.answers.clear()
    await t.run()
    expect(t.asked).toHaveLength(1)
    later(DAY)
    await t.run()
    expect(t.asked).toHaveLength(2)
    expect((await t.seen(id)).status).toBe("published")
  })

  const ended = (t: ReturnType<typeof setup>, id: string) =>
    withdrawForAssociation(t.promotionRows.get(id)!, "Associazione archiviata", new Date().toISOString(), {
      book: async () => t.book(t.promotionRows.get(id)!.associationId),
      post: async () => {},
    })

  it("publishes what was posted when the association ends halfway, and cancels the rest", async () => {
    const t = setup()
    const id = await t.scheduled(await t.association(), threeGroups)
    t.bot.onAsk = async () => {
      t.botSwitch.on = false
    }
    await t.run()
    t.botSwitch.on = true
    await ended(t, id)
    await t.run()
    expect(t.asked).toHaveLength(1)
    const p = await t.seen(id)
    expect(p).toMatchObject({ status: "published", deliveryIssues: { failed: 0, unknown: 0 } })
    expect(p.published?.links.map((l) => l.telegramId)).toEqual([t.asked[0].chatId])
    expect(p.deliveries.map((d) => d.reason).toSorted()).toEqual(["cancelled", "cancelled", null])
  })

  it("corrects that publication when the bot answers, or a reviewer does, afterwards", async () => {
    for (const posted of [true, false]) {
      const t = setup()
      const id = await t.scheduled(await t.association())
      t.answers.set(GROUPS.info, posted ? sent() : refused("not_in_group"))
      t.bot.onAsk = () => ended(t, id)
      await t.run()
      expect(await t.seen(id)).toMatchObject(
        posted
          ? { status: "published", published: { links: [{ url: "https://t.me/c/1/7" }] } }
          : { status: "withdrawn", published: null }
      )
    }
    const t = setup()
    const id = await t.scheduled(await t.association())
    t.answers.set(GROUPS.info, { status: "unknown" })
    await t.run()
    await ended(t, id)
    expect(await t.seen(id)).toMatchObject({ status: "published", deliveryIssues: { unknown: 1 } })
    await t.command(reviewer, id, { action: "settleDelivery", telegramId: GROUPS.info, posted: false })
    expect(await t.seen(id)).toMatchObject({ status: "withdrawn", published: null })
  })

  it("does not post for a suspended association, and says why", async () => {
    const t = setup()
    const associationId = await t.association()
    const id = await t.scheduled(associationId)
    t.h.rows.get(associationId)!.status = "suspended"
    await t.run()
    expect(t.asked).toEqual([])
    expect(await t.states(id)).toEqual({ [GROUPS.info]: "association_inactive" })
  })

  it("follows a group that became a supergroup, keeping the row that says most", () => {
    const at = new Date(START).toISOString()
    const pending = (id: number) => pendingDelivery(id, at, null, at)
    expect(moveDelivery([pending(-1), pending(-2)], -1, -3).map((d) => d.telegramId)).toEqual([-3, -2])
    const posted = { ...pending(-1), state: "sent" as const }
    expect(moveDelivery([posted, pending(-3)], -1, -3)).toEqual([{ ...posted, telegramId: -3 }])
    expect(moveDelivery([pending(-3), posted], -1, -3)).toEqual([{ ...posted, telegramId: -3 }])
  })

  it("keeps in doubt a group that was two, both in doubt, whatever one attempt answers", () => {
    const at = new Date(START).toISOString()
    const asked = new Date(START + MINUTE).toISOString()
    const doubt = (id: number, state: "sending" | "unknown", askedAt: string) => ({
      ...pendingDelivery(id, at, null, at),
      state,
      askedAt,
      sendId: randomUUID(),
    })
    for (const states of [
      ["sending", "sending"],
      ["unknown", "sending"],
      ["sending", "unknown"],
    ] as const)
      expect(moveDelivery([doubt(-1, states[0], asked), doubt(-3, states[1], at)], -1, -3)).toMatchObject([
        { telegramId: -3, state: "unknown", reason: "no_answer", sendId: null, askedAt: asked, postAt: asked },
      ])
  })
})

describe("Who sees the bot's posts", () => {
  it("shows reviewers each group, and representatives only what was posted and its link", async () => {
    const t = setup()
    const associationId = await t.association()
    const id = await t.scheduled(associationId, threeGroups)
    t.answers.set(GROUPS.info, sent(5))
    t.answers.set(GROUPS.math, refused("no_rights"))
    t.answers.set(GROUPS.exam, { status: "unknown" })
    await t.run()
    // By group ID.
    const posts = [
      { telegramId: GROUPS.exam, title: "Fondamenti", posted: false, link: null },
      { telegramId: GROUPS.math, title: "Matematica", posted: false, link: null },
      { telegramId: GROUPS.info, title: "Informatica", posted: true, link: "https://t.me/c/1/5" },
    ]
    const at = new Date(START).toISOString()
    const shared = { attempts: 1, notAfter: new Date(START + 60 * MINUTE).toISOString(), updatedAt: at }
    const review = await t.seen(id)
    expect(review.posts).toEqual(posts)
    expect(review.deliveryIssues).toEqual({ failed: 1, unknown: 1 })
    expect(review.deliveries).toEqual([
      { ...posts[0], posted: undefined, ...shared, state: "unknown", messageId: null, reason: "no_answer" },
      { ...posts[1], posted: undefined, ...shared, state: "failed", messageId: null, reason: "no_rights" },
      { ...posts[2], posted: undefined, ...shared, state: "sent", messageId: 5, reason: null },
    ])
    expect((await t.promotions.queue(reviewer, { status: "scheduled" }))[0].deliveryIssues).toEqual({
      failed: 1,
      unknown: 1,
    })
    for (const p of [await t.promotions.get(owner, id), (await t.promotions.list(owner, associationId))[0]]) {
      expect(p).toMatchObject({ delivery: "bot", posts, deliveries: [], deliveryIssues: { failed: 0, unknown: 0 } })
      expect(p.canUseBot).toBe(false)
    }
  })

  it("shows a group posted by hand after the bot failed there, with the link given, and not one left out", async () => {
    const t = setup()
    const id = await t.scheduled(await t.association(), threeGroups)
    t.answers.set(GROUPS.info, refused("no_rights"))
    t.answers.set(GROUPS.math, refused("not_in_group"))
    t.answers.set(GROUPS.exam, sent(5))
    await t.run()
    await t.command(reviewer, id, {
      action: "markPublished",
      at: inDays(0),
      links: [
        { resolutionIndex: 0, url: "https://t.me/c/1/90" },
        { resolutionIndex: 2, url: "https://t.me/c/1/91" },
      ],
      notPosted: [1],
    })
    expect((await t.promotions.get(owner, id)).posts).toEqual([
      { telegramId: GROUPS.exam, title: "Fondamenti", posted: true, link: "https://t.me/c/1/91" },
      { telegramId: GROUPS.math, title: "Matematica", posted: false, link: null },
      { telegramId: GROUPS.info, title: "Informatica", posted: true, link: "https://t.me/c/1/90" },
    ])
  })

  it("keeps the 15-day rule from when the bot posts in each group", async () => {
    const t = setup()
    const first = await t.scheduled(await t.association(), threeGroups)
    t.answers.set(GROUPS.info, refused("no_rights"))
    await t.run()
    later(6 * DAY)
    t.answers.clear()
    await t.command(reviewer, first, { action: "retryDelivery", telegramIds: [GROUPS.info] })
    const second = await t.submitted(await t.association(), threeGroups.patch)
    const { conflicts } = await t.promotions.checkGroups(reviewer, {
      promotionId: second,
      groups: threeGroups.choices,
      at: new Date(START + 16 * DAY).toISOString(),
    })
    // The others were posted sixteen days before; the retried one ten.
    expect(conflicts.map((c) => c.telegramId)).toEqual([GROUPS.info])
  })

  it.each([
    ["sent", sent()],
    ["in doubt", { status: "unknown" }],
  ])("counts a late post, %s, from when the bot was asked", async (_, answer) => {
    const t = setup()
    await t.scheduled(await t.association())
    t.answers.set(GROUPS.info, answer)
    later(50 * MINUTE)
    await t.run()
    const { conflicts } = await t.promotions.checkGroups(reviewer, {
      promotionId: await t.submitted(await t.association()),
      groups: infoGroup,
      at: new Date(START + 15 * DAY).toISOString(),
    })
    expect(conflicts.map((c) => c.nextFreeAt)).toEqual([new Date(START + 15 * DAY + 50 * MINUTE).toISOString()])
  })
})
