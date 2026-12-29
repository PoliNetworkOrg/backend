import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { SQL } from "bun"
import { drizzle } from "drizzle-orm/bun-sql"
import { migrate } from "drizzle-orm/bun-sql/migrator"
import type { PromotionCommand, PromotionContent } from "@/associations/contract"
import { applyAssociationMerge } from "@/associations/merge"
import { isLinkedToTarget, knownGroups, readDirectoryGroups } from "@/associations/promotion-groups"
import { pgPromotionExams } from "@/associations/promotion-sources"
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
  const tg = (id: number) => ({ platform: "tg" as const, id })
  const wa = (id: number) => ({ platform: "wa" as const, id })
  await sql`INSERT INTO wa_groups (title, hide) SELECT 'WhatsApp ' || n, n = 40 FROM generate_series(1, 40) n`
  assert.deepEqual(await knownGroups(db, [tg(1), tg(-5), wa(2), wa(100)]), new Set(["tg:1", "wa:2"]))
  checked.push("known groups")

  const promotions = createPromotionService({
    store: createPromotionStore(db),
    registry,
    event: async () => null,
    catalogue: async () => [],
    exams,
    groups: { search: async () => [], searchPublic: async () => [], read: (groups) => readDirectoryGroups(db, groups) },
    credits: { pricing: async () => null, bonusBalances: async () => new Map() },
    bot: { isOn: () => false, isOnNow: async () => false },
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

  // The same for a WhatsApp group, in its own table; the Telegram group with the same number stays free.
  const waGroup = (whatsappId: number) => [
    { targetIndex: 0, telegramId: null, whatsappId, title: `WhatsApp ${whatsappId}` },
  ]
  const approveWa = (id: string, whatsappId: number) =>
    command(reviewer, id, { action: "approve", groups: waGroup(whatsappId) })
  const heldWa = async (id: string) =>
    (await sql`SELECT whatsapp_id FROM web_association_promotion_whatsapp_group WHERE promotion_id = ${id}`).map(
      (row: { whatsapp_id: string }) => Number(row.whatsapp_id)
    )
  for (let round = 0; round < 8; round++) {
    const whatsappId = 20 + round
    const pair = [await submitted(alfa), await submitted(beta, { desiredAt: inDays(24) })]
    const results = await Promise.allSettled(pair.map((candidate) => approveWa(candidate, whatsappId)))
    assert.deepEqual(results.map((r) => r.status).toSorted(), ["fulfilled", "rejected"])
    const refused = results.findIndex((r) => r.status === "rejected")
    assert.match(String((results[refused] as PromiseRejectedResult).reason), /within 15 days/)
    assert.deepEqual([await heldWa(pair[1 - refused]), await heldWa(pair[refused])], [[whatsappId], []])
    const { conflicts, whatsappConflicts } = await promotions.checkGroups(reviewer, {
      promotionId: pair[refused],
      groups: waGroup(whatsappId),
      at: inDays(refused ? 24 : 10),
    })
    assert.deepEqual(conflicts, [])
    assert.deepEqual(
      whatsappConflicts.map((c) => [c.promotionId, c.whatsappId, c.title, c.associationName]),
      [[pair[1 - refused], whatsappId, `WhatsApp ${whatsappId}`, refused ? "Alfa" : "Beta"]]
    )
    await approve(pair[refused], whatsappId)
    assert.deepEqual([await held(pair[refused]), await heldWa(pair[refused])], [[whatsappId], []])
  }
  const crossed = [await submitted(alfa), await submitted(beta, { desiredAt: inDays(24) })]
  // The same groups of both platforms, named in opposite orders: one waits for the other, without a deadlock.
  const both = [...group(50), ...waGroup(30), ...waGroup(31)]
  const outcome = await Promise.allSettled([
    command(reviewer, crossed[0], { action: "approve", groups: both }),
    command(reviewer, crossed[1], { action: "approve", groups: both.toReversed() }),
  ])
  assert.deepEqual(outcome.map((r) => r.status).toSorted(), ["fulfilled", "rejected"])
  assert.match(String(outcome.find((r) => r.status === "rejected")?.reason), /within 15 days/)
  const winner = crossed[outcome.findIndex((r) => r.status === "fulfilled")]
  assert.deepEqual([await held(winner), (await heldWa(winner)).toSorted()], [[50], [30, 31]])
  await command(reviewer, winner, { action: "reject", reason: "No" })
  assert.deepEqual([await held(winner), await heldWa(winner)], [[], []])
  // Left by an older release, which knows only Telegram's table: it holds nothing.
  await sql`INSERT INTO web_association_promotion_whatsapp_group VALUES (${winner}, 30, ${inDays(10)})`
  const stale = { promotionId: crossed.find((id) => id !== winner) as string, groups: waGroup(30), at: inDays(10) }
  assert.deepEqual((await promotions.checkGroups(reviewer, stale)).whatsappConflicts, [])
  checked.push("WhatsApp bookings and concurrent approvals")

  // Chosen groups: titles from the directory, also when a creation is retried after one was renamed.
  const examGroups = (...groups: { platform: "tg" | "wa"; id: number }[]): PromotionContent["targets"] => [
    { kind: "examGroup", examCode: "088983", courseCode: null, groups: groups.map((g) => ({ ...g, title: "Client" })) },
  ]
  const wanted = {
    id: randomUUID(),
    associationId: alfa,
    content: content({ targets: examGroups(tg(60), wa(10)) }),
  }
  const saved = async (id: string) => {
    const [target] = (await promotions.get(reviewer, id)).content.targets
    return "groups" in target ? target.groups : undefined
  }
  await promotions.create(colleague, wanted)
  assert.deepEqual(await saved(wanted.id), [
    { ...tg(60), title: "Group 60" },
    { ...wa(10), title: "WhatsApp 10" },
  ])
  await sql`UPDATE wa_groups SET title = 'Rinominato' WHERE group_id = 10`
  assert.equal((await promotions.create(colleague, wanted)).replayed, true)
  await assert.rejects(
    promotions.create(colleague, { ...wanted, content: { ...wanted.content, targets: examGroups(tg(60)) } }),
    /already saved/
  )
  for (const missing of [wa(40), wa(999), tg(-999)])
    await assert.rejects(
      promotions.create(colleague, {
        ...wanted,
        id: randomUUID(),
        content: { ...wanted.content, targets: examGroups(missing) },
      }),
      /not available/
    )
  // What the directory says of a group, and so what the reviewer is warned about.
  await sql`INSERT INTO wa_group_exam_links (group_id, exam_code, source) VALUES (10, '088983', 'manual')`
  const [label] = await sql`INSERT INTO common_group_labels (label, created_by_sub)
    VALUES ('didattica.3i.triennale.informatica', 'staff') RETURNING id`
  await sql`INSERT INTO common_group_label_courses (label_id, course_code, source) VALUES (${label.id}, 531, 'manual')`
  await sql`INSERT INTO tg_group_label_relations (group_id, label_id) VALUES (60, ${label.id})`
  const directory = await readDirectoryGroups(db, [tg(60), wa(10), wa(40), wa(999)])
  assert.deepEqual(Object.fromEntries(directory), {
    "tg:60": { ...tg(60), title: "Group 60", hide: false, courses: [531], levels: [], exams: [] },
    "wa:10": {
      ...wa(10),
      title: "Rinominato",
      hide: false,
      courses: [],
      levels: [],
      exams: [{ examCode: "088983", courseCode: null }],
    },
    "wa:40": { ...wa(40), title: "WhatsApp 40", hide: true, courses: [], levels: [], exams: [] },
  })
  // A cohort's label is about its course's courses, unless it has its own.
  const cohorts = await sql`INSERT INTO common_group_labels (label, created_by_sub)
    VALUES ('didattica.3i.triennale.informatica.25-26', 'staff'),
      ('didattica.3i.triennale.informatica.24-25', 'staff') RETURNING id`
  await sql`INSERT INTO common_group_label_courses (label_id, course_code, source) VALUES (${cohorts[1].id}, 358, 'manual')`
  await sql`INSERT INTO tg_group_label_relations (group_id, label_id) VALUES (61, ${cohorts[0].id}), (62, ${cohorts[1].id})`
  const ofCohorts = await readDirectoryGroups(db, [tg(61), tg(62)])
  assert.deepEqual([ofCohorts.get("tg:61")?.courses, ofCohorts.get("tg:62")?.courses], [[531], [358]])
  // Only a level's own label makes a general group: one under it names a course, also before it is linked to any, and
  // also on a group that has the level's label too (66).
  const ofLevel = await sql`INSERT INTO common_group_labels (label, created_by_sub)
    VALUES ('didattica.3i.triennale', 'staff'), ('didattica.3i.triennale.nuovo', 'staff'),
      ('didattica.3i.triennale.altro.26-27', 'staff') RETURNING id`
  await sql`INSERT INTO tg_group_label_relations (group_id, label_id)
    VALUES (63, ${ofLevel[0].id}), (64, ${ofLevel[1].id}), (65, ${ofLevel[2].id}),
      (66, ${ofLevel[0].id}), (66, ${ofLevel[1].id})`
  const general = await readDirectoryGroups(db, [tg(60), tg(63), tg(64), tg(65), tg(66)])
  assert.deepEqual(
    [60, 63, 64, 65, 66].map((id) => {
      const group = general.get(`tg:${id}`)
      return group && isLinkedToTarget(group, { kind: "levelGeneral", level: "bachelor" }, [], new Map())
    }),
    [false, true, false, false, false]
  )
  assert.deepEqual((await promotions.get(reviewer, wanted.id)).unlinkedGroups, [{ targetIndex: 0, ...tg(60) }])
  // A request saved before groups could be chosen.
  await sql`UPDATE web_association_promotion SET content = content #- '{targets,0,groups}' WHERE id = ${wanted.id}`
  assert.equal(await saved(wanted.id), undefined)
  await command(owner, wanted.id, { action: "submit" })
  await approve(wanted.id, 60)
  assert.equal((await promotions.get(reviewer, wanted.id)).status, "approved")
  // Free 15 days after it, and after nobody else's.
  const taken = Date.parse((await promotions.get(reviewer, wanted.id)).content.desiredAt)
  const free = await promotions.firstFreeDate(colleague, {
    associationId: beta,
    groups: [tg(60), wa(10)],
    at: inDays(1),
  })
  assert.deepEqual(
    [free.at, free.groups[0].freeAt],
    [new Date(taken + 15 * DAY).toISOString(), new Date(taken + 15 * DAY).toISOString()]
  )
  checked.push("chosen groups")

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
  // A request that chose it follows it too, booked or not; a WhatsApp group with that number stays as it is.
  const choosing = await submitted(alfa, { targets: examGroups(tg(35), wa(35)) })
  await toSupergroup(35, -35)
  assert.deepEqual(
    (await saved(choosing))?.map(({ platform, id }) => ({ platform, id })),
    [tg(-35), wa(35)]
  )
  // A save that read the old chat before the move is refused, and doesn't put it back. A booking alone changes no
  // content, so the page a reviewer has open still works.
  const editing = (
    await promotions.create(colleague, {
      id: randomUUID(),
      associationId: alfa,
      content: content({ targets: examGroups(tg(38)) }),
    })
  ).id
  let save: Promise<unknown> | undefined
  await toSupergroup(38, -38, async () => {
    save = assert.rejects(
      command(colleague, editing, { action: "save", content: content({ targets: examGroups(tg(38)) }) }),
      /changed, reload it/
    )
    await lockWaits(1)
  })
  await save
  assert.deepEqual(
    (await saved(editing))?.map(({ platform, id }) => ({ platform, id })),
    [tg(-38)]
  )
  await command(colleague, editing, { action: "withdraw" })
  const booked = await submitted(alfa)
  await approve(booked, 39)
  const { revision } = await promotions.get(reviewer, booked)
  await toSupergroup(39, -39)
  assert.deepEqual([await held(booked), (await promotions.get(reviewer, booked)).revision], [[-39], revision])
  // One that chose both the old chat and its supergroup has it once.
  const chats = await submitted(alfa, { targets: examGroups(tg(36), tg(37)) })
  await sql`DELETE FROM tg_groups WHERE telegram_id = 37`
  await toSupergroup(36, 37)
  assert.deepEqual(
    (await saved(chats))?.map(({ platform, id }) => ({ platform, id })),
    [tg(37)]
  )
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
    promotionsToCheck: 0,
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
