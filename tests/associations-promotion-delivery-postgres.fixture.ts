import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { SQL } from "bun"
import { drizzle } from "drizzle-orm/bun-sql"
import { migrate } from "drizzle-orm/bun-sql/migrator"
import type { PromotionCommand, PromotionContent } from "@/associations/contract"
import {
  type DeliveryOutcome,
  deliverPromotions,
  type PromotionDeliveryDependencies,
} from "@/associations/promotion-delivery"
import { readDirectoryGroups } from "@/associations/promotion-groups"
import { pgPromotionExams } from "@/associations/promotion-sources"
import { createPromotionService } from "@/associations/promotions"
import { createPromotionStore, movePromotionGroup } from "@/associations/promotions-pg"
import { createAssociationService, type Viewer } from "@/associations/service"
import { createAssociationStore } from "@/associations/store-pg"
import { schema } from "@/db/schema"
import type { PostPromotion } from "@/websocket/telegram"

const connection = {
  hostname: "127.0.0.1",
  port: Number(process.env.SEED_TEST_DB_PORT),
  username: "seed_test",
  password: "seed_test",
}
const admin = new SQL({ ...connection, database: "postgres" })
const name = `promotion_delivery_test_${process.pid}`
const checked: string[] = []
const MINUTE = 60_000
const DAY = 86_400_000
let created = false
let client: SQL | undefined
try {
  await admin.unsafe(`CREATE DATABASE ${name}`)
  created = true
  const sql = new SQL({ ...connection, database: name })
  client = sql
  const db = drizzle({ client, schema })
  await migrate(db, { migrationsFolder: "./drizzle" })
  await sql`INSERT INTO tg_groups (telegram_id, title) SELECT n, 'Group ' || n FROM generate_series(1, 400) n`
  await sql`INSERT INTO wa_groups (title) SELECT 'WhatsApp ' || n FROM generate_series(1, 5) n`

  const registry = createAssociationStore(db)
  const portal = createAssociationService(registry, "https://admin.example.org")
  const staff: Viewer = { sub: "staff", name: "Staff", operator: true }
  const owner: Viewer = { sub: "owner", name: "Owner", email: "owner@example.org", operator: false }
  const reviewer: Viewer = { sub: "reviewer", name: "Reviewer", operator: false, promotionReviewer: true }
  const bot = { on: true }
  const promotions = createPromotionService({
    store: createPromotionStore(db),
    registry,
    event: async () => null,
    catalogue: async () => [],
    exams: pgPromotionExams(db, () => 2999),
    groups: { search: async () => [], searchPublic: async () => [], read: (groups) => readDirectoryGroups(db, groups) },
    credits: { pricing: async () => null, bonusBalances: async () => new Map() },
    bot: { isOn: () => bot.on, isOnNow: async () => bot.on },
    isUpload: () => false,
    dashboardUrl: "https://admin.example.org",
  })
  const change = async (id: string, action: object) =>
    portal.command(staff, {
      id,
      revision: (await registry.get(id))!.revision,
      commandId: randomUUID(),
      ...action,
    } as never)
  async function association(name: string) {
    const { id } = await portal.create(owner, {
      profile: {
        name,
        acronym: "",
        descriptionIt: "IT",
        descriptionEn: "EN",
        email: "",
        logo: null,
        links: [],
        courses: [],
        crossProgramme: false,
        campuses: [],
        contacts: [],
      },
      explanation: "I represent it",
      submit: true,
      commandId: randomUUID(),
    })
    const r = (await registry.get(id))!
    await change(id, { action: "review", requestId: r.requests[0].id, decision: "approve", reason: "Verified" })
    return id
  }
  const command = async (v: Viewer, id: string, action: object) =>
    promotions.command(v, {
      ...action,
      id,
      revision: (await promotions.get(reviewer, id)).revision,
    } as PromotionCommand)
  const content: PromotionContent = {
    title: "Serata",
    text: "Vieni",
    link: "https://example.org/serata",
    poster: null,
    targets: [{ kind: "levelGeneral", level: "bachelor" }],
    desiredAt: new Date(Date.now() + 10 * DAY).toISOString(),
    deadlineAt: null,
    noteForReviewers: "",
  }
  /** Approved for these groups. */
  async function approved(associationId: string, groups: number[], whatsapp: number[] = [], newId = randomUUID()) {
    const { id } = await promotions.create(owner, { id: newId, associationId, content })
    await command(owner, id, { action: "submit" })
    await command(reviewer, id, {
      action: "approve",
      groups: [
        ...groups.map((telegramId) => ({ targetIndex: 0, telegramId, title: `Group ${telegramId}` })),
        ...whatsapp.map((whatsappId) => ({
          targetIndex: 0,
          telegramId: null,
          whatsappId,
          title: `WhatsApp ${whatsappId}`,
        })),
      ],
    })
    return id
  }
  async function scheduled(associationId: string, groups: number[], whatsapp: number[] = [], at = new Date()) {
    const id = await approved(associationId, groups, whatsapp)
    await command(reviewer, id, { action: "schedule", at: at.toISOString(), delivery: "bot" })
    return id
  }
  let nextGroup = 1
  const groups = (count: number) => Array.from({ length: count }, () => nextGroup++)

  /** The fake bot: no message leaves this process. */
  const asked: PostPromotion[] = []
  const answers = new Map<number, DeliveryOutcome>()
  const wait = { onAsk: async (_data: PostPromotion) => {} }
  const deps: PromotionDeliveryDependencies = {
    isOnNow: async () => bot.on,
    bot: {
      async postPromotion(data) {
        asked.push(data)
        await wait.onAsk(data)
        return (
          answers.get(data.chatId) ?? {
            status: "sent",
            messageId: asked.length,
            link: `https://t.me/c/1/${asked.length}`,
          }
        )
      },
    },
    log: { error: (...args: unknown[]) => console.error(...args), warn: () => {} } as never,
    expired: promotions.expiredDeliveries,
    expire: promotions.expireDeliveries,
    claim: promotions.claimDelivery,
    record: promotions.recordDelivery,
  }
  const run = () => deliverPromotions(deps)
  const reset = () => {
    asked.length = 0
    answers.clear()
    wait.onAsk = async () => {}
  }
  const seen = (id: string) => promotions.get(reviewer, id)
  const states = async (id: string) => (await seen(id)).deliveries.map((d) => d.reason ?? d.state)
  /** As if `ms` had passed since it was planned and asked. */
  const age = (id: string, ms: number) =>
    sql`UPDATE web_association_promotion_delivery SET not_after = not_after - ${ms} * interval '1 millisecond',
      asked_at = asked_at - ${ms} * interval '1 millisecond' WHERE promotion_id = ${id}`

  const alfa = await association("Alfa")
  const beta = await association("Beta")

  // Overlapping runs, as of two processes: a group is asked for once, and every group is.
  const all: number[] = []
  const ids: string[] = []
  for (let i = 0; i < 6; i++) {
    const mine = groups(8)
    all.push(...mine)
    ids.push(await scheduled(i % 2 ? alfa : beta, mine))
  }
  wait.onAsk = () => Bun.sleep(1)
  await Promise.all(Array.from({ length: 6 }, run))
  // A claim skips what another run holds: whatever they all skipped waits for the next minute.
  await run()
  assert.deepEqual(
    asked.map((a) => a.chatId).toSorted((a, b) => a - b),
    all
  )
  assert.equal(new Set(asked.map((a) => a.sendId)).size, all.length)
  for (const id of ids) assert.equal((await seen(id)).status, "published")
  checked.push("overlapping runs post once per group")

  // Many claims of one group at the same moment, each round: exactly one gets it.
  for (let round = 0; round < 10; round++) {
    const id = await scheduled(alfa, groups(1))
    const claims = await Promise.all(
      Array.from({ length: 8 }, () => promotions.claimDelivery(new Date(), randomUUID()))
    )
    assert.equal(claims.filter(Boolean).length, 1)
    await promotions.recordDelivery(claims.find(Boolean)!, { status: "sent", messageId: 1, link: null })
    assert.equal((await seen(id)).status, "published")
  }
  checked.push("concurrent claims")

  // The process dies after the claim: never asked again, a reviewer says what happened.
  reset()
  const crashed = await scheduled(alfa, groups(1))
  assert.ok(await promotions.claimDelivery(new Date(), randomUUID()))
  await run()
  assert.deepEqual(await states(crashed), ["sending"])
  await age(crashed, 3 * MINUTE)
  await Promise.all([run(), run()])
  assert.deepEqual(await states(crashed), ["no_answer"])
  await run()
  assert.equal(asked.length, 0)
  assert.equal((await promotions.counts(new Date())).promotionsToCheck, 1)
  await command(reviewer, crashed, { action: "settleDelivery", telegramId: nextGroup - 1, posted: false })
  await command(reviewer, crashed, { action: "retryDelivery", telegramIds: [nextGroup - 1] })
  await run()
  assert.equal(asked.length, 1)
  assert.equal((await seen(crashed)).status, "published")
  assert.equal((await promotions.counts(new Date())).promotionsToCheck, 0)
  checked.push("a crash after the claim")

  // Off: nothing is chosen, claimed or asked. Between one group and the next too.
  reset()
  const halted = await scheduled(alfa, groups(3))
  wait.onAsk = async () => {
    bot.on = false
  }
  await run()
  await run()
  assert.equal(asked.length, 1)
  assert.deepEqual((await states(halted)).toSorted(), ["pending", "pending", "sent"])
  await assert.rejects(scheduled(beta, groups(1)), /turned off/)
  await age(halted, 61 * MINUTE)
  await run()
  assert.deepEqual((await states(halted)).toSorted(), ["late", "late", "sent"])
  assert.equal(asked.length, 1)
  bot.on = true
  checked.push("the switch between groups")

  // One group refused: the others go on, it is retried alone, and the WhatsApp part waits for the reviewer.
  reset()
  const mixedGroups = groups(3)
  const mixed = await scheduled(beta, mixedGroups, [1])
  answers.set(mixedGroups[1], { status: "refused", reason: "no_rights", retryable: false })
  await run()
  assert.deepEqual(await states(mixed), ["sent", "no_rights", "sent"])
  answers.clear()
  await command(reviewer, mixed, { action: "retryDelivery", telegramIds: [mixedGroups[1]] })
  await run()
  assert.deepEqual(
    asked.map((a) => a.chatId).toSorted((a, b) => a - b),
    [mixedGroups[0], mixedGroups[1], mixedGroups[1], mixedGroups[2]]
  )
  assert.equal((await seen(mixed)).status, "scheduled")
  await command(reviewer, mixed, {
    action: "markPublished",
    at: new Date().toISOString(),
    links: [{ resolutionIndex: 3, url: null }],
  })
  const links = (await seen(mixed)).published?.links ?? []
  assert.deepEqual(
    links.map((l) => [l.telegramId, !!l.url]),
    [...mixedGroups.map((id) => [id, true]), [null, false]]
  )
  checked.push("a refused group and a mixed promotion")

  // Rejecting, withdrawing or rescheduling at the moment of the claim: either nothing is posted, or it is refused.
  for (let round = 0; round < 24; round++) {
    reset()
    const id = await scheduled(alfa, groups(2))
    const { revision } = await seen(id)
    const at = new Date(Date.now() + DAY).toISOString()
    const [who, action] = [
      [reviewer, { action: "reject", reason: "No" }],
      [owner, { action: "withdraw" }],
      [reviewer, { action: "schedule", at, delivery: "bot" }],
    ][round % 3] as [Viewer, object]
    const [closing] = await Promise.allSettled([
      Bun.sleep(round % 8).then(() => promotions.command(who, { ...action, id, revision } as PromotionCommand)),
      run(),
    ])
    if (closing.status === "fulfilled") {
      assert.equal(asked.length, 0)
      if (round % 3 === 2) await command(reviewer, id, { action: "reject", reason: "No" })
    } else {
      assert.match(String(closing.reason), /already posted|no longer|reload|before scheduling/)
      await run()
      assert.equal(asked.length, 2)
      assert.equal((await seen(id)).status, "published")
    }
  }
  checked.push("closing against the job")

  // The group becomes a supergroup while the bot is asked, and before: its row and its booking follow, the answer counts.
  reset()
  const [moving, waiting] = groups(2)
  const migrated = await scheduled(alfa, [moving, waiting])
  const toSupergroup = (from: number) =>
    db.transaction(async (tx) => {
      await movePromotionGroup(tx, from, -from)
      await tx.execute(`DELETE FROM tg_groups WHERE telegram_id = ${from}`)
      await tx.execute(`INSERT INTO tg_groups (telegram_id, title) VALUES (${-from}, 'Supergroup')`)
    })
  wait.onAsk = async ({ chatId }) => {
    if (chatId !== moving) return
    await toSupergroup(moving)
    await toSupergroup(waiting)
  }
  await run()
  assert.deepEqual(
    asked.map((a) => a.chatId),
    [moving, -waiting]
  )
  const followed = await seen(migrated)
  assert.equal(followed.status, "published")
  assert.deepEqual(followed.published?.links.map((l) => l.telegramId).toSorted(), [-moving, -waiting].toSorted())
  const booked = await sql`SELECT telegram_id FROM web_association_promotion_group WHERE promotion_id = ${migrated}`
  assert.deepEqual(
    booked.map((r: { telegram_id: string }) => Number(r.telegram_id)).toSorted(),
    [-moving, -waiting].toSorted()
  )
  checked.push("a supergroup move")

  // Archived while the bot posts the first of three: what was posted is published with its link, the rest is freed.
  reset()
  const halfway = groups(3)
  const gamma = await association("Gamma")
  const archived = await scheduled(gamma, halfway)
  const untouched = await scheduled(gamma, groups(1), [], new Date(Date.now() + DAY))
  wait.onAsk = () => change(gamma, { action: "status", status: "archived", hide: true, reason: "Closed" }) as never
  await run()
  await run()
  assert.equal(asked.length, 1)
  const kept = await seen(archived)
  assert.equal(kept.status, "published")
  assert.deepEqual(
    kept.published?.links.map((l) => [l.telegramId, l.url]),
    [[halfway[0], "https://t.me/c/1/1"]]
  )
  const held = await sql`SELECT telegram_id FROM web_association_promotion_group WHERE promotion_id = ${archived}`
  assert.deepEqual(
    held.map((r: { telegram_id: string }) => Number(r.telegram_id)),
    [halfway[0]]
  )
  assert.equal((await seen(untouched)).status, "withdrawn")
  checked.push("an association archived halfway")

  // Deleted while a group is in doubt: the job still closes it, and nothing more is posted.
  reset()
  const delta = await association("Delta")
  const doomed = await scheduled(delta, groups(2))
  answers.set(nextGroup - 2, { status: "unknown" })
  wait.onAsk = async () => {
    bot.on = false
  }
  await run()
  bot.on = true
  await change(delta, { action: "delete", reason: "Closed" })
  await run()
  assert.equal(asked.length, 1)
  const rows = await sql`SELECT d.state, d.reason, p.status FROM web_association_promotion_delivery d
    JOIN web_association_promotion p ON p.id = d.promotion_id WHERE p.id = ${doomed} ORDER BY d.telegram_id`
  assert.deepEqual(
    rows.map((r: { state: string; reason: string; status: string }) => [r.status, r.state, r.reason]),
    [
      ["published", "unknown", "no_answer"],
      ["published", "failed", "cancelled"],
    ]
  )
  assert.equal((await promotions.counts(new Date())).promotionsToCheck, 1)
  checked.push("an association deleted halfway")

  // One association archived with several promotions the bot had begun, while another is approved for the same groups in
  // the other order: they wait for each other, and never deadlock.
  for (let round = 0; round < 12; round++) {
    reset()
    const [low, high] = groups(2)
    const ending = await association(`Ending ${round}`)
    // By ID, the order in which they are withdrawn: the higher group first.
    const [first, second] = [randomUUID(), randomUUID()].toSorted()
    await approved(ending, [high], [], first)
    await approved(ending, [low], [], second)
    for (const id of [first, second])
      await command(reviewer, id, { action: "schedule", at: new Date().toISOString(), delivery: "bot" })
    await run()
    // Both are posted: as if a group more had been left.
    await sql`UPDATE web_association_promotion SET status = 'scheduled', published = NULL WHERE id IN (${first}, ${second})`
    const { id: rival } = await promotions.create(owner, { id: randomUUID(), associationId: beta, content })
    await command(owner, rival, { action: "submit" })
    const { revision } = await seen(rival)
    const [ended, refusedApproval] = await Promise.allSettled([
      change(ending, { action: "status", status: "archived", hide: true, reason: "Closed" }),
      promotions.command(reviewer, {
        action: "approve",
        id: rival,
        revision,
        groups: [low, high].map((telegramId) => ({ targetIndex: 0, telegramId, title: `Group ${telegramId}` })),
        otherPrices: [],
      }),
    ])
    assert.equal(ended.status, "fulfilled", String(ended.status === "rejected" && ended.reason))
    assert.match(String(refusedApproval.status === "rejected" && refusedApproval.reason), /within 15 days/)
    for (const id of [first, second]) assert.equal((await seen(id)).status, "published")
  }
  checked.push("archiving against an approval of the same groups")

  // Two chats of one promotion become the same supergroup: the bot posted in one, which is now the only destination.
  reset()
  const [old, merged] = groups(2)
  const joined = await scheduled(alfa, [old, merged])
  answers.set(old, { status: "refused", reason: "not_in_group", retryable: false })
  await run()
  assert.equal((await seen(joined)).status, "scheduled")
  await db.transaction((tx) => movePromotionGroup(tx, old, merged))
  const complete = await seen(joined)
  assert.equal(complete.status, "published")
  assert.deepEqual(
    complete.deliveries.map((d) => [d.telegramId, d.state]),
    [[merged, "sent"]]
  )
  assert.equal(complete.transitions.at(-1)?.to, "published")
  checked.push("a move that completes a promotion")

  // A late post moves its booking too, while the promotion waits for its other destination.
  reset()
  const [delayed] = groups(1)
  const waitingByHand = await scheduled(alfa, [delayed], [2])
  await sql`UPDATE web_association_promotion_delivery SET post_at = post_at - interval '50 minutes' WHERE promotion_id = ${waitingByHand}`
  await sql`UPDATE web_association_promotion_group SET at = at - interval '50 minutes' WHERE promotion_id = ${waitingByHand}`
  await run()
  const [late] = await sql`SELECT g.at = d.asked_at AS moved FROM web_association_promotion_group g
    JOIN web_association_promotion_delivery d USING (promotion_id, telegram_id) WHERE g.promotion_id = ${waitingByHand}`
  assert.equal((await seen(waitingByHand)).status, "scheduled")
  assert.equal(late.moved, true)
  checked.push("the booking of a late post")

  // Published without a group, which later becomes a supergroup: its row follows although it has no booking.
  reset()
  const [there, leftOut] = groups(2)
  const partial = await scheduled(alfa, [there, leftOut])
  answers.set(leftOut, { status: "refused", reason: "not_in_group", retryable: false })
  await run()
  await command(reviewer, partial, {
    action: "markPublished",
    at: new Date().toISOString(),
    links: [],
    notPosted: [1],
  })
  await toSupergroup(leftOut)
  assert.deepEqual((await seen(partial)).posts.map((d) => [d.telegramId, d.posted]).toSorted(), [
    [-leftOut, false],
    [there, true],
  ])
  checked.push("a supergroup move of a group left out")

  // The lists read while the job publishes: never still scheduled with its only group posted.
  reset()
  const listed: string[] = []
  for (let i = 0; i < 20; i++) listed.push(await scheduled(alfa, groups(1)))
  let running = true
  const reading = async () => {
    while (running)
      for (const p of await promotions.list(reviewer, alfa))
        if (listed.includes(p.id)) assert.equal(p.status === "published", p.deliveries[0].state === "sent")
  }
  const readers = Promise.all(Array.from({ length: 4 }, reading))
  await run().finally(() => {
    running = false
  })
  await readers
  checked.push("lists read while the job publishes")

  console.log(JSON.stringify({ checked }))
} finally {
  await client?.close()
  if (created) await admin.unsafe(`DROP DATABASE ${name} WITH (FORCE)`)
  await admin.close()
}
