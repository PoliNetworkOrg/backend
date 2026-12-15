import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { drizzle } from "drizzle-orm/bun-sql"
import { withMigrationDatabase } from "./fixtures/migration-postgres"

// The compatibility release: the legacy outbox on the delivery-state columns, next to a delivery-state worker.
const checked: string[] = []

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
const { drainAssociationMail } = await import("@/associations/mail-outbox")
const store = { byInvitation: async () => null, get: async () => null }
const mail = (id: string, text = "Ciao") => ({ id, to: `${id}@example.org`, subject: "Prova", text })

await withMigrationDatabase("association_mail_compat", async (db) => {
  const { sql } = db
  await db.migrateAll()
  const orm = drizzle({ client: sql })
  type Row = { state: string; attempts: number; attempt_id: string | null; sent_at: Date | null; text: string }
  const row = async (id: string): Promise<Row> =>
    (
      await sql`
      SELECT state, attempts, attempt_id, sent_at, mail->>'text' AS text FROM web_association_mail WHERE id = ${id}`
    )[0]
  const insert = (id: string, state: string, attempts: number, nextAttempt: string, extra: { dispatched?: boolean }) =>
    sql.unsafe(
      `INSERT INTO web_association_mail (id, mail, attempts, next_attempt, state, attempt_id, dispatched_at)
       VALUES ($1, $2::text::jsonb, $3, now() + $4::interval, $5, $6, $7)`,
      [
        id,
        JSON.stringify(mail(id)),
        attempts,
        nextAttempt,
        state,
        state === "pending" ? null : randomUUID(),
        extra.dispatched ? new Date(Date.now() - 20 * 60_000) : null,
      ]
    )
  const ids = Object.fromEntries(
    ["due", "expiredLease", "dispatching", "unknown", "later"].map((k) => [k, randomUUID()])
  )
  await insert(ids.due, "pending", 0, "-1 minute", {})
  await insert(ids.expiredLease, "leased", 2, "-1 minute", {})
  await insert(ids.dispatching, "dispatching", 1, "-10 minutes", { dispatched: true })
  await insert(ids.unknown, "unknown", 1, "-10 minutes", { dispatched: true })
  await insert(ids.later, "pending", 0, "10 minutes", {})
  const expired = randomUUID()
  await sql.unsafe(
    `INSERT INTO web_association_mail (id, mail, attempts, next_attempt, sent_at, state)
     VALUES ($1, $2::text::jsonb, 1, now() - interval '40 days', now() - interval '31 days', 'delivered')`,
    [expired, JSON.stringify(mail(expired, "Delivered"))]
  )

  // Paused: no claim at all, only the retention of closed mail.
  const sent: string[] = []
  const send = async (m: { id: string }) => void sent.push(m.id)
  await drainAssociationMail(orm as never, store, send, undefined, { claims: false })
  assert.deepEqual(sent, [])
  assert.equal((await row(ids.due)).attempts, 0)
  assert.equal(await row(expired), undefined)
  checked.push("paused, the legacy outbox claims and sends nothing and still deletes expired closed mail")

  // Running: it sends what it always did, and skips what a delivery-state worker owns, without failing.
  const before = { dispatching: await row(ids.dispatching), unknown: await row(ids.unknown) }
  await drainAssociationMail(orm as never, store, send)
  assert.deepEqual(sent.sort(), [ids.due, ids.expiredLease].sort())
  assert.equal((await row(ids.due)).state, "delivered")
  assert.equal((await row(ids.expiredLease)).state, "delivered")
  assert.deepEqual(await row(ids.dispatching), before.dispatching)
  assert.deepEqual(await row(ids.unknown), before.unknown)
  assert.equal((await row(ids.later)).state, "pending")
  checked.push("the legacy outbox sends pending and expired leased rows and leaves dispatching and unknown ones alone")

  // A delivery-state worker takes over a row while the legacy outbox is sending it: the old close matches nothing.
  const takenOver = randomUUID()
  const attemptId = randomUUID()
  await sql`INSERT INTO web_association_mail (id, mail) VALUES (${takenOver}, ${JSON.stringify(mail(takenOver))}::text::jsonb)`
  await drainAssociationMail(orm as never, store, async () => {
    await sql`
      UPDATE web_association_mail SET state = 'dispatching', attempt_id = ${attemptId}, attempts = attempts + 1,
        dispatched_at = now(), next_attempt = now() + interval '5 minutes' WHERE id = ${takenOver}`
  })
  const taken = await row(takenOver)
  assert.deepEqual([taken.state, taken.attempt_id, taken.sent_at, taken.text], ["dispatching", attemptId, null, "Ciao"])
  // The same when the takeover makes it fail: its retry does not touch the newer claim.
  const failing = randomUUID()
  await sql`INSERT INTO web_association_mail (id, mail) VALUES (${failing}, ${JSON.stringify(mail(failing))}::text::jsonb)`
  await drainAssociationMail(orm as never, store, async () => {
    await sql`
      UPDATE web_association_mail SET state = 'unknown', attempt_id = ${attemptId}, attempts = attempts + 1,
        dispatched_at = now(), next_attempt = now() - interval '1 minute' WHERE id = ${failing}`
    throw new Error("refused")
  })
  const [later] = await sql`SELECT state, next_attempt < now() AS due FROM web_association_mail WHERE id = ${failing}`
  assert.deepEqual(later, { state: "unknown", due: true })
  checked.push("the legacy close and retry never overwrite a newer worker's claim")
})

console.log(JSON.stringify({ checked }))
