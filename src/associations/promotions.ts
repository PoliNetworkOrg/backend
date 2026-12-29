import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { TRPCError } from "@trpc/server"
import {
  type CatalogueCourse,
  MAX_PROMOTION_GROUPS,
  PROMOTION_CAPTION_MAX,
  PROMOTION_GROUP_GAP_DAYS,
  PROMOTION_GROUP_KINDS,
  PROMOTION_MIN_NOTICE_DAYS,
  type Promotion,
  type PromotionCommand,
  type PromotionContent,
  type PromotionDeliveryMode,
  type PromotionExam,
  type PromotionGroup,
  type PromotionGroupChoice,
  type PromotionPublished,
  type PromotionQueueFilter,
  type PromotionStatus,
  type PromotionTarget,
  type PromotionTargetGroup,
  type PromotionTransition,
} from "./contract"
import {
  balanceOf,
  bucketTotals,
  type CreditBook,
  debitEntries,
  estimateCost,
  expectedUsage,
  type FinalCost,
  type LoadPricing,
  ledgerPeriod,
  type Pricing,
  promotionCost,
  releaseEntries,
  type StoredCreditEntry,
} from "./credits"
import { type CalendarEvent, consents, POLINETWORK, represents } from "./events"
import {
  applyOutcome,
  type ClaimedDelivery,
  cancelPending,
  type DeliveryOutcome,
  deliveryStarted,
  expireDeliveries,
  fitsTelegram,
  inDoubt,
  mayBePosted,
  pendingDelivery,
  retryDelivery,
  type StoredDelivery,
  settleDelivery,
} from "./promotion-delivery"
import {
  byGroup,
  chosenGroups,
  type DirectoryGroup,
  type GroupRef,
  groupKey,
  isLinkedToTarget,
  uniqueGroups,
} from "./promotion-groups"
import type { Mail, Record, Viewer } from "./service"

// Promotion requests: an association asks PoliNetwork to post a message in its channels and groups (RRI reg. 4 art. 7;
// see "Promotions" in docs/associations/README.md). A reviewer posts it and says where, or schedules the bot to post in
// its Telegram groups (`promotion-delivery.ts`).

const DAY_MS = 86_400_000
export const GROUP_GAP_MS = PROMOTION_GROUP_GAP_DAYS * DAY_MS
/** The actor of what no one did by hand. */
const SYSTEM = "system"

/** A promotion as stored: with accounts, and every transition, internal ones included. */
export type StoredPromotion = {
  id: string
  associationId: string
  eventId: string | null
  authorSub: string
  authorName: string
  /** Who last sent it to PoliNetwork: with the author, the one told about PoliNetwork's decisions. */
  submittedBySub: string | null
  submittedByName: string | null
  status: PromotionStatus
  revision: number
  content: PromotionContent
  resolution: { groups: PromotionGroupChoice[] } | null
  scheduledAt: string | null
  delivery: PromotionDeliveryMode
  /** With `delivery: "bot"`, the state of each Telegram group. Empty in `forHome` and in the ledger. */
  deliveries: StoredDelivery[]
  published: PromotionPublished | null
  /** What its approval charged; null with credits off, and before. */
  cost: FinalCost | null
  createdAt: string
  updatedAt: string
  /** Empty where only the promotion was read (lists). */
  transitions: (PromotionTransition & { actorSub: string })[]
}
/** What the author and the submitter read by email: never the message itself, which stays in the portal. */
export type PromotionNotice = {
  /** The new status, or null for a comment. */
  status: PromotionStatus | null
  recipientName: string
  associationName: string
  title: string
  /** The reason or the comment. */
  note: string
  url: string
}
/** Another promotion's confirmed group, as the 15-day rule reads it. */
export type GroupRow = GroupRef & { promotionId: string; title: string; associationName: string; at: string }

/**
 * The other promotions of `groups` that one at `at`, or later, may clash with, and which of `groups` (by `groupKey`)
 * are Telegram groups the bot knows or WhatsApp groups of the directory.
 */
export type ReadGroups = (groups: GroupRef[], at: string) => Promise<{ rows: GroupRow[]; known: Set<string> }>
/** The credits of the promotion's association, in the transaction that changes it. */
export type Ledger = {
  /** Locks them until the transaction ends, then reads them. */
  book(): Promise<CreditBook>
  /** The association's other submitted promotions. */
  submitted(): Promise<StoredPromotion[]>
  post(entries: StoredCreditEntry[]): Promise<void>
}
export type PromotionStore = {
  /** Without their history. */
  list(filter: PromotionQueueFilter & { associationId?: string }): Promise<StoredPromotion[]>
  get(id: string): Promise<StoredPromotion | null>
  /** The bookings of these groups by every promotion, but for `except`. */
  groups(groups: GroupRef[], at: string, except: string | null): Promise<GroupRow[]>
  /**
   * Saves a new promotion under a shared lock on its event, if any, and on its association, given to `operation`; with `replay`, the ID is already
   * taken, and the promotion returned is only compared with the saved one.
   */
  create(
    input: { id: string; associationId: string; eventId: string | null },
    actor: string,
    operation: (owner: Record | null, replay: boolean) => StoredPromotion
  ): Promise<{ id: string; replayed: boolean }>
  /**
   * Changes a promotion under a shared lock on its association, then its own. `readGroups` first locks each group until
   * the transaction ends, so that two promotions cannot both find it free; the groups the promotion holds afterwards
   * (`bookings`) are saved with it, and the emails returned are queued.
   */
  change<T>(
    id: string,
    actor: string,
    operation: (
      p: StoredPromotion,
      owner: Record,
      readGroups: ReadGroups,
      ledger: Ledger
    ) => Promise<{ mail: Mail[]; result: T }>
  ): Promise<T>
  /** What "Da fare" may show of these associations, without their history. */
  forHome(associationIds: string[], now: Date): Promise<StoredPromotion[]>
  counts(now: Date): Promise<{
    promotions: number
    promotionsToSchedule: number
    promotionsOverdue: number
    promotionsToCheck: number
  }>
  /** The promotions with a group that `expireDeliveries` would close at `now`. */
  expiredDeliveries(now: Date): Promise<string[]>
  /**
   * Marks the first group due at `now` as `sending` with `sendId`, in a transaction of its own that skips what another
   * process holds. Null when there is none.
   */
  claimDelivery(now: Date, sendId: string): Promise<ClaimedDelivery | null>
}

