import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { promisify } from "node:util"
import { drizzle } from "drizzle-orm/bun-sql"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as References from "effect/References"
import * as TestClock from "effect/testing/TestClock"
import { withMigrationDatabase } from "./fixtures/migration-postgres"

// The delivery-state worker on PostgreSQL: real locks, real fences, real processes that die.
const checked: string[] = []

Object.assign(process.env, {
  NODE_ENV: "test",
  LOG_LEVEL: "silent",
  // Required by src/env.ts; the worker gets its database as an argument.
  DB_HOST: "127.0.0.1",
  DB_PORT: process.env.SEED_TEST_DB_PORT,
  DB_USER: "seed_test",
  DB_PASS: "seed_test",
  DB_NAME: "unused",
  ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
})
const { AssociationDelivery } = await import("@/associations/delivery/service")
const { AssociationMailProvider } = await import("@/associations/delivery/provider")
const { AssociationMailRecipients } = await import("@/associations/delivery/recipients")
const { AssociationMailRepository, makeRepository } = await import("@/associations/delivery/repository")
const { AssociationMailStoreError } = await import("@/associations/delivery/errors")
const { emptyDrainResult } = await import("@/associations/delivery/model")
const { scrub } = await import("@/associations/delivery/policy")
const { createDeliveryOperator } = await import("@/associations/delivery/operator")
const Sql = await import("@/associations/delivery/sql")
// The previous image's legacy sender, which runs beside this one's worker during a rolling update.
const { drainAssociationMail } = await import("./fixtures/legacy-mail-outbox-compat")
const { applyAssociationMerge } = await import("@/associations/merge")
type Sender = import("@/associations/delivery/provider").AssociationMailSender
type Repository = import("@/associations/delivery/repository").AssociationMailRepositoryShape
type QueuedMail = import("@/associations/mail-secret").QueuedMail
type Claim = import("@/associations/delivery/model").Claim

const mail = (id: string, extra: Partial<QueuedMail> = {}): QueuedMail => ({
  id,
  to: `${id}@example.org`,
  subject: "Prova",
  text: "Ciao",
  ...extra,
})
const claimed = (result: Awaited<ReturnType<typeof Sql.claimNext>>): Claim => {
  assert.equal(result._tag, "Claimed")
  return (result as { claim: Claim }).claim
}
const drain = Effect.gen(function* () {
  return yield* (yield* AssociationDelivery).drain()
})
const ticks = Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 10)))

