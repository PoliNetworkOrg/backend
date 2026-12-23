import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { SQL } from "bun"
import { drizzle } from "drizzle-orm/bun-sql"
import { migrate } from "drizzle-orm/bun-sql/migrator"
import type { PromotionCommand, PromotionContent } from "@/associations/contract"
import { applyAssociationMerge } from "@/associations/merge"
import { knownGroups, pgPromotionExams } from "@/associations/promotion-sources"
import { createPromotionService } from "@/associations/promotions"
import { createPromotionStore, movePromotionGroup } from "@/associations/promotions-pg"
import { createAssociationService, type Mail, type Viewer } from "@/associations/service"
import { createAssociationStore } from "@/associations/store-pg"
import { schema } from "@/db/schema"

const connection = {
  hostname: "127.0.0.1",
  port: Number(process.env.SEED_TEST_DB_PORT),
  username: "seed_test",
  password: "seed_test",
}
const admin = new SQL({ ...connection, database: "postgres" })
const name = `association_promotions_test_${process.pid}`
const checked: string[] = []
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
  const registry = createAssociationStore(db)
  const portal = createAssociationService(registry, "https://admin.example.org")
  const staff: Viewer = { sub: "staff", name: "Staff", operator: true }
  const owner: Viewer = { sub: "owner", name: "Owner", email: "owner@example.org", operator: false }
  const colleague: Viewer = { sub: "colleague", name: "Colleague", operator: false }
  const reviewer: Viewer = { sub: "reviewer", name: "Reviewer", operator: false, promotionReviewer: true }

  const year = 2998
  await sql`INSERT INTO polimi_exams (academic_year, exam_code, name_it, name_en) VALUES
    (${year}, '088983', 'Fondamenti di informatica', 'Computer science'),
    (${year}, '081360', 'Analisi 100%', 'Calculus'), (${year - 1}, '000001', 'Informatica vecchia', 'Old')`
  // The next year's exams are not loaded yet: the last ones before it are used, never older ones.
  const exams = pgPromotionExams(db, () => year + 1)
  const codes = async (query: string) => (await exams.search(query)).map((e) => e.examCode)
  assert.deepEqual(await codes("INFORMATICA"), ["088983"])
  assert.deepEqual(await codes("calc"), ["081360"])
  assert.deepEqual(await codes("0889"), ["088983"])
  // Wildcards are read as written.
  assert.deepEqual(await codes("0%"), ["081360"])
  assert.deepEqual(await codes("0_"), [])
  assert.deepEqual(await exams.search("informatica", 531), [])
  assert.deepEqual(await exams.known(["088983", "000001"]), new Set(["088983"]))
  checked.push("exams of the last loaded year")
  assert.deepEqual(await pgPromotionExams(db, () => year - 1).known(["088983", "000001"]), new Set(["000001"]))

  await sql`INSERT INTO tg_groups (telegram_id, title) SELECT n, 'Group ' || n FROM generate_series(1, 400) n`
  assert.deepEqual(await knownGroups(db, [1, -5]), new Set([1]))
  checked.push("known groups")

  const promotions = createPromotionService({
    store: createPromotionStore(db),
    registry,
    event: async () => null,
    catalogue: async () => [],
    exams,
    groups: { search: async () => [] },
    credits: { pricing: async () => null, bonusBalances: async () => new Map() },
    isUpload: () => false,
    dashboardUrl: "https://admin.example.org",
  })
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
    await portal.command(staff, {
      id,
      revision: r.revision,
      commandId: randomUUID(),
      action: "review",
      requestId: r.requests[0].id,
      decision: "approve",
      reason: "Verified",
    })
    await registry.change(id, (state) => {
      state.members.push({ sub: colleague.sub, name: colleague.name, role: "collaborator", active: true })
    })
    return id
  }
  const inDays = (days: number) => new Date(Date.now() + days * DAY).toISOString()
  const content = (patch: Partial<PromotionContent> = {}): PromotionContent => ({
    title: "Serata",
    text: "Vieni",
    link: null,
    poster: null,
    targets: [{ kind: "levelGeneral", level: "bachelor" }],
    desiredAt: inDays(10),
    deadlineAt: null,
    noteForReviewers: "",
    ...patch,
  })
  const command = async (v: Viewer, id: string, action: object) =>
    promotions.command(v, {
      ...action,
      id,
      revision: (await promotions.get(reviewer, id)).revision,
    } as PromotionCommand)
  const submitted = async (associationId: string, patch: Partial<PromotionContent> = {}) => {
    const { id } = await promotions.create(colleague, { id: randomUUID(), associationId, content: content(patch) })
    await command(owner, id, { action: "submit" })
    return id
  }
  const group = (telegramId: number) => [{ targetIndex: 0, telegramId, title: `Group ${telegramId}` }]
  const approve = (id: string, telegramId: number) =>
    command(reviewer, id, { action: "approve", groups: group(telegramId) })
  const held = async (id: string) =>
    (await sql`SELECT telegram_id FROM web_association_promotion_group WHERE promotion_id = ${id}`).map(
      (row: { telegram_id: string }) => Number(row.telegram_id)
    )

  const alfa = await association("Alfa")
  const beta = await association("Beta")

  const id = randomUUID()
  const body = content()
  assert.deepEqual(await promotions.create(colleague, { id, associationId: alfa, content: body }), {
    id,
    replayed: false,
  })
  assert.deepEqual(await promotions.create(colleague, { id, associationId: alfa, content: body }), {
    id,
    replayed: true,
  })
  await assert.rejects(
    promotions.create(colleague, { id, associationId: alfa, content: { ...body, title: "Altro" } }),
    /already saved/
  )
  await assert.rejects(promotions.create(owner, { id, associationId: alfa, content: body }), /already in use/)
  await promotions.command(reviewer, { id, revision: 0, action: "comment", body: "Nota", internal: true })
  assert.deepEqual(
    [(await promotions.get(owner, id)).revision, (await promotions.get(reviewer, id)).transitions.length],
    [0, 2]
  )
  assert.equal((await promotions.get(owner, id)).transitions.length, 1)
  checked.push("create and replay")

  await command(owner, id, { action: "submit" })
  await approve(id, 1)
  const queued: { mail: Mail }[] = await sql`SELECT mail FROM web_association_mail WHERE mail ? 'promotion'`
  assert.deepEqual(queued.map(({ mail }) => `${mail.recipient?.sub} ${mail.promotion?.status} ${mail.to}`).toSorted(), [
    "colleague approved ",
    "colleague submitted ",
    "owner approved ",
  ])
  assert.ok(!JSON.stringify(queued).includes(body.text))
  checked.push("notices queued with the decision")

  // Two reviewers approve two promotions for the same group at once, many times: exactly one succeeds each time.
  for (let round = 0; round < 8; round++) {
    const telegramId = 100 + round
    const pair = [await submitted(alfa), await submitted(beta, { desiredAt: inDays(24) })]
    const results = await Promise.allSettled(pair.map((candidate) => approve(candidate, telegramId)))
    assert.deepEqual(results.map((r) => r.status).toSorted(), ["fulfilled", "rejected"])
    const refused = results.findIndex((r) => r.status === "rejected")
    assert.match(String((results[refused] as PromiseRejectedResult).reason), /within 15 days/)
    assert.deepEqual([await held(pair[1 - refused]), await held(pair[refused])], [[telegramId], []])
    const { conflicts } = await promotions.checkGroups(reviewer, {
      promotionId: pair[refused],
      groups: group(telegramId),
      at: inDays(refused ? 24 : 10),
    })
    assert.deepEqual(
      conflicts.map((c) => [c.promotionId, c.title, c.associationName]),
      [[pair[1 - refused], `Group ${telegramId}`, refused ? "Alfa" : "Beta"]]
    )
  }
  checked.push("concurrent approvals")

  // A group becomes a supergroup while a reviewer approves there: the booking follows it, or the approval is refused.
  const toSupergroup = (from: number, to: number, pause = async () => {}) =>
    db.transaction(async (tx) => {
      await movePromotionGroup(tx, from, to)
      await tx.execute(`DELETE FROM tg_groups WHERE telegram_id = ${from}`)
      await tx.execute(`INSERT INTO tg_groups (telegram_id, title) VALUES (${to}, 'Supergroup')`)
      await pause()
    })
  const waiting = await submitted(alfa)
  let late: Promise<unknown> | undefined
  await toSupergroup(150, -150, async () => {
    late = assert.rejects(approve(waiting, 150), /Choose a Telegram group the bot knows/)
    await Bun.sleep(200)
  })
  await late
  assert.equal((await promotions.get(reviewer, waiting)).status, "submitted")
  // The other order: the approval stops at its notices with the group already locked, and the migration waits for it.
  const lockWaits = async (count: number) => {
    for (let i = 0; i < 500; i++) {
      const [{ waiting }] = await sql`SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`
      if (waiting === count) return
      await Bun.sleep(20)
    }
    assert.fail(`${count} sessions never waited for a lock`)
  }
  const early = await submitted(alfa)
  const ordered = await db.transaction(async (tx) => {
    await tx.execute("LOCK TABLE web_association_mail IN SHARE MODE")
    const approval = approve(early, 160)
    await lockWaits(1)
    const migration = toSupergroup(160, -160)
    await lockWaits(2)
    return { settled: Promise.all([approval, migration]) }
  })
  await ordered.settled
  assert.deepEqual(await held(early), [-160])
  for (let round = 1; round <= 8; round++) {
    const candidate = await submitted(alfa)
    const [approval, migration] = await Promise.allSettled([
      approve(candidate, 150 + round),
      toSupergroup(150 + round, -150 - round),
    ])
    assert.equal(migration.status, "fulfilled")
    assert.deepEqual(await held(candidate), approval.status === "fulfilled" ? [-150 - round] : [])
  }
  checked.push("approvals while the group migrates")

  // Fifteen days later is free; scheduling moves the booking, and a rejection frees it.
  const base = Date.now() + 10 * DAY
  const at = (days: number) => new Date(base + days * DAY).toISOString()
  const first = await submitted(alfa, { desiredAt: at(0) })
  const second = await submitted(beta, { desiredAt: at(15) })
  await approve(first, 200)
  await approve(second, 200)
  await assert.rejects(command(reviewer, first, { action: "schedule", at: at(1) }), /within 15 days/)
  await command(reviewer, second, { action: "schedule", at: at(16) })
  await command(reviewer, first, { action: "schedule", at: at(1) })
  await command(reviewer, second, { action: "reject", reason: "No" })
  assert.deepEqual([await held(first), await held(second)], [[200], []])
  checked.push("the 15-day rule and its bookings")

  const now = new Date()
  const forHome = async (ids: string[]) => (await promotions.forHome(ids, now)).map((p) => p.id)
  const soon = await submitted(alfa, { desiredAt: inDays(4) })
  await approve(soon, 300)
  await command(reviewer, soon, { action: "schedule", at: inDays(5) })
  const draft = (await promotions.create(owner, { id: randomUUID(), associationId: alfa, content: content() })).id
  const posted = await submitted(alfa)
  await approve(posted, 301)
  await command(reviewer, posted, {
    action: "markPublished",
    at: new Date().toISOString(),
    links: [{ resolutionIndex: 0, url: null }],
  })
  const old = await submitted(alfa)
  await approve(old, 302)
  await command(reviewer, old, { action: "markPublished", at: inDays(0), links: [{ resolutionIndex: 0, url: null }] })
  await sql`UPDATE web_association_promotion SET published = jsonb_set(published, '{at}', to_jsonb(${inDays(-8)}::text)) WHERE id = ${old}`
  assert.deepEqual((await forHome([alfa])).toSorted(), [soon, draft, posted].toSorted())
  assert.deepEqual(await forHome([]), [])
  const count = async (status: "submitted" | "approved") => (await promotions.queue(reviewer, { status })).length
  assert.deepEqual(await promotions.counts(new Date(Date.now() + 6 * DAY)), {
    promotions: await count("submitted"),
    promotionsToSchedule: await count("approved"),
    promotionsOverdue: 1,
  })
  checked.push("home and counters")

  // The history is written once.
  for (const statement of [
    `UPDATE web_association_promotion_transition SET body = 'x'`,
    `UPDATE web_association_promotion_transition SET actor_sub = 'someone'`,
    `DELETE FROM web_association_promotion_transition`,
    `TRUNCATE web_association_promotion_transition`,
    `TRUNCATE web_association_registry CASCADE`,
  ])
    await assert.rejects(sql.unsafe(statement), /append-only/, statement)
  checked.push("append-only history")

  // An account merge: what the old account wrote is the surviving one's.
  await db.transaction(async (tx) => {
    await tx.execute(
      `INSERT INTO common_merged_subjects (sub, into_sub, merged_at) VALUES ('colleague', 'survivor', now())`
    )
    await applyAssociationMerge(tx as never, { from: colleague.sub, into: "survivor" } as never)
  })
  const survivor: Viewer = { ...colleague, sub: "survivor" }
  const [left] = await sql`SELECT (SELECT count(*) FROM web_association_promotion
      WHERE 'colleague' IN (author_sub, submitted_by_sub))::int AS promotions,
    (SELECT count(*) FROM web_association_promotion_transition WHERE actor_sub = 'colleague')::int AS transitions`
  assert.deepEqual({ ...left }, { promotions: 0, transitions: 0 })
  await assert.rejects(
    promotions.create(colleague, { id: randomUUID(), associationId: alfa, content: content() }),
    /merged/
  )
  await promotions.create(survivor, { id: randomUUID(), associationId: alfa, content: content() })
  checked.push("account merge")

  // Archiving withdraws what is open and frees its groups; what was published or decided stays.
  const gamma = await association("Gamma")
  await registry.change(gamma, (r) => {
    r.members.push({ sub: survivor.sub, name: survivor.name, role: "collaborator", active: true })
  })
  const open = (await promotions.create(survivor, { id: randomUUID(), associationId: gamma, content: content() })).id
  await command(owner, open, { action: "submit" })
  await approve(open, 400)
  const change = async (id: string, action: object) =>
    portal.command(staff, {
      id,
      revision: (await registry.get(id))!.revision,
      commandId: randomUUID(),
      ...action,
    } as never)
  await change(gamma, { action: "status", status: "suspended", hide: false, reason: "Check" })
  assert.equal((await promotions.get(reviewer, open)).status, "approved")
  await change(gamma, { action: "status", status: "archived", hide: true, reason: "Closed" })
  const withdrawn = await promotions.get(reviewer, open)
  assert.equal(withdrawn.status, "withdrawn")
  assert.deepEqual(
    withdrawn.transitions.at(-1) && {
      from: withdrawn.transitions.at(-1)!.from,
      actorName: withdrawn.transitions.at(-1)!.actorName,
      body: withdrawn.transitions.at(-1)!.body,
    },
    { from: "approved", actorName: "PoliNetwork", body: "Associazione archiviata" }
  )
  assert.deepEqual(await held(open), [])
  await change(gamma, { action: "status", status: "active", hide: false, reason: "Back" })
  assert.equal((await promotions.get(reviewer, open)).status, "withdrawn")
  checked.push("archiving")

  // A merge of associations moves its promotions, as they are.
  const before = await promotions.list(reviewer, alfa)
  const already = (await promotions.list(reviewer, beta)).length
  const notices = async (associationId: string): Promise<string[]> =>
    (
      await sql`SELECT id FROM web_association_mail
        WHERE mail ? 'promotion' AND mail #>> '{recipient,associationId}' = ${associationId}`
    )
      .map((row: { id: string }) => row.id)
      .toSorted()
  const [alfaNotices, betaNotices] = [await notices(alfa), await notices(beta)]
  const [closed] = alfaNotices
  assert.ok(closed && alfaNotices.length > 1)
  await sql`UPDATE web_association_mail SET sent_at = now(), state = 'delivered' WHERE id = ${closed}`
  await change(alfa, { action: "merge", destinationId: beta, reason: "One association" })
  const moved = await promotions.list(reviewer, beta)
  assert.equal(moved.length, before.length + already)
  for (const p of before) {
    const after = moved.find((m) => m.id === p.id)
    assert.deepEqual([after?.status, after?.revision, after?.associationName], [p.status, p.revision + 1, "Beta"])
  }
  assert.deepEqual(await held(first), [200])
  // So do the notices still to send, which only its representatives receive; what was closed stays.
  assert.deepEqual(await notices(alfa), [closed])
  assert.deepEqual(await notices(beta), [...betaNotices, ...alfaNotices.filter((n) => n !== closed)].toSorted())
  await change(beta, { action: "delete", reason: "Closed" })
  const [remaining] = await sql`SELECT count(*)::int AS n FROM web_association_promotion
    WHERE association_id = ${beta} AND status NOT IN ('withdrawn', 'rejected', 'published')`
  assert.equal(remaining.n, 0)
  checked.push("association merge and deletion")

  console.log(JSON.stringify({ checked }))
} finally {
  await client?.close()
  if (created) await admin.unsafe(`DROP DATABASE ${name} WITH (FORCE)`)
  await admin.close()
}