export type PromotionDependencies = {
  store: PromotionStore
  registry: { get(id: string): Promise<Record | null>; list(): Promise<Record[]> }
  event(
    id: string
  ): Promise<Pick<CalendarEvent, "associationId" | "managedBy" | "status" | "content" | "published"> | null>
  catalogue(): Promise<CatalogueCourse[]>
  exams: {
    /** Which of these codes are exams of the current academic year, or of the last one loaded. */
    known(codes: string[]): Promise<Set<string>>
    search(query: string, courseCode?: number): Promise<PromotionExam[]>
    /** The courses whose tracks list each of these exams in the current academic year. */
    courses(codes: string[]): Promise<Map<string, number[]>>
  }
  groups: {
    /** The Telegram groups, hidden ones too. */
    search(query: string): Promise<PromotionGroup[]>
    /** The Telegram and WhatsApp groups anyone may see. */
    searchPublic(query: string): Promise<(PromotionTargetGroup & { labels: string[] })[]>
    /** By `groupKey`, hidden ones too; one that does not exist is missing. */
    read(groups: GroupRef[]): Promise<Map<string, DirectoryGroup>>
  }
  credits: {
    /** Null with credits off: nothing is priced, checked or charged. */
    pricing: LoadPricing
    bonusBalances(associationIds: string[]): Promise<Map<string, number>>
  }
  /** The switch `association-promotions-bot`: in memory, to show what can be done, and from the database, to do it. */
  bot: { isOn(): boolean; isOnNow(): Promise<boolean> }
  isUpload: (url: string) => boolean
  dashboardUrl: string
}

function fail(code: "FORBIDDEN" | "NOT_FOUND" | "CONFLICT" | "BAD_REQUEST", message: string): never {
  throw new TRPCError({ code, message })
}

const UNKNOWN_GROUP = "Choose a Telegram group the bot knows for each group target"
const TOO_LONG = "The message and its link are at most 4096 characters, or 1024 with a poster"
const DEADLINE = "Schedule the promotion before its deadline"
const BOT_OFF = "The bot's posts are turned off"
const UNKNOWN_WHATSAPP_GROUP = "Choose a WhatsApp group of the directory"
const groupKinds = new Set<string>(PROMOTION_GROUP_KINDS)
type GroupTarget = Extract<PromotionTarget, { kind: (typeof PROMOTION_GROUP_KINDS)[number] }>
const isGroupTarget = (target: PromotionTarget | undefined): target is GroupTarget =>
  !!target && groupKinds.has(target.kind)
/** Still open: what a representative can withdraw, and the system when the association ends. */
export const BEFORE_PUBLICATION: PromotionStatus[] = [
  "draft",
  "submitted",
  "changes_requested",
  "approved",
  "scheduled",
]
const EDITABLE: PromotionStatus[] = ["draft", "changes_requested"]
/** What the 15-day rule counts. */
export const HOLDS_GROUPS: PromotionStatus[] = ["approved", "scheduled", "published"]

/** When a promotion is (or was) in its groups: published, else scheduled, else desired. */
export const effectiveAt = (p: Pick<StoredPromotion, "published" | "scheduledAt" | "content">) =>
  p.published?.at ?? p.scheduledAt ?? p.content.desiredAt

/** Whether the 15-day rule covers a target once a group is confirmed for it: any but channels. */
const mayHoldGroup = (target: PromotionTarget | undefined) => isGroupTarget(target) || target?.kind === "other"
/** The group a confirmed destination, or a published link, is in; null for one confirmed by name alone. */
export const confirmedGroup = ({
  telegramId,
  whatsappId,
}: Pick<PromotionGroupChoice, "telegramId" | "whatsappId">): GroupRef | null =>
  telegramId !== null
    ? { platform: "tg", id: telegramId }
    : whatsappId !== undefined
      ? { platform: "wa", id: whatsappId }
      : null
/** The groups among the confirmed destinations: never channels, nor an "other" confirmed by name alone. */
const confirmedGroups = (targets: readonly PromotionTarget[], choices: readonly PromotionGroupChoice[]) =>
  uniqueGroups(
    choices.flatMap((choice) => (mayHoldGroup(targets[choice.targetIndex]) ? (confirmedGroup(choice) ?? []) : []))
  ).sort(byGroup)

/**
 * The groups a promotion keeps from the others, in `byGroup` order: confirmed ones, from approval until it is withdrawn.
 * Once published, only the ones it is in: an association that ended halfway leaves the rest free.
 */
export const heldGroups = (p: StoredPromotion) => {
  if (!HOLDS_GROUPS.includes(p.status)) return []
  const groups = confirmedGroups(p.content.targets, p.resolution?.groups ?? [])
  if (!p.published) return groups
  const published = new Set(
    p.published.links.flatMap((link) => {
      const group = confirmedGroup(link)
      return group ? [groupKey(group)] : []
    })
  )
  return groups.filter((group) => published.has(groupKey(group)))
}
/** The same groups with when the promotion is in each: the bot's own time where it posts, or may have. */
export const bookings = (p: StoredPromotion): (GroupRef & { at: string })[] => {
  const times = new Map(p.deliveries.flatMap((d) => (d.state === "failed" ? [] : [[d.telegramId, d.postAt] as const])))
  return heldGroups(p).map((group) => ({
    ...group,
    at: (group.platform === "tg" ? times.get(group.id) : undefined) ?? effectiveAt(p),
  }))
}
/** The groups the bot posts in: the confirmed Telegram ones, each once. Channels are always by hand. */
const botGroups = (p: StoredPromotion) => idsOn("tg", confirmedGroups(p.content.targets, p.resolution?.groups ?? []))

const idsOn = (platform: GroupRef["platform"], groups: readonly GroupRef[]) =>
  groups.filter((group) => group.platform === platform).map(({ id }) => id)

const withGroups = (c: PromotionContent, groups: (target: PromotionTarget) => PromotionTargetGroup[]) => ({
  ...c,
  targets: c.targets.map(
    (target): PromotionTarget => (isGroupTarget(target) ? { ...target, groups: groups(target) } : target)
  ),
})
/** Whether a retried creation carries what was saved. Not the groups' titles, which the backend writes. */
export const sameContent = (a: PromotionContent, b: PromotionContent) => {
  const untitled = (c: PromotionContent) =>
    withGroups(c, (target) => chosenGroups(target).map((group) => ({ ...group, title: "" })))
  return isDeepStrictEqual(untitled(a), untitled(b))
}

/** The first time at or after `at` that is at least 15 days from every one of `others`. */
export function nextFreeAt(others: readonly number[], at: number) {
  let candidate = at
  for (;;) {
    const clash = others.find((other) => Math.abs(other - candidate) < GROUP_GAP_MS)
    if (clash === undefined) return candidate
    candidate = clash + GROUP_GAP_MS
  }
}

/**
 * The 15-day rule (RRI c. 8): the promotions of `rows` less than 15 days from `at`, whichever association sent them,
 * each with the first time its group is free. `rows` never holds the promotion's own.
 */
