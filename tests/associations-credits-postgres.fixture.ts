import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { SQL } from "bun"
import { drizzle } from "drizzle-orm/bun-sql"
import { migrate } from "drizzle-orm/bun-sql/migrator"
import type { CreditRules, PromotionCommand, PromotionContent } from "@/associations/contract"
import { pgCourseCatalogue } from "@/associations/courses"
import {
  createCreditService,
  createPricing,
  currentPeriod,
  DEFAULT_CREDIT_RULES,
  nextPeriod,
} from "@/associations/credits"
import { createCreditStore } from "@/associations/credits-pg"
import { applyAssociationMerge } from "@/associations/merge"
import { pgPromotionExams } from "@/associations/promotion-sources"
import { createPromotionService } from "@/associations/promotions"
import { createPromotionStore } from "@/associations/promotions-pg"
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
const name = `association_credits_test_${process.pid}`
const checked: string[] = []
let created = false
let client: SQL | undefined
try {
  await admin.unsafe(`CREATE DATABASE ${name}`)
  created = true
  const sql = new SQL({ ...connection, database: name })
  client = sql
  const db = drizzle({ client, schema })
  await migrate(db, { migrationsFolder: "./drizzle" })
  const dashboardUrl = "https://admin.example.org"
  const registry = createAssociationStore(db)
  const creditStore = createCreditStore(db)
  const promotionStore = createPromotionStore(db)
  // In 2999, whose exams are not loaded yet: known, priced and searched as those of the last year loaded.
  const exams = pgPromotionExams(db, () => 2999)
  const catalogue = pgCourseCatalogue(db)
  const portal = createAssociationService(registry, dashboardUrl, undefined, undefined, undefined, undefined, catalogue)
  const pricing = createPricing({ rules: () => creditStore.rules(), catalogue, examCourses: (c) => exams.courses(c) })
  const promotions = createPromotionService({
    store: promotionStore,
    registry,
    event: async () => null,
    catalogue,
    exams,
    groups: { search: async () => [], searchPublic: async () => [], read: async () => new Map() },
    credits: { pricing, bonusBalances: (ids) => creditStore.bonusBalances(ids) },
    bot: { isOn: () => false, isOnNow: async () => false },
    isUpload: () => false,
    dashboardUrl,
  })
  const credits = createCreditService({
    store: creditStore,
    registry,
    catalogue,
    submitted: (associationId) => promotionStore.list({ associationId, status: "submitted" }),
    pricing,
    dashboardUrl,
  })
  const staff: Viewer = { sub: "staff", name: "Staff", operator: true }
  const owner: Viewer = { sub: "owner", name: "Owner", email: "owner@example.org", operator: false }
  const reviewer: Viewer = { sub: "reviewer", name: "Reviewer", operator: false, promotionReviewer: true }
  const manager: Viewer = { sub: "manager", name: "Manager", operator: false, creditsManager: true }

  await sql`INSERT INTO tg_groups (telegram_id, title) SELECT n, 'Group ' || n FROM generate_series(1, 100) n`
  let telegramId = 0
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
  const change = async (id: string, action: object) =>
    portal.command(staff, {
      id,
      revision: (await registry.get(id))!.revision,
      commandId: randomUUID(),
      ...action,
    } as never)
  const command = async (v: Viewer, id: string, action: object) =>
    promotions.command(v, {
      ...action,
      id,
      revision: (await promotions.get(reviewer, id)).revision,
    } as PromotionCommand)
  const submitted = async (associationId: string) => {
    const content: PromotionContent = {
      title: "Serata",
      text: "Vieni",
      link: null,
      poster: null,
      targets: [{ kind: "levelGeneral", level: "bachelor" }],
      desiredAt: new Date(Date.now() + 10 * 86_400_000).toISOString(),
      deadlineAt: null,
      noteForReviewers: "",
    }
    const { id } = await promotions.create(owner, { id: randomUUID(), associationId, content })
    await command(owner, id, { action: "submit" })
    return id
  }
  /** Each to a group of its own, so that only the credits decide. */
  const approve = (id: string) => {
    const group = ++telegramId
    return command(reviewer, id, {
      action: "approve",
      groups: [{ targetIndex: 0, telegramId: group, title: `Group ${group}` }],
      otherPrices: [],
    })
  }
  const entries = async (associationId: string): Promise<[string, string, number][]> =>
    (
      await sql`SELECT period, kind, bucket, amount FROM web_association_credit_entry
        WHERE association_id = ${associationId} ORDER BY seq`
    ).map((e: { period: string; kind: string; amount: number }) => [e.period, e.kind, e.amount])
  const balance = async (associationId: string) =>
    (await entries(associationId)).reduce((sum, [, , amount]) => sum + amount, 0)

  const [first, second]: { code: number }[] =
    await sql`SELECT code FROM polimi_courses WHERE active ORDER BY code LIMIT 2`
  await sql`INSERT INTO polimi_exams (academic_year, exam_code, name_it, name_en) VALUES
    (2998, '088983', 'Fondamenti di informatica', 'Computer science'), (2998, '081360', 'Analisi', 'Calculus')`
  for (const [course, track] of [
    [second.code, "T1"],
    [first.code, "T1"],
    [first.code, "T2"],
  ] as const) {
    await sql`INSERT INTO polimi_tracks (academic_year, course_code, track_code, name)
      VALUES (2998, ${course}, ${track}, 'Track')`
    await sql`INSERT INTO polimi_track_exams
        (academic_year, course_code, track_code, study_year, exam_code, cfu, position, optional)
      VALUES (2998, ${course}, ${track}, 1, '088983', 10, 1, false)`
  }
  assert.deepEqual(
    [...(await exams.courses(["088983", "081360", "000001"]))],
    [["088983", [first.code, second.code].toSorted((a, b) => a - b)]]
  )
  assert.deepEqual(
    (await exams.search("a")).map((e) => [e.examCode, e.courses.length]),
    [
      ["081360", 0],
      ["088983", 2],
    ]
  )
  checked.push("the courses of an exam")

  // The migration stores the RRI's rules, off: nothing is asked or written until they are turned on.
  assert.deepEqual(await credits.rules(), DEFAULT_CREDIT_RULES)
  const [seeded] = await sql`SELECT count(*)::int AS n, min(actor_sub) AS actor FROM web_association_credit_rules`
  assert.deepEqual({ ...seeded }, { n: 1, actor: "system" })
  const alfa = await association("Alfa")
  const beta = await association("Beta")
  const free = await submitted(alfa)
  await approve(free)
  assert.equal((await promotions.get(owner, free)).cost, null)
  assert.deepEqual(await entries(alfa), [])
  const current = currentPeriod(DEFAULT_CREDIT_RULES, new Date())
  await assert.rejects(credits.openPeriod(manager, { period: current, dryRun: false }), /Turn credits on/)
  // Submitted while credits were off, so that all three wait for more than the association will have.
  const waiting = [await submitted(alfa), await submitted(alfa), await submitted(alfa)]
  checked.push("seeded rules, off")

  // The switch decides, read from its row by every call: no restart, and nothing kept in memory.
  const turn = (on: boolean) => sql`INSERT INTO common_switches (name, "on", reason, changed_by, changed_at)
    VALUES ('association-credits', ${on}, 'Test', 'master', now())
    ON CONFLICT (name) DO UPDATE SET "on" = excluded."on"`
  const costs = { ...DEFAULT_CREDIT_RULES.costs, levelGeneral: 250 }
  await credits.saveRules(manager, { ...DEFAULT_CREDIT_RULES, costs }, DEFAULT_CREDIT_RULES)
  const refused = /Turn credits on and off in Switches/
  await assert.rejects(credits.saveRules(manager, { ...DEFAULT_CREDIT_RULES, costs, enabled: true }), refused)
  await turn(true)
  assert.deepEqual(await credits.rules(), { ...DEFAULT_CREDIT_RULES, costs, enabled: true })
  assert.equal((await creditStore.book(alfa)).rules.enabled, true)
  assert.deepEqual(await entries(alfa), [])
  await assert.rejects(credits.saveRules(manager, { ...DEFAULT_CREDIT_RULES, costs }), refused)
  // A page opened before the switch was turned on saves prices, and the rules stay on.
  const stale = { ...DEFAULT_CREDIT_RULES, costs }
  assert.deepEqual(await credits.saveRules(manager, { ...stale, sanctionSemesters: 3 }, stale), {
    rules: { ...stale, enabled: true, sanctionSemesters: 3 },
    before: { ...stale, enabled: true },
    changed: true,
  })
  assert.deepEqual(await credits.rules(), { ...stale, enabled: true, sanctionSemesters: 3 })
  await turn(false)
  assert.equal((await credits.rules()).enabled, false)
  await turn(true)
  checked.push("the switch turns credits on and off")

  const on: CreditRules = {
    ...DEFAULT_CREDIT_RULES,
    enabled: true,
    costs: { ...DEFAULT_CREDIT_RULES.costs, levelGeneral: 300 },
  }
  const saved = await Promise.all([credits.saveRules(manager, on), credits.saveRules(manager, on)])
  assert.deepEqual(saved.map((s) => s.changed).toSorted(), [false, true])
  assert.deepEqual(await credits.rules(), on)
  await assert.rejects(
    credits.saveRules(manager, { ...on, sanctionSemesters: 1 }, { ...DEFAULT_CREDIT_RULES, enabled: true }),
    /changed in the meantime/
  )
  assert.equal((await sql`SELECT count(*)::int AS n FROM web_association_credit_rules`)[0].n, 4)
  checked.push("rules saved once")

  // A semester opened by several managers at once grants once; opening it again grants nothing.
  const starts = [`${Number(current.slice(0, 4)) - 1}${current.slice(4)}`]
  while (starts.at(-1) !== current) starts.push(nextPeriod(on, starts.at(-1)!))
  const previous = starts.at(-2)!
  assert.deepEqual(await credits.openPeriod(manager, { period: previous, dryRun: true }), {
    period: previous,
    dryRun: true,
    alreadyOpen: false,
    granted: 2,
    bonus: 0,
    sanctioned: 0,
    changed: [],
  })
  assert.deepEqual(await entries(alfa), [])
  const openings = await Promise.all(
    [1, 2, 3].map(() => credits.openPeriod(manager, { period: previous, dryRun: false }))
  )
  assert.deepEqual(openings.map((o) => [o.alreadyOpen, o.granted]).toSorted(), [
    [false, 2],
    [true, 0],
    [true, 0],
  ])
  assert.equal((await credits.openPeriod(manager, { period: previous, dryRun: false })).granted, 0)
  assert.deepEqual(await entries(alfa), [[previous, "grant", 300]])
  checked.push("a semester opened once")

  // Three approvals at once, each needing all the credits: one is charged, the others are refused.
  const approvals = await Promise.allSettled(waiting.map(approve))
  assert.deepEqual(approvals.map((r) => r.status).toSorted(), ["fulfilled", "rejected", "rejected"])
  for (const r of approvals) if (r.status === "rejected") assert.match(String(r.reason), /credits/)
  const charged = waiting[approvals.findIndex((r) => r.status === "fulfilled")]
  assert.deepEqual(await entries(alfa), [
    [previous, "grant", 300],
    [previous, "debit", -300],
  ])
  assert.deepEqual((await promotions.get(owner, charged)).cost?.final?.period, previous)
  checked.push("concurrent approvals")

  // Archived with credits left: it comes back after the next semester opens (see "restoring").
  const zeta = await association("Zeta")
  await credits.openPeriod(manager, { period: previous, dryRun: false })
  assert.deepEqual(await entries(zeta), [[previous, "grant", 300]])
  await change(zeta, { action: "status", status: "archived", hide: true, reason: "Closed" })

  // Rejected in its semester, the credits come back once; after the next one opened, they don't.
  await command(reviewer, charged, { action: "reject", reason: "No" })
  assert.equal(await balance(alfa), 300)
  const [again, other] = waiting.filter((id) => id !== charged)
  await approve(again)
  assert.deepEqual(
    [(await credits.openPeriod(manager, { period: current, dryRun: false })).granted, await balance(beta)],
    [2, 300]
  )
  assert.deepEqual(await entries(beta), [
    [previous, "grant", 300],
    [current, "expiry", -300],
    [current, "grant", 300],
  ])
  const late = await command(reviewer, again, { action: "reject", reason: "No" })
  assert.equal(late.credits?.outcome, "notReturned")
  assert.equal(await balance(alfa), 300)
  await assert.rejects(credits.openPeriod(manager, { period: previous, dryRun: false }), /later semester/)
  checked.push("credits given back only in their semester")

  // The database refuses a second charge, return or grant, and any change to what is written.
  await approve(other)
  const copy = (kind: string, promotionId: string | null) =>
    sql.unsafe(
      `INSERT INTO web_association_credit_entry
        (id, association_id, period, kind, bucket, amount, promotion_id, reverses_id, reason, actor_sub, at)
      SELECT gen_random_uuid(), association_id, period, kind, bucket, amount, promotion_id, reverses_id, reason,
        actor_sub, at
      FROM web_association_credit_entry WHERE association_id = $1 AND kind = $2
        AND ($3::uuid IS NULL OR promotion_id = $3::uuid) LIMIT 1`,
      [alfa, kind, promotionId]
    )
  await assert.rejects(copy("debit", other), /unique/)
  await assert.rejects(copy("reversal", charged), /unique/)
  await assert.rejects(copy("grant", null), /unique/)
  for (const statement of [
    `UPDATE web_association_credit_entry SET amount = amount + 1`,
    `UPDATE web_association_credit_entry SET actor_sub = 'someone'`,
    `DELETE FROM web_association_credit_entry`,
    `TRUNCATE web_association_credit_entry`,
    `UPDATE web_association_credit_rules SET actor_sub = 'someone'`,
    `DELETE FROM web_association_credit_rules`,
    `TRUNCATE web_association_credit_rules`,
    `TRUNCATE web_association_registry CASCADE`,
  ])
    await assert.rejects(sql.unsafe(statement), /append-only/, statement)
  checked.push("one charge, return and grant, written once")

  // Registered in an open semester, by approval or directly by the Direttivo: its credits come at once, only once.
  const gamma = await association("Gamma")
  assert.deepEqual(await entries(gamma), [[current, "grant", 300]])
  const profile = (await registry.get(gamma))!.profile
  const { id: delta } = await portal.create(staff, {
    profile: { ...profile, name: "Delta" },
    explanation: "Known",
    submit: true,
    commandId: randomUUID(),
  })
  assert.deepEqual(await entries(delta), [[current, "grant", 300]])
  assert.equal((await credits.openPeriod(manager, { period: current, dryRun: false })).granted, 0)
  // Created while the semester is being opened again and again, each still gets exactly one grant.
  const [newcomers] = await Promise.all([
    Promise.all(
      [1, 2, 3, 4].map((n) =>
        portal.create(staff, {
          profile: { ...profile, name: `Nuova ${n}` },
          explanation: "Known",
          submit: true,
          commandId: randomUUID(),
        })
      )
    ),
    ...[1, 2, 3, 4].map(() => credits.openPeriod(manager, { period: current, dryRun: false })),
  ])
  for (const { id } of newcomers) assert.deepEqual(await entries(id), [[current, "grant", 300]])
  checked.push("credits at registration")

  // A sanction empties the account, tells the responsibles in the same transaction, and is kept as written.
  // Sent several times at once, it is recorded once.
  const adjustment = {
    id: crypto.randomUUID(),
    associationId: gamma,
    bucket: "bonus" as const,
    amount: 50,
    reason: "Correzione",
  }
  const adjusted = await Promise.all([1, 2, 3].map(() => credits.adjust(manager, adjustment)))
  assert.equal(adjusted.filter(Boolean).length, 1)
  await sql`DELETE FROM web_association_mail`
  const sanction = { id: crypto.randomUUID(), associationId: gamma, reason: "Messaggi senza richiesta" }
  await credits.sanction(manager, sanction)
  assert.equal(await credits.sanction(manager, sanction), null)
  assert.deepEqual((await entries(gamma)).slice(-2), [
    [current, "sanction", -300],
    [current, "sanction", -50],
  ])
  const queued: { mail: Mail }[] = await sql`SELECT mail FROM web_association_mail`
  assert.deepEqual(
    queued.map(({ mail }) => [mail.to, mail.recipient, mail.credits]),
    [
      [
        "",
        { associationId: gamma, sub: "owner" },
        {
          recipientName: "Owner",
          associationName: "Gamma",
          reason: "Messaggi senza richiesta",
          semesters: 2,
          fromPeriod: nextPeriod(on, current),
          url: `${dashboardUrl}/dashboard/associations/${gamma}?tab=crediti`,
        },
      ],
    ]
  )
  for (const statement of [
    `UPDATE web_association_credit_sanction SET periods = 0`,
    `DELETE FROM web_association_credit_sanction`,
    `TRUNCATE web_association_credit_sanction`,
  ])
    await assert.rejects(sql.unsafe(statement), /append-only/, statement)
  await assert.rejects(
    credits.adjust(manager, { associationId: gamma, bucket: "general", amount: -1, reason: "Troppo" }),
    /below zero/
  )
  const { associations } = await credits.overview(manager)
  assert.deepEqual(
    [gamma, delta].map((id) => {
      const { general, bonus, lastGrant, sanctionedUntil } = associations.find((a) => a.associationId === id)!
      return [general, bonus, lastGrant, sanctionedUntil]
    }),
    [
      [0, 0, current, nextPeriod(on, nextPeriod(on, current))],
      [300, 0, current, null],
    ]
  )
  checked.push("adjustments and sanctions")

  // An account merge: what the old account wrote is the surviving one's.
  await db.transaction(async (tx) => {
    await tx.execute(
      `INSERT INTO common_merged_subjects (sub, into_sub, merged_at) VALUES ('manager', 'survivor', now())`
    )
    await applyAssociationMerge(tx as never, { from: manager.sub, into: "survivor" } as never)
  })
  const [left] = await sql`SELECT
    (SELECT count(*) FROM web_association_credit_entry WHERE actor_sub = 'manager')::int AS entries,
    (SELECT count(*) FROM web_association_credit_sanction WHERE actor_sub = 'manager')::int AS sanctions,
    (SELECT count(*) FROM web_association_credit_rules WHERE actor_sub = 'manager')::int AS rules,
    (SELECT count(*) FROM web_association_credit_period WHERE opened_by = 'manager')::int AS periods`
  assert.deepEqual({ ...left }, { entries: 0, sanctions: 0, rules: 0, periods: 0 })
  await assert.rejects(credits.saveRules(manager, { ...on, sanctionSemesters: 1 }), /merged/)
  const survivor: Viewer = { ...manager, sub: "survivor" }
  checked.push("account merge")

  // Archiving withdraws what was approved, and gives its credits back.
  const epsilon = await association("Epsilon")
  const open = await submitted(epsilon)
  await approve(open)
  assert.equal(await balance(epsilon), 0)
  await change(epsilon, { action: "status", status: "archived", hide: true, reason: "Closed" })
  assert.equal((await promotions.get(reviewer, open)).status, "withdrawn")
  assert.deepEqual((await entries(epsilon)).at(-1), [current, "reversal", 300])
  await change(epsilon, { action: "status", status: "active", hide: false, reason: "Back" })
  assert.equal((await credits.openPeriod(survivor, { period: current, dryRun: false })).granted, 0)
  checked.push("archiving")

  // Restored, an association loses what was left of the semester before and gets its grant, in the same transaction.
  await change(zeta, { action: "status", status: "active", hide: false, reason: "Back" })
  const restored = [
    [previous, "grant", 300],
    [current, "expiry", -300],
    [current, "grant", 300],
  ]
  assert.deepEqual(await entries(zeta), restored)
  // Publishing a bonus course gives the bonus at once, and only once.
  const small = (await catalogue()).find((c) => c.active)!
  await creditStore.saveRules({ ...on, bonus: { amount: 100, courseCodes: [small.code] } }, "survivor")
  const zetaProfile = (await registry.get(zeta))!.profile
  for (const descriptionIt of ["IT", "Nuova"])
    await change(zeta, {
      action: "publish",
      profile: { ...zetaProfile, descriptionIt, courses: [small.code] },
      note: "",
    })
  assert.deepEqual(await entries(zeta), [...restored, [current, "bonus", 100]])
  checked.push("restoring, and publishing a bonus course")

  // A merge of associations moves the promotions, not the credits: rejecting one then gives nothing back.
  const kept = await entries(beta)
  await change(alfa, { action: "merge", destinationId: beta, reason: "One association" })
  const moved = await promotions.get(reviewer, other)
  assert.deepEqual([moved.associationId, moved.status, moved.cost?.final?.amount], [beta, "approved", 300])
  await command(reviewer, other, { action: "reject", reason: "No" })
  assert.deepEqual(await entries(beta), kept)
  assert.equal((await entries(alfa)).at(-1)?.[1], "debit")
  checked.push("association merge")

  console.log(JSON.stringify({ checked }))
} finally {
  await client?.close()
  if (created) await admin.unsafe(`DROP DATABASE ${name} WITH (FORCE)`)
  await admin.close()
}