await withMigrationDatabase("association_delivery", async (db) => {
  const { sql } = db
  await db.migrateAll()
  const orm = drizzle({ client: sql }) as never as import("@/associations/delivery/sql").Database
  const store = { byInvitation: async () => null, get: async () => null }
  const insert = (id: string, m: QueuedMail = mail(id)) =>
    sql`INSERT INTO web_association_mail (id, mail) VALUES (${id}, ${JSON.stringify(m)}::text::jsonb)`
  type Row = {
    state: string
    attempts: number
    attempt_id: string | null
    dispatched_at: Date | null
    sent_at: Date | null
    resolution: string | null
    mail: QueuedMail
  }
  const row = async (id: string): Promise<Row> =>
    (
      await sql`
      SELECT state, attempts, attempt_id, dispatched_at, sent_at, resolution, mail FROM web_association_mail WHERE id = ${id}`
    )[0]
  const expireLease = (id: string) =>
    sql`UPDATE web_association_mail SET next_attempt = now() - interval '1 second' WHERE id = ${id}`
  const clear = () => sql`DELETE FROM web_association_mail`
  const layer = (sender: Sender, repository: Repository = makeRepository(orm)) =>
    AssociationDelivery.layerWithoutDependencies.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(AssociationMailRepository, repository),
          Layer.succeed(AssociationMailRecipients, {
            check: (claim) => Effect.succeed({ _tag: "Deliver" as const, mail: claim.mail }),
          }),
          AssociationMailProvider.layer(sender)
        )
      )
    )
  const drainWith = (sender: Sender, repository?: Repository) =>
    Effect.runPromise(
      drain.pipe(Effect.provide(layer(sender, repository)), Effect.provideService(References.MinimumLogLevel, "None"))
    )

  // Concurrent claims: SKIP LOCKED hands each worker another row; the attempt is counted and committed at the claim.
  const twelve = Array.from({ length: 12 }, () => randomUUID())
  for (const id of twelve) await insert(id)
  const claims = await Promise.all(twelve.map(() => Sql.claimNext(orm, randomUUID())))
  assert.deepEqual(claims.map((c) => claimed(c).id).sort(), [...twelve].sort())
  const [{ leased }] =
    await sql`SELECT count(*)::int AS leased FROM web_association_mail WHERE state = 'leased' AND attempts = 1 AND attempt_id IS NOT NULL`
  assert.equal(leased, 12)
  checked.push("concurrent claims take different rows with SKIP LOCKED, and count the attempt before any send")

  // Four workers at once deliver every mail exactly once.
  await clear()
  const forty = Array.from({ length: 40 }, () => randomUUID())
  for (const id of forty) await insert(id)
  const sent: string[] = []
  const slowly: Sender = async (m) => {
    sent.push(m.id)
    await new Promise((resolve) => setTimeout(resolve, Math.random() * 5))
  }
  const results = await Promise.all([1, 2, 3, 4].map(() => drainWith(slowly)))
  assert.deepEqual([...sent].sort(), [...forty].sort())
  assert.equal(
    results.reduce((n, r) => n + r.delivered, 0),
    40
  )
  const [{ delivered }] =
    await sql`SELECT count(*)::int AS delivered FROM web_association_mail WHERE state = 'delivered' AND attempts = 1`
  assert.equal(delivered, 40)
  checked.push("four workers in parallel deliver each mail exactly once")

  // A legacy worker next to a delivery-state one (a rolling update from the compatibility release): still never twice.
  await clear()
  sent.length = 0
  const thirty = Array.from({ length: 30 }, () => randomUUID())
  for (const id of thirty) await insert(id)
  await Promise.all([drainAssociationMail(orm as never, store, slowly), drainWith(slowly), drainWith(slowly)])
  assert.deepEqual([...sent].sort(), [...thirty].sort())
  checked.push("a legacy and a delivery-state worker on one queue still send each mail at most once")

  // A worker whose lease expired, then was taken over, changes nothing before or after the dispatch.
  await clear()
  const contested = randomUUID()
  await insert(contested)
  const first = claimed(await Sql.claimNext(orm, randomUUID()))
  // Five minutes later, in the database and in the claim alike.
  const [{ lease }] = await sql`
    UPDATE web_association_mail SET next_attempt = next_attempt - interval '10 minutes'
    WHERE id = ${contested} RETURNING next_attempt AS lease`
  const expired = { ...first, lease }
  assert.equal(await Sql.markDispatching(orm, expired), null)
  assert.equal(await Sql.skip(orm, expired), false)
  const second = claimed(await Sql.claimNext(orm, randomUUID()))
  assert.deepEqual([second.id, second.attempts], [contested, 2])
  const dispatch = await Sql.markDispatching(orm, second)
  assert(dispatch)
  assert.equal(await Sql.pause(orm, expired), false)
  assert.equal(await Sql.retryClaim(orm, expired), "stale")
  const stale = { id: contested, attemptId: first.attemptId, attempts: first.attempts }
  assert.equal(await Sql.recordAccepted(orm, stale), false)
  assert.equal(await Sql.recordUnknown(orm, stale), false)
  assert.equal(await Sql.recordRejected(orm, stale), "stale")
  assert.equal(await Sql.recordAccepted(orm, dispatch), true)
  assert.deepEqual([(await row(contested)).state, (await row(contested)).attempts], ["delivered", 2])
  checked.push("a worker whose lease expired, or was taken over, changes nothing, before or after the dispatch")

  // A process that dies: before the marker its lease expires and the mail is sent once; after it, the outcome is unknown.
  for (const where of ["before-marker", "after-marker"] as const) {
    await clear()
    const id = randomUUID()
    await insert(id)
    const exit = await promisify(execFile)(
      "bun",
      ["--no-env-file", "tests/fixtures/association-delivery-crash.ts", where],
      {
        env: { PATH: process.env.PATH, SEED_TEST_DB_PORT: process.env.SEED_TEST_DB_PORT, CRASH_DB: db.name },
        timeout: 30000,
      }
    ).then(
      () => 0,
      (error: { code?: number }) => error.code
    )
    assert.equal(exit, 137, where)
    const crashed = await row(id)
    assert.deepEqual(
      [crashed.state, crashed.attempts, crashed.dispatched_at === null],
      where === "before-marker" ? ["leased", 1, true] : ["dispatching", 1, false]
    )
    const resent: string[] = []
    const record: Sender = async (m) => void resent.push(m.id)
    assert.deepEqual(await drainWith(record), emptyDrainResult)
    await expireLease(id)
    const recovered = await drainWith(record)
    await drainWith(record)
    if (where === "before-marker") {
      assert.deepEqual(recovered, { ...emptyDrainResult, claimed: 1, delivered: 1 })
      assert.deepEqual(resent, [id])
      assert.deepEqual([(await row(id)).state, (await row(id)).attempts], ["delivered", 2])
    } else {
      assert.deepEqual(recovered, { ...emptyDrainResult, recovered: 1 })
      assert.deepEqual(resent, [])
      assert.deepEqual([(await row(id)).state, (await row(id)).attempts], ["unknown", 1])
    }
  }
  checked.push(
    "a hard exit before the marker is sent once its lease expires; after the marker it is an unknown outcome"
  )

  // The provider accepted, then the database failed: never sent again.
  await clear()
  const accepted = randomUUID()
  await insert(accepted)
  const down = () => Effect.fail(new AssociationMailStoreError({ operation: "record", code: "57P01" }))
  const failing: Repository = { ...makeRepository(orm), recordAccepted: down, recordUnknown: down }
  sent.length = 0
  assert.deepEqual(await drainWith(slowly, failing), { ...emptyDrainResult, claimed: 1, unknown: 1, errors: 2 })
  assert.equal((await row(accepted)).state, "dispatching")
  await expireLease(accepted)
  assert.deepEqual(await drainWith(slowly), { ...emptyDrainResult, recovered: 1 })
  assert.deepEqual(sent, [accepted])
  assert.equal((await row(accepted)).state, "unknown")
  checked.push("an acceptance the database did not record ends as an unknown outcome, never sent twice")

  // A send that times out is set aside; its late acceptance is matched to the attempt through the fence.
  await clear()
  const slow = randomUUID()
  await insert(slow)
  let answer = (_?: unknown) => {}
  let signal: AbortSignal | undefined
  const held: Sender = (_, s) =>
    new Promise((resolve) => {
      signal = s
      answer = resolve
    })
  const timedOut = await Effect.runPromise(
    Effect.gen(function* () {
      const draining = yield* Effect.forkChild(drain)
      while (!signal) yield* ticks
      yield* TestClock.adjust("60 seconds")
      const result = yield* Fiber.join(draining)
      assert.equal((yield* Effect.promise(() => row(slow))).state, "unknown")
      answer()
      for (let i = 0; i < 100 && (yield* Effect.promise(() => row(slow))).state !== "delivered"; i++) yield* ticks
      return result
    }).pipe(
      Effect.provide(layer(held)),
      Effect.provide(TestClock.layer()),
      Effect.provideService(References.MinimumLogLevel, "None")
    )
  )
  assert.deepEqual(timedOut, { ...emptyDrainResult, claimed: 1, unknown: 1 })
  assert.equal(signal?.aborted, true)
  assert.deepEqual([(await row(slow)).state, (await row(slow)).sent_at !== null], ["delivered", true])
  checked.push("a timed-out send is set aside as unknown, and its late acceptance closes it through the fence")

  // Closing scrubs the row as the legacy outbox does; unknown outcomes are reduced, then deleted, on time.
  await clear()
  const samples: QueuedMail[] = [
    mail(randomUUID(), { sealedAction: "sealed", invitation: { associationId: "a", requestId: "q", hash: "h" } }),
    mail(randomUUID(), {
      event: { outcome: "approved", recipientName: "Luca", associationName: "A" } as never,
      recipient: { associationId: "a", sub: "s" },
    }),
    mail(randomUUID(), {
      promotion: { status: null, recipientName: "Luca", associationName: "A", title: "T", note: "N", url: "U" },
      recipient: { associationId: "a", sub: "s" },
    }),
    mail(randomUUID(), {
      credits: {
        recipientName: "Luca",
        associationName: "A",
        reason: "R",
        semesters: 2,
        fromPeriod: "2027-02-01",
        url: "U",
      },
      recipient: { associationId: "a", sub: "s" },
    }),
    mail(randomUUID(), { accessConfirmation: { associationId: "a", requestId: "q", sub: "s" } }),
    mail(randomUUID(), { action: { label: "Apri", url: "https://example.org" } }),
    mail(randomUUID(), { eventInvite: { eventId: "e", associationId: "a", submissionId: "s", recipientSub: "r" } }),
  ]
  for (const sample of samples) {
    await insert(sample.id, sample)
    assert(await Sql.skip(orm, claimed(await Sql.claimNext(orm, randomUUID()))))
    assert.deepEqual((await row(sample.id)).mail, JSON.parse(JSON.stringify(scrub(sample, "Canceled"))))
  }
  const old = randomUUID()
  const week = randomUUID()
  const month = randomUUID()
  await sql`INSERT INTO web_association_mail (id, mail, attempts, sent_at, state)
    VALUES (${old}, ${JSON.stringify(mail(old, { text: "Delivered" }))}::text::jsonb, 1, now() - interval '31 days', 'delivered')`
  for (const [id, age] of [
    [week, "8 days"],
    [month, "31 days"],
  ])
    await sql`INSERT INTO web_association_mail (id, mail, attempts, state, attempt_id, dispatched_at)
      VALUES (${id}, ${JSON.stringify(mail(id, { sealedAction: "sealed" }))}::text::jsonb, 1, 'unknown', ${randomUUID()},
        now() - ${age}::interval)`
  assert.deepEqual(await Sql.housekeeping(orm), { expired: 2 })
  assert.equal(await row(old), undefined)
  assert.equal(await row(month), undefined)
  assert.deepEqual((await row(week)).mail, { id: week, to: "", subject: "", text: "Unknown" })
  assert.deepEqual(await Sql.housekeeping(orm), { expired: 0 })
  checked.push("closing scrubs the row as the legacy outbox does, and unknown outcomes expire on time")

  // The worker's retention, and the previous image's during a rolling update: unknown and dispatching mail expires, and
  // a dispatch whose lease is live (another worker's) is left to its worker.
  for (const legacy of [false, true]) {
    await clear()
    const ids = {
      closed: randomUUID(),
      oldUnknown: randomUUID(),
      oldDispatching: randomUUID(),
      weekUnknown: randomUUID(),
      recentUnknown: randomUUID(),
      staleDispatching: randomUUID(),
      liveDispatching: randomUUID(),
    }
    const sealed = (id: string) => JSON.stringify(mail(id, { sealedAction: "sealed" }))
    const liveAttempt = randomUUID()
    await sql`INSERT INTO web_association_mail (id, mail, attempts, sent_at, state)
      VALUES (${ids.closed}, ${JSON.stringify(mail(ids.closed, { text: "Delivered" }))}::text::jsonb, 1,
        now() - interval '31 days', 'delivered')`
    for (const [id, state, dispatched, lease, attemptId] of [
      [ids.oldUnknown, "unknown", "40 days", "40 days", randomUUID()],
      [ids.oldDispatching, "dispatching", "40 days", "40 days", randomUUID()],
      [ids.weekUnknown, "unknown", "8 days", "8 days", randomUUID()],
      [ids.recentUnknown, "unknown", "1 hour", "55 minutes", randomUUID()],
      [ids.staleDispatching, "dispatching", "10 minutes", "5 minutes", randomUUID()],
      [ids.liveDispatching, "dispatching", "0 seconds", "-5 minutes", liveAttempt],
    ])
      await sql`INSERT INTO web_association_mail (id, mail, attempts, state, attempt_id, dispatched_at, next_attempt)
        VALUES (${id}, ${sealed(id)}::text::jsonb, 1, ${state}, ${attemptId}, now() - ${dispatched}::interval,
          date_trunc('milliseconds', now() - ${lease}::interval))`
    const resent: string[] = []
    const send: Sender = async (m) => void resent.push(m.id)
    if (legacy) await drainAssociationMail(orm as never, store, send)
    else {
      // The worker expires before it sweeps: a dispatch already past its retention is set aside, then goes next run.
      await drainWith(send)
      assert.equal((await row(ids.oldDispatching)).state, "unknown")
      await drainWith(send)
    }
    const mode = legacy ? "legacy" : "worker"
    assert.deepEqual(resent, [], mode)
    for (const id of [ids.closed, ids.oldUnknown, ids.oldDispatching]) assert.equal(await row(id), undefined, mode)
    assert.deepEqual((await row(ids.weekUnknown)).mail, { id: ids.weekUnknown, to: "", subject: "", text: "Unknown" })
    for (const [id, state] of [
      [ids.recentUnknown, "unknown"],
      [ids.staleDispatching, "unknown"],
      [ids.liveDispatching, "dispatching"],
    ]) {
      const kept = await row(id)
      assert.deepEqual([kept.state, kept.attempts, kept.mail], [state, 1, JSON.parse(sealed(id))], `${mode} ${id}`)
    }
    assert.equal(await Sql.recordAccepted(orm, { id: ids.liveDispatching, attemptId: liveAttempt, attempts: 1 }), true)
  }
  checked.push(
    "the worker, and the previous image's legacy sender, sweep expired dispatches and expire unknown mail, leaving a live dispatch to its worker"
  )

  // The operator's view and decisions.
  await clear()
  const operator = createDeliveryOperator(orm)
  const [u1, u2, u3] = [randomUUID(), randomUUID(), randomUUID()]
  const attempts = { [u1]: 3, [u2]: 20, [u3]: 1 }
  for (const id of [u1, u2, u3])
    await sql`INSERT INTO web_association_mail (id, mail, attempts, state, attempt_id, dispatched_at, next_attempt)
      VALUES (${id}, ${JSON.stringify(mail(id))}::text::jsonb, ${attempts[id]}, 'unknown', ${randomUUID()},
        now() - interval '1 hour', now() - interval '55 minutes')`
  await sql`UPDATE web_association_mail SET mail = jsonb_build_object('id', id::text, 'to', '', 'subject', '', 'text', 'Unknown')
    WHERE id = ${u3}`
  const view = await operator.overview()
  assert.deepEqual(view.open, { pending: 0, leased: 0, dispatching: 0, unknown: 3 })
  assert(view.oldestUnknownSeconds !== null && view.oldestUnknownSeconds >= 3600)
  const entry = (id: string) => view.unknown.find((u) => u.id === id)
  assert.deepEqual([entry(u1)?.resendable, entry(u2)?.resendable, entry(u3)?.resendable], [true, true, false])
  assert(!JSON.stringify(view).includes("example.org"))
  const by = "operator-sub"
  const attemptOf = (id: string) => entry(id)?.attemptId ?? ""
  assert.deepEqual(
    await operator.resolve({ id: u1, attemptId: randomUUID(), resolution: "delivered", resend: false, by }),
    { ok: false, reason: "stale" }
  )
  assert.deepEqual(
    await operator.resolve({ id: randomUUID(), attemptId: randomUUID(), resolution: "delivered", resend: false, by }),
    { ok: false, reason: "not_found" }
  )
  const settled = await operator.resolve({
    id: u1,
    attemptId: attemptOf(u1),
    resolution: "delivered",
    resend: false,
    by,
  })
  assert.deepEqual(settled, {
    ok: true,
    before: { state: "unknown", attempts: 3, resolution: null },
    after: { state: "delivered", attempts: 3, resolution: "delivered" },
  })
  assert.equal((await row(u1)).mail.text, "Delivered")
  const resend = await operator.resolve({
    id: u2,
    attemptId: attemptOf(u2),
    resolution: "not_delivered",
    resend: true,
    by,
  })
  assert.deepEqual(resend, {
    ok: true,
    before: { state: "unknown", attempts: 20, resolution: null },
    after: { state: "pending", attempts: 19, resolution: "not_delivered" },
  })
  assert.deepEqual(
    await operator.resolve({ id: u3, attemptId: attemptOf(u3), resolution: "not_delivered", resend: true, by }),
    { ok: false, reason: "not_resendable" }
  )
  const closedUnsent = await operator.resolve({
    id: u3,
    attemptId: attemptOf(u3),
    resolution: "not_delivered",
    resend: false,
    by,
  })
  assert.equal(closedUnsent.ok && closedUnsent.after.state, "undeliverable")
  sent.length = 0
  assert.deepEqual(await drainWith(slowly), { ...emptyDrainResult, claimed: 1, delivered: 1 })
  assert.deepEqual(sent, [u2])
  assert.deepEqual(
    [(await row(u2)).state, (await row(u2)).attempts, (await row(u2)).resolution],
    ["delivered", 20, "not_delivered"]
  )
  assert.deepEqual(
    await operator.resolve({ id: u2, attemptId: attemptOf(u2), resolution: "delivered", resend: false, by }),
    { ok: false, reason: "stale" }
  )
  assert.deepEqual(
    (await operator.overview()).resolved.map((r) => [r.id, r.resolution]).sort(),
    [
      [u1, "delivered"],
      [u2, "not_delivered"],
      [u3, "not_delivered"],
    ].sort()
  )
  checked.push(
    "an operator sees counts, ages and attempt ids, settles unknown outcomes, and a resend is sent once more"
  )

  // A merge rewrites unsent mail and ends claims, but leaves a dispatch's lease to its worker.
  await clear()
  const [dispatching, waiting] = [randomUUID(), randomUUID()]
  const addressed = (id: string) => mail(id, { recipient: { associationId: "a", sub: "from" } })
  await sql`INSERT INTO web_association_mail (id, mail, attempts, state, attempt_id, dispatched_at, next_attempt)
    VALUES (${dispatching}, ${JSON.stringify(addressed(dispatching))}::text::jsonb, 1, 'dispatching', ${randomUUID()},
      now(), date_trunc('milliseconds', now() + interval '5 minutes'))`
  await sql`INSERT INTO web_association_mail (id, mail, next_attempt)
    VALUES (${waiting}, ${JSON.stringify(addressed(waiting))}::text::jsonb, now() + interval '3 minutes')`
  const [before] = await sql`SELECT next_attempt FROM web_association_mail WHERE id = ${dispatching}`
  await orm.transaction((tx) => applyAssociationMerge(tx as never, { from: "from", into: "into" }))
  const [afterDispatch] = await sql`
    SELECT next_attempt, mail->'recipient'->>'sub' AS sub FROM web_association_mail WHERE id = ${dispatching}`
  const [afterWaiting] = await sql`
    SELECT next_attempt <= now() AS due, mail->'recipient'->>'sub' AS sub FROM web_association_mail WHERE id = ${waiting}`
  assert.deepEqual(afterDispatch, { next_attempt: before.next_attempt, sub: "into" })
  assert.deepEqual(afterWaiting, { due: true, sub: "into" })
  checked.push("a merge rewrites unsent mail and ends claims, but leaves a dispatch's lease to its worker")
})

console.log(JSON.stringify({ checked }))