export function groupConflicts(rows: readonly GroupRow[], at: string): (GroupRow & { nextFreeAt: string })[] {
  const time = Date.parse(at)
  return rows
    .filter((row) => Math.abs(Date.parse(row.at) - time) < GROUP_GAP_MS)
    .map((row) => ({
      ...row,
      nextFreeAt: new Date(
        nextFreeAt(
          rows.filter((other) => groupKey(other) === groupKey(row)).map((other) => Date.parse(other.at)),
          time
        )
      ).toISOString(),
    }))
    .sort((a, b) => byGroup(a, b) || Date.parse(a.at) - Date.parse(b.at))
}

type StoredTransition = StoredPromotion["transitions"][number]
/** Adds a status change, or with `to: null` a comment, to the history. */
function record(p: StoredPromotion, to: PromotionStatus | null, entry: Partial<StoredTransition> & { at: string }) {
  p.transitions.push({
    id: randomUUID(),
    kind: to ? "transition" : "comment",
    from: to ? p.status : null,
    to,
    actorSub: SYSTEM,
    actorName: POLINETWORK,
    body: "",
    internal: false,
    data: null,
    ...entry,
  })
  if (to) p.status = to
  // Representatives must not notice an internal note, nor have to reload for a change they cannot see.
  if (entry.internal) return
  p.revision++
  p.updatedAt = entry.at
}

/**
 * What a promotion rejected or withdrawn after its approval gives back (see `releaseEntries`): writes it, and returns
 * what the history says of it. Null when nothing was charged. Also with credits turned off since.
 */
async function releaseCredits(p: StoredPromotion, ledger: Pick<Ledger, "book" | "post">, actorSub: string) {
  if (!p.cost?.amount) return null
  const { outcome, entries } = releaseEntries(await ledger.book(), p.id, { actorSub, at: new Date() })
  await ledger.post(entries)
  return { credits: outcome }
}

type Confirmed = PromotionGroupChoice & { delivery: StoredDelivery | null }
/** The confirmed destinations, each with the bot's row for it: none for the ones by hand. */
const destinations = (p: StoredPromotion): Confirmed[] =>
  (p.resolution?.groups ?? []).map((choice) => ({
    ...choice,
    delivery:
      choice.telegramId !== null && mayHoldGroup(p.content.targets[choice.targetIndex])
        ? (p.deliveries.find((d) => d.telegramId === choice.telegramId) ?? null)
        : null,
  }))
const isPosted = ({ delivery }: Confirmed) => delivery?.state === "sent"
/** Where the bot posted, or may have, as a publication: its time is the last one's. */
function publishedByBot(p: StoredPromotion): PromotionPublished | null {
  const asked = p.deliveries.flatMap((d) => (mayBePosted(d) && d.askedAt ? [d.askedAt] : []))
  const last = asked.sort().at(-1)
  if (!last) return null
  return {
    at: last,
    links: destinations(p).flatMap(({ delivery, targetIndex: _, ...group }) =>
      delivery && mayBePosted(delivery) ? [{ ...group, url: delivery.link }] : []
    ),
  }
}

/** Publishes the promotion once the bot posted in every destination; false when it has not. */
export function publishIfPosted(p: StoredPromotion, by: { actorSub?: string; actorName?: string; at: string }) {
  const published = p.status === "scheduled" && destinations(p).every(isPosted) ? publishedByBot(p) : null
  if (!published) return false
  p.published = published
  record(p, "published", { ...by, data: { at: published.at } })
  return true
}

/**
 * The association was archived or deleted: the system withdraws a promotion still open, which frees its groups.
 * Restoring the association does not reopen it. One the bot had begun to post is published where it is, or may be.
 */
export async function withdrawForAssociation(
  p: StoredPromotion,
  reason: string,
  at: string,
  ledger: Pick<Ledger, "book" | "post">
) {
  const published = publishedByBot(p)
  if (published) {
    cancelPending(p, at)
    p.published = published
    record(p, "published", { body: reason, at, data: { at: published.at } })
    return
  }
  p.deliveries = []
  record(p, "withdrawn", { body: reason, at, data: await releaseCredits(p, ledger, SYSTEM) })
}
/**
 * The bot's answer, or a reviewer's, on a group in doubt of a promotion published so: its link, or one group less. With
 * none left it was never published, and is withdrawn as if the bot had not begun.
 */
async function correctPublication(
  p: StoredPromotion,
  d: StoredDelivery,
  at: string,
  ledger: Pick<Ledger, "book" | "post">
) {
  if (p.published && mayBePosted(d)) {
    // Also one a reviewer published by hand: the rest of the list, and a link they gave, stay.
    const here = (group: { telegramId: number | null }) => group.telegramId === d.telegramId
    const links = p.published.links.some(here)
      ? p.published.links.map((link) => (here(link) ? { ...link, url: link.url ?? d.link } : link))
      : [
          ...p.published.links,
          ...destinations(p).flatMap(({ delivery, targetIndex: _, ...group }) =>
            delivery === d ? [{ ...group, url: d.link }] : []
          ),
        ]
    p.published = { ...p.published, links }
    return
  }
  // Only an association that ended leaves a published promotion in doubt, so the list holds the bot's groups alone.
  p.published = publishedByBot(p)
  if (p.published) return
  const reason = p.transitions.findLast((t) => t.to === "published")?.body ?? ""
  record(p, "withdrawn", { body: reason, at, data: await releaseCredits(p, ledger, SYSTEM) })
}

/** What a content is checked against, read before the locks: whether it may be saved is decided under them. */
type References = {
  catalogue: CatalogueCourse[]
  exams: Set<string>
  groups: Map<string, DirectoryGroup>
  eventPoster: string | null
}

const courseCodes = (c: PromotionContent) =>
  c.targets.flatMap((target) => ("courseCode" in target && target.courseCode !== null ? [target.courseCode] : []))
const examCodes = (c: PromotionContent) =>
  c.targets.flatMap((target) => (target.kind === "examGroup" ? [target.examCode] : []))
const chosenIn = (c: PromotionContent) => c.targets.flatMap(chosenGroups)
const posterOf = (e: Pick<CalendarEvent, "content" | "published"> | null) =>
  e ? (e.published?.content ?? e.content).poster : null

