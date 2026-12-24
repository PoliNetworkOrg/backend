import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { drizzle } from "drizzle-orm/bun-sql"
import { rejection, withMigrationDatabase } from "./fixtures/migration-postgres"

const MIGRATION = "0075_association_mail_state"
const checked: string[] = []
const measured: Record<string, unknown> = {}

Object.assign(process.env, {
  NODE_ENV: "test",
  LOG_LEVEL: "silent",
  // Required by src/env.ts; the outbox gets its database as an argument.
  DB_HOST: "127.0.0.1",
  DB_PORT: process.env.SEED_TEST_DB_PORT,
  DB_USER: "seed_test",
  DB_PASS: "seed_test",
  DB_NAME: "unused",
  ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
})
// The outbox as it is before the delivery states: these tests run it against the new columns.
const { drainAssociationMail } = await import("./fixtures/legacy-mail-outbox-v0.18")
const store = { byInvitation: async () => null, get: async () => null }
const mail = (id: string, text = "Ciao") => ({ id, to: `${id}@example.org`, subject: "Prova", text })

await withMigrationDatabase("association_mail_state", async (db) => {
  const { sql } = db
  await db.migrateBefore(MIGRATION)
  const ids = Object.fromEntries(
    ["delivered", "canceled", "undeliverable", "due", "claimed", "retry", "exhausted"].map((k) => [k, randomUUID()])
  )
  const insert = (id: string, text: string, attempts: number, nextAttempt: string, sentAt: string | null) =>
    sql.unsafe(
      `INSERT INTO web_association_mail (id, mail, attempts, next_attempt, sent_at)
       VALUES ($1, $2::text::jsonb, $3, now() + $4::interval, now() + $5::interval)`,
      [id, JSON.stringify(mail(id, text)), attempts, nextAttempt, sentAt]
    )
  await insert(ids.delivered, "Delivered", 1, "-2 days", "-2 days")
  await insert(ids.canceled, "Canceled", 0, "-1 day", "-1 day")
  await insert(ids.undeliverable, "Undeliverable", 20, "-1 hour", "-1 hour")
  await insert(ids.due, "Ciao", 0, "-1 minute", null)
  await insert(ids.claimed, "Ciao", 1, "4 minutes", null) // a worker's five-minute lease
  await insert(ids.retry, "Ciao", 3, "3 minutes", null) // waiting for a retry after a failure
  await insert(ids.exhausted, "Ciao", 20, "-1 minute", null)

  await db.migrateAll()
  const states = async () =>
    Object.fromEntries(
      (await sql`SELECT id, state, attempt_id FROM web_association_mail`).map(
        (row: { id: string; state: string; attempt_id: string | null }) => [row.id, row.state]
      )
    )
  assert.deepEqual(await states(), {
    [ids.delivered]: "delivered",
    [ids.canceled]: "canceled",
    [ids.undeliverable]: "undeliverable",
    [ids.due]: "pending",
    [ids.claimed]: "leased",
    [ids.retry]: "leased",
    [ids.exhausted]: "pending",
  })
  const [{ legacy }] =
    await sql`SELECT count(*)::int AS legacy FROM web_association_mail WHERE attempt_id IS NOT NULL OR dispatched_at IS NOT NULL OR resolution IS NOT NULL`
  assert.equal(legacy, 0)
  checked.push("the upgrade maps closed rows to their terminal state and holds unexpired claims and retries as leased")

  // The outbox from before this migration, inserting and draining against the new columns.
  const orm = drizzle({ client: sql })
  const added = randomUUID()
  await sql`INSERT INTO web_association_mail (id, mail) VALUES (${added}, ${JSON.stringify(mail(added))}::text::jsonb)`
  const sent: string[] = []
  await drainAssociationMail(orm as never, store, async (m) => void sent.push(m.id))
  assert.deepEqual(sent.sort(), [ids.due, added].sort())
  const after = await states()
  assert.deepEqual(
    [after[ids.due], after[added], after[ids.exhausted], after[ids.claimed], after[ids.retry]],
    ["delivered", "delivered", "undeliverable", "leased", "leased"]
  )
  checked.push("an old insert starts pending and an old drain's closes become delivered and undeliverable")

  const failing = randomUUID()
  await sql`INSERT INTO web_association_mail (id, mail) VALUES (${failing}, ${JSON.stringify(mail(failing))}::text::jsonb)`
  await drainAssociationMail(orm as never, store, async () => {
    throw new Error("refused")
  })
  const [retried] = await sql`
    SELECT state, attempts, attempt_id, next_attempt > now() AS later FROM web_association_mail WHERE id = ${failing}`
  assert.deepEqual(retried, { state: "leased", attempts: 1, attempt_id: null, later: true })
  checked.push("an old drain's claim and retry hold the row leased until next_attempt")

  // A newer worker's expired lease, taken over by an old worker: the newer worker's fence no longer matches.
  const takenOver = randomUUID()
  const attemptId = randomUUID()
  await sql`
    INSERT INTO web_association_mail (id, mail, attempts, next_attempt, state, attempt_id)
    VALUES (${takenOver}, ${JSON.stringify(mail(takenOver))}::text::jsonb, 1, now() - interval '1 minute', 'leased', ${attemptId})`
  await sql`UPDATE web_association_mail SET attempts = 2, next_attempt = now() + interval '5 minutes' WHERE id = ${takenOver}`
  const stale = await sql`
    UPDATE web_association_mail SET state = 'dispatching', dispatched_at = now()
    WHERE id = ${takenOver} AND attempt_id = ${attemptId} AND state = 'leased' RETURNING id`
  assert.equal(stale.length, 0)
  const [taken] = await sql`SELECT state, attempt_id FROM web_association_mail WHERE id = ${takenOver}`
  assert.deepEqual(taken, { state: "leased", attempt_id: null })
  checked.push("an old worker's takeover of an expired lease clears the attempt id, so the newer worker's fence fails")

  // A newer worker's life cycle.
  const fresh = randomUUID()
  const claim = randomUUID()
  await sql`INSERT INTO web_association_mail (id, mail) VALUES (${fresh}, ${JSON.stringify(mail(fresh))}::text::jsonb)`
  await sql`
    UPDATE web_association_mail SET state = 'leased', attempt_id = ${claim}, attempts = attempts + 1,
      next_attempt = now() + interval '5 minutes' WHERE id = ${fresh} AND state = 'pending'`
  await sql`UPDATE web_association_mail SET state = 'dispatching', dispatched_at = now() WHERE id = ${fresh} AND attempt_id = ${claim}`
  await sql`UPDATE web_association_mail SET state = 'unknown' WHERE id = ${fresh} AND attempt_id = ${claim} AND state = 'dispatching'`
  const [held] = await sql`SELECT state, attempt_id, attempts, sent_at FROM web_association_mail WHERE id = ${fresh}`
  assert.deepEqual(held, { state: "unknown", attempt_id: claim, attempts: 1, sent_at: null })
  checked.push("a newer worker can claim, mark the dispatch and record an unknown outcome")

  // An old worker never sends a row being dispatched or of unknown outcome again: its claim fails.
  const dispatching = randomUUID()
  await sql`
    INSERT INTO web_association_mail (id, mail, attempts, next_attempt, state, attempt_id, dispatched_at)
    VALUES (${dispatching}, ${JSON.stringify(mail(dispatching))}::text::jsonb, 1, now() - interval '10 minutes', 'dispatching', ${randomUUID()}, now() - interval '15 minutes')`
  await sql`UPDATE web_association_mail SET next_attempt = now() - interval '1 hour' WHERE id = ${fresh}`
  const resent: string[] = []
  for (const id of [fresh, dispatching]) {
    assert.match(
      await rejection(drainAssociationMail(orm as never, store, async (m) => void resent.push(m.id))),
      /only a delivery-state worker may claim or close it/
    )
    if (id === fresh) await sql`UPDATE web_association_mail SET next_attempt = 'infinity' WHERE id = ${fresh}`
  }
  assert.deepEqual(resent, [])
  assert.match(
    await rejection(sql`UPDATE web_association_mail SET sent_at = now() WHERE id = ${dispatching}`),
    /only a delivery-state worker/
  )
  checked.push("an old worker can neither claim nor close a dispatching or unknown row")

  // The operator settles the unknown one.
  await sql`
    UPDATE web_association_mail SET state = 'delivered', sent_at = now(), resolution = 'delivered', resolved_at = now(),
      resolved_by_sub = 'operator' WHERE id = ${fresh} AND state = 'unknown'`
  for (const [statement, constraint] of [
    [`UPDATE web_association_mail SET state = 'delivered' WHERE id = '${dispatching}'`, "closed_check"],
    [`UPDATE web_association_mail SET state = 'canceled', sent_at = NULL WHERE id = '${ids.canceled}'`, "closed_check"],
    [`UPDATE web_association_mail SET state = 'pending' WHERE id = '${ids.delivered}'`, "closed_check"],
    [`UPDATE web_association_mail SET state = 'dispatching' WHERE id = '${ids.claimed}'`, "dispatched_check"],
    [`UPDATE web_association_mail SET state = 'sent' WHERE id = '${ids.claimed}'`, "state_check"],
    [`UPDATE web_association_mail SET resolution = 'delivered' WHERE id = '${ids.claimed}'`, "resolution_check"],
    [
      `UPDATE web_association_mail SET resolution = 'maybe', resolved_at = now() WHERE id = '${ids.claimed}'`,
      "resolution_check",
    ],
  ] as const)
    assert.match(await rejection(sql.unsafe(statement)), new RegExp(`web_association_mail_${constraint}`), statement)
  checked.push("constraints tie closed states to sent_at, dispatches to their marker and resolutions to their time")

  // The claim on a month of closed mail.
  await sql`
    INSERT INTO web_association_mail (id, mail, attempts, next_attempt, sent_at, state)
    SELECT gen_random_uuid(), jsonb_build_object('text', 'Delivered'), 1, now() - n * interval '1 minute', now() - n * interval '1 minute', 'delivered'
    FROM generate_series(1, 20000) n`
  await sql`VACUUM ANALYZE web_association_mail`
  const [{ pages }] = await sql`SELECT relpages AS pages FROM pg_class WHERE relname = 'web_association_mail'`
  // The plan's shape, not the planner's cost model, is what this proves: that the claim's predicate matches the partial
  // index, so the claim can read the open rows alone. A sequential scan is disabled for this one statement, so that a
  // busy test server cannot make the result depend on timing; were the index unusable for the claim, the plan would
  // still be a (disabled) sequential scan and fail. The buffers it reads show it never walks the closed rows.
  const [plan] = await sql.begin(async (tx) => {
    await tx`SET LOCAL enable_seqscan = off`
    return tx.unsafe(`
      EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      SELECT * FROM web_association_mail WHERE sent_at IS NULL AND next_attempt <= now()
      ORDER BY next_attempt, id LIMIT 1 FOR UPDATE SKIP LOCKED`)
  })
  const root = (typeof plan["QUERY PLAN"] === "string" ? JSON.parse(plan["QUERY PLAN"]) : plan["QUERY PLAN"])[0]
  assert.match(JSON.stringify(root.Plan), /"Index Name":"web_association_mail_open_idx"/)
  assert.doesNotMatch(JSON.stringify(root.Plan), /"Node Type":"Seq Scan"/)
  const buffers = root.Plan["Shared Hit Blocks"] + root.Plan["Shared Read Blocks"]
  assert.ok(pages > 200 && buffers < 20, `the claim read ${buffers} buffers of a ${pages}-page table`)
  measured.claimOn20000Closed = { ms: root["Execution Time"], buffers, tablePages: pages }
  checked.push("the claim reads only open rows, from their index")
})

await withMigrationDatabase("association_mail_state_fresh", async (db) => {
  await db.migrateAll()
  const id = randomUUID()
  await db.sql`INSERT INTO web_association_mail (id, mail) VALUES (${id}, ${JSON.stringify(mail(id))}::text::jsonb)`
  const [row] = await db.sql`SELECT state, attempts, attempt_id, dispatched_at, resolution FROM web_association_mail`
  assert.deepEqual(row, { state: "pending", attempts: 0, attempt_id: null, dispatched_at: null, resolution: null })
  const [trigger] =
    await db.sql`SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = 'web_association_mail_legacy_state'`
  assert.equal(trigger.n, 1)
  checked.push("a fresh install has the columns, defaults and the trigger")
})

console.log(JSON.stringify({ checked, measured }))
