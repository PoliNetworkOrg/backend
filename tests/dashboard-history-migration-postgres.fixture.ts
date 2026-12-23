import assert from "node:assert/strict"
import { withMigrationDatabase } from "./fixtures/migration-postgres"

const MIGRATION = "0082_dashboard_history"
const checked: string[] = []

await withMigrationDatabase("dashboard_history", async (db) => {
  const { sql } = db
  await db.migrateBefore(MIGRATION)

  const group = (telegramId: number, createdAt = "2026-02-01T10:00:00.000Z") => ({
    telegramId,
    title: "Synthetic",
    createdAt,
  })
  /** As Drizzle's bun-sql driver stores it (a JSON string), or as a plain object. */
  const event = (
    action: string,
    before: unknown,
    after: unknown,
    options: { plain?: boolean; outcome?: string } = {}
  ) => {
    const stored = (value: unknown) =>
      value === null ? null : options.plain ? JSON.stringify(value) : JSON.stringify(JSON.stringify(value))
    return sql.unsafe(
      `insert into common_audit_events (action, actor_kind, outcome, before, after, created_at)
       values ($1, 'service', $2, $3::text::jsonb, $4::text::jsonb, '2026-05-01T08:00:00Z')`,
      [action, options.outcome ?? "success", stored(before), stored(after)]
    )
  }
  await event("tg.groups.delete", group(-1), null)
  await event("tg.groups.leaveChat", group(-2), null, { plain: true })
  await event("tg.groups.delete", group(-3), null, { outcome: "failure" })
  // -4 migrated to the supergroup -5; -6 only changed.
  await event("tg.groups.create", [group(-4), group(-6)], [group(-5), group(-6)])
  await event("tg.groups.create", null, [group(-7)])
  // Nothing readable in these: left out, never an error.
  await event("tg.groups.delete", null, null)
  await event("tg.groups.delete", "gone", null)
  await event("tg.groups.delete", { telegramId: "x", createdAt: "2026-02-01T10:00:00.000Z" }, null)
  await event("tg.groups.delete", { telegramId: -8 }, null)
  await event("tg.groups.create", [null, 3, group(-9)], null, { plain: true })
  await event("web.faqs.deleteFaqs", group(-10), null)
  // The log cut "after": the groups it doesn't show may still be there.
  await event("tg.groups.create", [group(-11)], [group(-12), "(1 more)"])
  await event("tg.groups.create", [group(-13)], "(70000 bytes, too large to keep)")
  await event("tg.groups.create", [], "(70000 bytes, too large to keep)", { plain: true })
  await event("tg.groups.create", "(70000 bytes, too large to keep)", [group(-14)])

  const today = `(date_trunc('day', now() at time zone 'Europe/Rome') at time zone 'Europe/Rome')`
  await sql.unsafe(`insert into tg_messages (chat_id, message_id, author_id, message, timestamp) values
    (-1, 1, 7, 'x', ${today} - interval '1 second'), (-1, 2, 7, 'x', ${today} - interval '1 hour'),
    (-1, 3, 7, 'x', ${today} - interval '30 hours'), (-1, 4, 7, 'x', ${today}),
    (-1, 5, 7, 'x', ${today} - interval '7 days')`)

  await db.migrateAll()
  const removed = await sql`select telegram_id::int as id, added_at, removed_at from tg_removed_groups order by id desc`
  assert.deepEqual(
    removed.map((row: { id: number; added_at: Date; removed_at: Date }) => [
      row.id,
      row.added_at.toISOString(),
      row.removed_at.toISOString(),
    ]),
    [-1, -2, -4, -9].map((id) => [id, "2026-02-01T10:00:00.000Z", "2026-05-01T08:00:00.000Z"])
  )
  checked.push(
    "the groups deleted before the migration come from the audit log, in either JSON form, unless it was cut"
  )

  const days = await sql`select messages from tg_message_days order by day`
  assert.deepEqual(
    days.map((row: { messages: number }) => row.messages),
    [1, 2]
  )
  checked.push("the stored messages are counted up to yesterday, without the day already cut by the retention")

  // The previous release's pods delete groups without knowing the table: the trigger records them.
  await sql`insert into tg_groups (telegram_id, title) values (-20, 'A'), (-21, 'B'), (-22, 'C')`
  await sql`delete from tg_groups where telegram_id in (-20, -21)`
  await sql`delete from tg_groups where telegram_id = -99`
  const [row] = await sql`select count(*)::int as n from tg_removed_groups where telegram_id in (-20, -21, -99)`
  assert.equal(row.n, 2)
  await assert.rejects(
    sql.begin(async (tx) => {
      await tx`delete from tg_groups where telegram_id = -22`
      throw new Error("rolled back")
    })
  )
  const [undone] = await sql`select count(*)::int as n from tg_removed_groups where telegram_id = -22`
  assert.equal(undone.n, 0)
  checked.push("a deletion is recorded once per group, and rolls back with it")
})
console.log(JSON.stringify({ checked }))