export function createPromotionService(deps: PromotionDependencies) {
  const { store, registry } = deps

  const requireReviewer = (v: Viewer) => {
    if (!v.promotionReviewer) fail("FORBIDDEN", "Promotion review permission is required")
  }
  /** Representatives, `associations:review` operators (read only) and reviewers see an association's promotions. */
  const sees = (r: Record, v: Viewer) => !!represents(r, v.sub) || v.operator || !!v.promotionReviewer

  /**
   * What the promotions' costs are read with: null with credits off. `bonus`: what an association's bonus can still pay
   * of this one. One still to send gets only what the submitted ones leave, as when it is submitted.
   */
  async function loadCosts(promotions: StoredPromotion[]) {
    const pricing = await deps.credits.pricing(promotions.map((p) => p.content))
    if (!pricing) return null
    const balances = await deps.credits.bonusBalances([...new Set(promotions.map((p) => p.associationId))])
    const toSend = new Set(promotions.flatMap((p) => (EDITABLE.includes(p.status) ? [p.associationId] : [])))
    const [only] = toSend
    const submitted = toSend.size
      ? await store.list({ status: "submitted", associationId: toSend.size === 1 ? only : undefined })
      : []
    // Null when credits are turned off meanwhile.
    const submittedPricing = submitted.length ? await deps.credits.pricing(submitted.map((p) => p.content)) : null
    const bonus = (p: StoredPromotion, r: Record) => {
      const balance = balances.get(r.id) ?? 0
      if (!submittedPricing || !EDITABLE.includes(p.status)) return balance
      const others = submitted.filter((other) => other.associationId === r.id)
      return balance - expectedUsage(others, r, submittedPricing, balance).bonus
    }
    return { pricing, bonus }
  }

  /** The chosen groups that nothing ties to their target, or that no longer exist: for the reviewer to look at. */
  async function unlinkedGroups(c: PromotionContent): Promise<Promotion["unlinkedGroups"]> {
    const chosen = chosenIn(c)
    if (!chosen.length) return []
    const directory = await deps.groups.read(chosen)
    const exams = [...new Set([...directory.values()].flatMap((group) => group.exams.map((link) => link.examCode)))]
    const [catalogue, examCourses] = await Promise.all([
      deps.catalogue(),
      exams.length ? deps.exams.courses(exams) : new Map<string, number[]>(),
    ])
    return c.targets.flatMap((target, targetIndex) =>
      chosenGroups(target).flatMap(({ platform, id }) => {
        const group = directory.get(groupKey({ platform, id }))
        return group && isLinkedToTarget(group, target, catalogue, examCourses) ? [] : [{ targetIndex, platform, id }]
      })
    )
  }

  function present(
    p: StoredPromotion,
    r: Record,
    v: Viewer,
    costs: Awaited<ReturnType<typeof loadCosts>>,
    unlinked: Promotion["unlinkedGroups"] = []
  ): Promotion {
    const member = represents(r, v.sub)
    const responsible = member?.role === "responsible"
    const reviewer = !!v.promotionReviewer
    const canEdit = !!member && r.status === "active" && EDITABLE.includes(p.status)
    const titles = new Map(
      p.resolution?.groups.flatMap((group) => (group.telegramId === null ? [] : [[group.telegramId, group.title]]))
    )
    const deliveries = p.deliveries.map((d) => ({ ...d, title: titles.get(d.telegramId) ?? String(d.telegramId) }))
    const inState = (state: StoredDelivery["state"]) => p.deliveries.filter((d) => d.state === state).length
    return {
      id: p.id,
      associationId: p.associationId,
      associationName: r.profile.name,
      eventId: p.eventId,
      status: p.status,
      revision: p.revision,
      content: p.content,
      authorName: p.authorName,
      resolution: p.resolution,
      scheduledAt: p.scheduledAt,
      published: p.published,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
      // Internal notes never leave the backend for anyone but a reviewer.
      transitions: p.transitions.filter((t) => reviewer || !t.internal).map(({ actorSub: _, ...t }) => t),
      associationCourses: r.published?.courses ?? [],
      cost: costs && { ...estimateCost(p, r, costs.pricing, costs.bonus(p, r)), final: p.cost },
      unlinkedGroups: unlinked,
      delivery: p.delivery,
      posts: deliveries.map((d) => {
        // Once published, also what a reviewer posted by hand where the bot could not. One in doubt is not posted yet.
        const links = p.published?.links.filter((link) => link.telegramId === d.telegramId) ?? []
        const posted = d.state === "sent" || (links.length > 0 && !inDoubt(d))
        const link = links.find(({ url }) => url)?.url ?? d.link
        return { telegramId: d.telegramId, title: d.title, posted, link: posted ? link : null }
      }),
      deliveries: reviewer
        ? deliveries.map(({ sendId: _, askedAt: __, postAt: ___, nextAttemptAt: ____, ...d }) => d)
        : [],
      // Once published, a group it was not posted in needs nothing more.
      deliveryIssues: {
        failed: reviewer && p.status === "scheduled" ? inState("failed") : 0,
        unknown: reviewer ? inState("unknown") : 0,
      },
      canUseBot:
        reviewer &&
        deps.bot.isOn() &&
        r.status === "active" &&
        (p.status === "approved" || p.status === "scheduled") &&
        !deliveryStarted(p) &&
        !botRefusal(p),
      reviewer,
      canEdit,
      canSubmit: canEdit && responsible,
      canWithdraw:
        !!member &&
        BEFORE_PUBLICATION.includes(p.status) &&
        !deliveryStarted(p) &&
        (responsible || (p.status === "draft" && p.authorSub === v.sub)),
      canComment: !!member || reviewer,
    }
  }

  /** Why the bot cannot post it, whatever the switch says. */
  function botRefusal(p: StoredPromotion): string | null {
    if (!botGroups(p).length) return "The bot posts only in Telegram groups, and none is confirmed"
    if (!fitsTelegram(p.content)) return TOO_LONG
    // Where the bot downloads it from. An old event's poster may be elsewhere.
    if (p.content.poster && !deps.isUpload(p.content.poster))
      return "The bot can only post a poster uploaded through the portal"
    return null
  }

  async function references(c: PromotionContent, eventId: string | null): Promise<References> {
    const exams = examCodes(c)
    const chosen = uniqueGroups(chosenIn(c))
    if (chosen.length > MAX_PROMOTION_GROUPS)
      fail("BAD_REQUEST", `Choose at most ${MAX_PROMOTION_GROUPS} groups in one request`)
    const [catalogue, known, groups, event] = await Promise.all([
      courseCodes(c).length ? deps.catalogue() : [],
      exams.length ? deps.exams.known(exams) : new Set<string>(),
      chosen.length ? deps.groups.read(chosen) : new Map<string, DirectoryGroup>(),
      eventId ? deps.event(eventId) : null,
    ])
    return { catalogue, exams: known, groups, eventPoster: posterOf(event) }
  }
  /** Refuses a content that may not be saved; returns it as saved, with the groups' titles from the directory. */
  function check(
    c: PromotionContent,
    storedPoster: string | null,
    { catalogue, exams, groups, eventPoster }: References
  ): PromotionContent {
    if (c.poster && c.poster !== storedPoster && c.poster !== eventPoster && !deps.isUpload(c.poster))
      fail("BAD_REQUEST", "Upload the poster through the portal")
    if (c.poster && c.text.length > PROMOTION_CAPTION_MAX)
      fail("BAD_REQUEST", "A message with a poster is at most 1024 characters")
    // Two of the same target are one, whichever groups each names.
    const { targets } = withGroups(c, () => [])
    if (targets.some((target, index) => targets.slice(0, index).some((other) => isDeepStrictEqual(target, other))))
      fail("BAD_REQUEST", "List each target once")
    for (const code of courseCodes(c)) {
      const course = catalogue.find((candidate) => candidate.code === code)
      if (!course) fail("BAD_REQUEST", `Unknown course ${code}`)
      if (!course.active) fail("BAD_REQUEST", `Course ${code} is no longer offered`)
    }
    for (const code of examCodes(c)) if (!exams.has(code)) fail("BAD_REQUEST", `Unknown exam ${code}`)
    if (c.deadlineAt && Date.parse(c.deadlineAt) < Date.parse(c.desiredAt))
      fail("BAD_REQUEST", "The deadline cannot be before the desired date")
    const chosen = chosenIn(c)
    if (uniqueGroups(chosen).length !== chosen.length) fail("BAD_REQUEST", "Choose each group once in a request")
    return withGroups(c, (target) =>
      chosenGroups(target).map(({ platform, id, title }) => {
        const group = groups.get(groupKey({ platform, id }))
        // One answer for both: whether a hidden group exists is not theirs to know.
        if (!group || group.hide) fail("BAD_REQUEST", `The group "${title}" is not available: choose another one`)
        return { platform, id, title: group.title }
      })
    )
  }

  /**
   * The association's own event, or one it confirmed as co-organizer; published and not cancelled. PoliNetwork's event
   * for an association that declined to organize it, but still online, is not its own.
   */
  async function requireSourceEvent(eventId: string, associationId: string) {
    const e = await deps.event(eventId)
    if (!e) fail("NOT_FOUND", "Event not found")
    const own =
      e.associationId === associationId &&
      !(e.managedBy === "polinetwork" && e.published?.collaborationDecisions[associationId] === "declined")
    const coOrganizes =
      !!e.published?.content.coOrganizerIds.includes(associationId) &&
      consents(e.published.collaborationDecisions[associationId])
    if (!own && !coOrganizes)
      fail("FORBIDDEN", "Promote an event of the association or one it confirmed as co-organizer")
    if (!e.published) fail("BAD_REQUEST", "Only a published event can be promoted")
    if (e.status === "cancelled") fail("BAD_REQUEST", "A cancelled event cannot be promoted")
  }

  /** The representatives of an active association ask for promotions, and so upload posters for them. */
  const canRequest = (r: Record | null, v: Viewer) =>
    !!r && !r.deletedAt && r.registered && r.status === "active" && !!represents(r, v.sub)

  const requireRequester = async (v: Viewer, associationId: string) => {
    if (!v.promotionReviewer && !canRequest(await registry.get(associationId), v))
      fail("FORBIDDEN", "Only the representatives of an active association can request a promotion")
  }

  /**
   * To the author and the submitter, except whoever did it, while they represent the association. The outbox checks that
   * again when it sends, and reads their address then.
   */
  function notify(
    p: StoredPromotion,
    r: Record,
    v: Pick<Viewer, "sub">,
    status: PromotionStatus | null,
    note: string
  ): Mail[] {
    const recipients = new Map([[p.authorSub, p.authorName]])
    if (p.submittedBySub) recipients.set(p.submittedBySub, p.submittedByName ?? p.submittedBySub)
    return [...recipients].flatMap(([sub, recipientName]) =>
      sub !== v.sub && represents(r, sub)
        ? [
            {
              id: randomUUID(),
              to: "",
              subject: `${p.content.title} — ${r.profile.name}`,
              text: "",
              recipient: { associationId: r.id, sub },
              promotion: {
                status,
                recipientName,
                associationName: r.profile.name,
                title: p.content.title,
                note,
                url: `${deps.dashboardUrl}/dashboard/associations/promotions/${p.id}`,
              },
            },
          ]
        : []
    )
  }

  return {
    async list(v: Viewer, associationId: string) {
      const r = await registry.get(associationId)
      if (!r || r.deletedAt || !sees(r, v)) fail("NOT_FOUND", "Association not found")
      const promotions = await store.list({ associationId })
      const costs = await loadCosts(promotions)
      return promotions
        .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
        .map((p) => present(p, r, v, costs))
    },
    async get(v: Viewer, id: string) {
      const p = await store.get(id)
      const r = p && (await registry.get(p.associationId))
      if (!p || !r || r.deletedAt || !sees(r, v)) fail("NOT_FOUND", "Promotion not found")
      const [costs, unlinked] = await Promise.all([
        loadCosts([p]),
        v.promotionReviewer ? unlinkedGroups(p.content) : undefined,
      ])
      return present(p, r, v, costs, unlinked)
    },
    /** Every association's promotions, for reviewers: submitted first, then by desired date. */
    async queue(v: Viewer, filter: PromotionQueueFilter) {
      requireReviewer(v)
      const [promotions, records] = await Promise.all([store.list(filter), registry.list()])
      const associations = new Map(records.map((r) => [r.id, r]))
      const costs = await loadCosts(promotions)
      return promotions
        .sort(
          (a, b) =>
            Number(b.status === "submitted") - Number(a.status === "submitted") ||
            Date.parse(a.content.desiredAt) - Date.parse(b.content.desiredAt)
        )
        .flatMap((p) => {
          const r = associations.get(p.associationId)
          return r && !r.deletedAt ? [present(p, r, v, costs)] : []
        })
    },
    /** Whether the viewer may ask for promotions, and so upload a poster, for this association. */
    async canRequest(v: Viewer, associationId: string) {
      return canRequest(await registry.get(associationId), v)
    },
    async create(
      v: Viewer,
      input: { id: string; associationId: string; content: PromotionContent; eventId?: string | undefined }
    ) {
      const eventId = input.eventId ?? null
      // Only a new promotion needs them: a retry confirms the save even while a catalogue does not answer.
      const refs = await references(input.content, eventId).catch((error: unknown) => ({ error }))
      // Reported only once the account is known to be a representative: it says whether an event exists.
      const eventRefusal = eventId
        ? await requireSourceEvent(eventId, input.associationId).catch((error: unknown) => ({ error }))
        : undefined
      return store.create({ ...input, eventId }, v.sub, (owner, replay) => {
        if (!owner || owner.deletedAt) fail("NOT_FOUND", "Association not found")
        if (!canRequest(owner, v))
          fail("FORBIDDEN", "Only the representatives of an active association can request a promotion")
        // A retry confirms the save even after, say, its event was cancelled.
        let content = input.content
        if (!replay) {
          if (eventRefusal) throw eventRefusal.error
          if ("error" in refs) throw refs.error
          content = check(content, null, refs)
        }
        const now = new Date().toISOString()
        const p: StoredPromotion = {
          id: input.id,
          associationId: input.associationId,
          eventId,
          authorSub: v.sub,
          authorName: v.name,
          submittedBySub: null,
          submittedByName: null,
          status: "draft",
          revision: 0,
          content,
          resolution: null,
          scheduledAt: null,
          delivery: "manual",
          deliveries: [],
          published: null,
          cost: null,
          createdAt: now,
          updatedAt: now,
          transitions: [],
        }
        record(p, "draft", { from: null, actorSub: v.sub, actorName: v.name, at: now })
        p.revision = 0
        return p
      })
    },
    /** Runs one command; returns what the audit log keeps of it, never its text, read under the promotion's lock. */
    async command(v: Viewer, c: PromotionCommand) {
      const current = await store.get(c.id)
      if (!current) fail("NOT_FOUND", "Promotion not found")
      const checked = c.action === "save" ? c.content : c.action === "submit" ? current.content : null
      const usesBot = c.action === "retryDelivery" || (c.action === "schedule" && c.delivery === "bot")
      const [refs, pricing, botOn] = await Promise.all([
        checked && references(checked, current.eventId),
        // Another request the association sends in between is priced without its exams' courses, so in full.
        c.action === "submit" || c.action === "approve"
          ? store
              .list({ associationId: current.associationId, status: "submitted" })
              .then((others) => deps.credits.pricing([current, ...others].map((p) => p.content)))
          : null,
        usesBot && deps.bot.isOnNow(),
      ])
      return store.change(c.id, v.sub, async (p, r, readGroups, ledger) => {
        if (r.deletedAt || !sees(r, v)) fail("NOT_FOUND", "Promotion not found")
        if (p.revision !== c.revision) fail("CONFLICT", "The promotion changed, reload it")
        const from = p.status
        const mail = await apply(v, c, p, r, { refs, readGroups, pricing, ledger, botOn })
        const credits = p.transitions.at(-1)?.data?.credits
        const held = heldGroups(p)
        return {
          mail,
          result: {
            id: p.id,
            associationId: r.id,
            from,
            to: p.status,
            targets: p.content.targets.map((target) => target.kind),
            groups: idsOn("tg", held),
            whatsappGroups: idsOn("wa", held),
            // Charged by an approval, or what became of it on a rejection or withdrawal.
            credits:
              p.cost?.amount && p.status !== from && (p.status === "approved" || credits)
                ? { amount: p.cost.amount, period: p.cost.period, outcome: credits ?? ("charged" as const) }
                : null,
            // The bot's groups, where the command chose, retried, settled or cancelled them.
            deliveries:
              usesBot || c.action === "settleDelivery" || (c.action === "markPublished" && p.delivery === "bot")
                ? p.deliveries.map(({ telegramId, state }) => ({ telegramId, state }))
                : null,
          },
        }
      })
    },
    /** What `approve` and `schedule` would refuse, changing nothing. */
    async checkGroups(v: Viewer, input: { promotionId: string; groups: PromotionGroupChoice[]; at: string }) {
      requireReviewer(v)
      const p = await store.get(input.promotionId)
      if (!p) fail("NOT_FOUND", "Promotion not found")
      const groups = confirmedGroups(p.content.targets, input.groups)
      const conflicts = groupConflicts(await store.groups(groups, input.at, p.id), input.at)
      const on = (platform: GroupRef["platform"]) =>
        conflicts.flatMap(({ platform: where, id, ...conflict }) => (where === platform ? [{ id, conflict }] : []))
      return {
        conflicts: on("tg").map(({ id, conflict }) => ({ ...conflict, telegramId: id })),
        whatsappConflicts: on("wa").map(({ id, conflict }) => ({ ...conflict, whatsappId: id })),
      }
    },
    /** The groups a representative chooses among, or a reviewer correcting the choice: never a hidden one. */
    async searchTargetGroups(v: Viewer, { associationId, query }: { associationId: string; query: string }) {
      await requireRequester(v, associationId)
      return deps.groups.searchPublic(query)
    },
    /** When the 15-day rule leaves these groups free, at or after `at`; never which association holds them. */
    async firstFreeDate(v: Viewer, input: { associationId: string; groups: GroupRef[]; at: string }) {
      await requireRequester(v, input.associationId)
      const groups = uniqueGroups(input.groups)
      const directory = await deps.groups.read(groups)
      if (groups.some((group) => directory.get(groupKey(group))?.hide !== false))
        fail("BAD_REQUEST", "One of the groups is not available: choose another one")
      const rows = await store.groups(groups, input.at, null)
      const freeAt = (held: readonly GroupRow[]) =>
        new Date(
          nextFreeAt(
            held.map((row) => Date.parse(row.at)),
            Date.parse(input.at)
          )
        ).toISOString()
      return {
        at: freeAt(rows),
        groups: groups.map(({ platform, id }) => ({
          platform,
          id,
          freeAt: freeAt(rows.filter((row) => row.platform === platform && row.id === id)),
        })),
      }
    },
    async searchGroups(v: Viewer, query: string) {
      requireReviewer(v)
      return deps.groups.search(query)
    },
    searchExams: (query: string, courseCode?: number) => deps.exams.search(query, courseCode),
    /** What the bot answered to one attempt (see `deliverPromotions`). False: it no longer counts, and changed nothing. */
    recordDelivery({ promotionId, sendId }: ClaimedDelivery, outcome: DeliveryOutcome): Promise<boolean> {
      return store.change(promotionId, SYSTEM, async (p, r, _, ledger) => {
        const now = new Date().toISOString()
        const d = p.deliveries.find((row) => row.sendId === sendId)
        if (!d || !applyOutcome(d, outcome, now, p.status)) return { mail: [], result: false }
        return { mail: await afterDelivery(p, d, r, ledger, { actorSub: SYSTEM, at: now }), result: true }
      })
    },
    /** Closes the groups past their hour, and the attempts nobody waits for any more. */
    async expireDeliveries(id: string) {
      await store.change(id, SYSTEM, async (p) => {
        expireDeliveries(p, new Date().toISOString())
        return { mail: [], result: undefined }
      })
    },
    expiredDeliveries: store.expiredDeliveries,
    claimDelivery: store.claimDelivery,
    /** For "Da fare" and its counters (see `createHomeService`). */
    forHome: store.forHome,
    counts: store.counts,
  }

  /** A group was settled: that may complete the promotion, or correct one already published. */
  async function afterDelivery(
    p: StoredPromotion,
    d: StoredDelivery,
    r: Record,
    ledger: Ledger,
    by: { actorSub: string; actorName?: string; at: string }
  ): Promise<Mail[]> {
    if (p.status === "published") {
      await correctPublication(p, d, by.at, ledger)
      return []
    }
    return publishIfPosted(p, by) ? notify(p, r, { sub: by.actorSub }, "published", "") : []
  }

  /** Applies a command to `p`, already read under its lock, and returns the emails it causes. */
  async function apply(
    v: Viewer,
    c: PromotionCommand,
    p: StoredPromotion,
    r: Record,
    {
      refs,
      readGroups,
      pricing,
      ledger,
      botOn,
    }: {
      refs: References | null
      readGroups: ReadGroups
      pricing: Pricing | null
      ledger: Ledger
      /** The switch, read for the commands that need the bot. */
      botOn: boolean
    }
  ): Promise<Mail[]> {
    const member = represents(r, v.sub)
    const responsible = member?.role === "responsible"
    const at = new Date().toISOString()
    const by = { actorSub: v.sub, actorName: v.name, at }
    const move = (to: PromotionStatus, body = "", data: PromotionTransition["data"] = null) => {
      record(p, to, { ...by, body, data })
      return notify(p, r, v, to, body)
    }
    const requireMember = () => {
      if (!member) fail("FORBIDDEN", "Only the association's representatives can do this")
    }
    const requireActive = () => {
      if (r.status !== "active")
        fail("FORBIDDEN", "The association is not active: its representatives can only withdraw and comment")
    }
    // A reviewer still rejects, asks for changes and records what was already posted.
    const requireReactivated = () => {
      if (r.status !== "active") fail("CONFLICT", "Reactivate the association before approving")
    }
    const requireStatus = (statuses: PromotionStatus[], message: string) => {
      if (!statuses.includes(p.status)) fail("CONFLICT", message)
    }
    // Or a group with the message would look free under the 15-day rule, and the credits would come back.
    const requireNotStarted = () => {
      if (deliveryStarted(p))
        fail("CONFLICT", "The bot has already posted in a group, or may have: mark the promotion published instead")
    }
    /** `only`: the Telegram groups to check, of the ones confirmed. Each is locked anyway, always in the same order. */
    const requireFree = async (choices: PromotionGroupChoice[], when: string, only?: number[]) => {
      const groups = confirmedGroups(p.content.targets, choices)
      if (!groups.length) return
      const { rows: held, known } = await readGroups(groups, when)
      const rows = only ? held.filter((row) => row.platform === "tg" && only.includes(row.id)) : held
      // Only an approval chooses the groups: one the bot has left since does not stop a new date.
      const unknown = c.action === "approve" && groups.find((group) => !known.has(groupKey(group)))
      if (unknown) fail("BAD_REQUEST", unknown.platform === "tg" ? UNKNOWN_GROUP : UNKNOWN_WHATSAPP_GROUP)
      if (groupConflicts(rows, when).length) fail("CONFLICT", "A group already has a promotion within 15 days")
    }
    /** The association's credits, with the rules as they are under the lock; null with credits off. */
    const openBook = async () => {
      const book = await ledger.book()
      if (!book.rules.enabled) return null
      // Turned on since the prices were read: nothing may go through without its cost.
      if (!pricing) fail("CONFLICT", "The credit rules changed in the meantime")
      return { book, pricing: { ...pricing, rules: book.rules } }
    }
    const requireCredits = async () => {
      const credits = await openBook()
      if (!credits) return
      const balance = balanceOf(credits.book)
      const expected = expectedUsage(await ledger.submitted(), r, credits.pricing, balance.bonus)
      // The bonus the other requests leave, as they were sent first.
      const needs = bucketTotals(estimateCost(p, r, credits.pricing, balance.bonus - expected.bonus).breakdown)
      // A request the general credits don't pay for is never refused, however much the others are expected to use.
      if (needs.general > 0 && needs.general > balance.general - expected.general)
        fail("BAD_REQUEST", "Not enough credits for this request")
    }
    /** The final cost, from the confirmed groups and the reviewer's prices, taken from the association's credits. */
    const charge = async (
      approval: Extract<PromotionCommand, { action: "approve" }>,
      { book, pricing: priced }: NonNullable<Awaited<ReturnType<typeof openBook>>>
    ) => {
      const { targets, title } = p.content
      const otherPrices = new Map(approval.otherPrices.map(({ targetIndex, amount }) => [targetIndex, amount]))
      if ([...otherPrices.keys()].some((index) => targets[index]?.kind !== "other"))
        fail("BAD_REQUEST", 'Only "other" targets take a price')
      if (targets.some((target, index) => target.kind === "other" && !otherPrices.has(index)))
        fail("BAD_REQUEST", 'Give a price for every "other" target')
      const balance = balanceOf(book)
      const { estimate: amount, breakdown } = promotionCost(targets, {
        ...priced,
        courses: r.published?.courses ?? [],
        bonusBalance: balance.bonus,
        groupCount: (index) => approval.groups.filter((group) => group.targetIndex === index).length,
        otherPrices,
      })
      // The bonus pays only for what it covers.
      if (bucketTotals(breakdown).general > balance.general) fail("CONFLICT", "Not enough credits")
      const now = new Date()
      p.cost = { amount, period: ledgerPeriod(book, now), breakdown }
      await ledger.post(debitEntries(r.id, { id: p.id, title }, p.cost, { actorSub: v.sub, at: now }))
    }
    switch (c.action) {
      case "save":
        requireMember()
        requireActive()
        requireStatus(EDITABLE, "This promotion can no longer be changed")
        p.content = refs ? check(c.content, p.content.poster, refs) : c.content
        p.revision++
        p.updatedAt = at
        return []
      case "submit":
        requireMember()
        requireActive()
        if (!responsible) fail("FORBIDDEN", "Only a responsible can send a promotion to PoliNetwork")
        requireStatus(EDITABLE, "This promotion can no longer be sent")
        if (refs) p.content = check(p.content, p.content.poster, refs)
        if (Date.parse(p.content.desiredAt) < Date.now() + PROMOTION_MIN_NOTICE_DAYS * DAY_MS)
          fail("BAD_REQUEST", "Choose a desired date at least 3 days ahead")
        // Not when it is saved: a draft may be too long for now.
        if (!fitsTelegram(p.content)) fail("BAD_REQUEST", TOO_LONG)
        await requireCredits()
        p.submittedBySub = v.sub
        p.submittedByName = v.name
        return move("submitted")
      case "withdraw":
        requireMember()
        requireStatus(BEFORE_PUBLICATION, "This promotion can no longer be withdrawn")
        if (!responsible && !(p.status === "draft" && p.authorSub === v.sub))
          fail("FORBIDDEN", "Only a responsible can withdraw this promotion")
        requireNotStarted()
        p.deliveries = []
        return move("withdrawn", "", await releaseCredits(p, ledger, v.sub))
      case "comment":
        if (c.internal && !v.promotionReviewer) fail("FORBIDDEN", "Only reviewers can write internal notes")
        if (!member && !v.promotionReviewer)
          fail("FORBIDDEN", "Only the association's representatives and the reviewers can comment")
        record(p, null, { ...by, body: c.body, internal: c.internal })
        return c.internal ? [] : notify(p, r, v, null, c.body)
      case "requestChanges":
        requireReviewer(v)
        requireStatus(["submitted"], "The promotion is not waiting for a decision")
        return move("changes_requested", c.reason)
      case "approve": {
        requireReviewer(v)
        requireReactivated()
        requireStatus(["submitted"], "The promotion is not waiting for a decision")
        for (const choice of c.groups) {
          const target = p.content.targets[choice.targetIndex]
          if (!target) fail("BAD_REQUEST", "Confirm the groups of the promotion's own targets")
          if (isGroupTarget(target) && !confirmedGroup(choice)) fail("BAD_REQUEST", UNKNOWN_GROUP)
          if (choice.telegramId !== null && choice.whatsappId !== undefined)
            fail("BAD_REQUEST", "Confirm a Telegram group and a WhatsApp one separately")
        }
        // Each confirmed group is published to, and charged, once.
        const chosen = c.groups.flatMap((choice) => {
          const group = confirmedGroup(choice)
          return group ? [`${choice.targetIndex}:${groupKey(group)}`] : []
        })
        if (new Set(chosen).size !== chosen.length) fail("BAD_REQUEST", "Choose each group once for a target")
        if (p.content.targets.some((_, index) => !c.groups.some((choice) => choice.targetIndex === index)))
          fail("BAD_REQUEST", "Confirm at least one group or channel for each target")
        await requireFree(c.groups, effectiveAt(p))
        p.resolution = { groups: c.groups }
        // After the groups' locks: every transaction takes an association's credits last.
        const credits = await openBook()
        if (credits) await charge(c, credits)
        return move("approved")
      }
      case "reject":
        requireReviewer(v)
        requireStatus(["submitted", "approved", "scheduled"], "This promotion can no longer be rejected")
        requireNotStarted()
        p.deliveries = []
        return move("rejected", c.reason, await releaseCredits(p, ledger, v.sub))
      case "schedule":
        requireReviewer(v)
        requireReactivated()
        requireStatus(["approved", "scheduled"], "Approve the promotion before scheduling it")
        requireNotStarted()
        if (c.delivery === "bot") {
          if (!botOn) fail("CONFLICT", BOT_OFF)
          const refusal = botRefusal(p)
          if (refusal) fail("BAD_REQUEST", refusal)
        }
        if (Date.parse(c.at) < Date.now() - 60_000) fail("BAD_REQUEST", "Choose a time in the future")
        if (p.content.deadlineAt && Date.parse(c.at) > Date.parse(p.content.deadlineAt)) fail("BAD_REQUEST", DEADLINE)
        // At the very deadline no time is left for the bot, though someone may still post by hand.
        if (c.delivery === "bot" && p.content.deadlineAt && Date.parse(c.at) === Date.parse(p.content.deadlineAt))
          fail("BAD_REQUEST", DEADLINE)
        await requireFree(p.resolution?.groups ?? [], c.at)
        p.scheduledAt = c.at
        p.delivery = c.delivery ?? "manual"
        p.deliveries =
          p.delivery === "bot" ? botGroups(p).map((id) => pendingDelivery(id, c.at, p.content.deadlineAt, at)) : []
        return move("scheduled", "", { at: c.at })
      case "retryDelivery": {
        requireReviewer(v)
        requireReactivated()
        requireStatus(["scheduled"], "The promotion is not scheduled")
        const retried = p.deliveries.filter((d) => c.telegramIds.includes(d.telegramId))
        if (retried.length !== new Set(c.telegramIds).size || retried.some((d) => d.state !== "failed"))
          fail("CONFLICT", "Only a group the bot did not post in can be tried again")
        if (!botOn) fail("CONFLICT", BOT_OFF)
        if (p.content.deadlineAt && Date.parse(at) >= Date.parse(p.content.deadlineAt))
          fail("BAD_REQUEST", "The promotion's deadline has passed")
        await requireFree(p.resolution?.groups ?? [], at, c.telegramIds)
        for (const d of retried) retryDelivery(d, p.content.deadlineAt, at)
        // A page opened before must not settle or retry an attempt it did not see.
        p.revision++
        p.updatedAt = at
        return []
      }
      case "settleDelivery": {
        requireReviewer(v)
        const d = p.deliveries.find(({ telegramId }) => telegramId === c.telegramId)
        if (d?.state !== "unknown") fail("CONFLICT", "Only a group in doubt can be settled")
        settleDelivery(d, at, c.posted, c.url ?? null)
        p.revision++
        p.updatedAt = at
        return afterDelivery(p, d, r, ledger, by)
      }
      case "markPublished": {
        requireReviewer(v)
        requireStatus(["approved", "scheduled"], "Approve the promotion before marking it published")
        if (Date.parse(c.at) > Date.now() + 60_000) fail("BAD_REQUEST", "The publication time cannot be in the future")
        // The time is chosen to the minute, and the 15-day rule reads it: an earlier one is a mistake.
        const approvedAt = p.transitions.findLast((t) => t.to === "approved")?.at
        if (approvedAt && Date.parse(c.at) < Date.parse(approvedAt) - 60_000)
          fail("BAD_REQUEST", "The publication can't be before the approval")
        if (p.deliveries.some(inDoubt)) fail("CONFLICT", "The bot is still posting, or a group has to be checked first")
        const urls = new Map(c.links.map((link) => [link.resolutionIndex, link.url]))
        const left = new Set(c.notPosted)
        const groups = destinations(p)
        // Only what the bot was to post and did not: the rest is posted by hand, or the promotion is not published.
        if (
          [...left].some((index) => !groups[index]?.delivery || isPosted(groups[index]) || urls.has(index)) ||
          left.size === groups.length
        )
          fail("BAD_REQUEST", "Leave out only groups the bot did not post in, and not every destination")
        if (
          c.links.length !== urls.size ||
          [...urls.keys()].some((index) => !groups[index]) ||
          !groups.every((group, index) => urls.has(index) || left.has(index) || isPosted(group))
        )
          fail("BAD_REQUEST", "Give one link for each confirmed group")
        cancelPending(p, at)
        p.published = {
          at: c.at,
          links: groups.flatMap(({ targetIndex: _, delivery, ...group }, index) =>
            left.has(index) ? [] : [{ ...group, url: urls.get(index) ?? delivery?.link ?? null }]
          ),
        }
        return move("published", "", { at: c.at })
      }
    }
  }
}
