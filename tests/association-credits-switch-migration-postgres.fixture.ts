import assert from "node:assert/strict"
import { DEFAULT_CREDIT_RULES } from "@/associations/credits"
import { withMigrationDatabase } from "./fixtures/migration-postgres"

const TAG = "0094_association_credits_switch"
const checked: string[] = []

/** What the switch is after the migration, from the rules saved before it (oldest first) and the switch already there. */
const migrated = (enabled: boolean[], already?: boolean) =>
  withMigrationDatabase("credits_switch", async ({ sql, migrateBefore, migrateAll }) => {
    await migrateBefore(TAG)
    for (const on of enabled) {
      const rules = JSON.stringify({ ...DEFAULT_CREDIT_RULES, enabled: on })
      await sql.unsafe(
        `INSERT INTO web_association_credit_rules (rules, actor_sub) VALUES ('${rules}'::jsonb, 'manager')`
      )
    }
    if (already !== undefined)
      await sql`INSERT INTO common_switches (name, "on", reason, changed_by, changed_at)
        VALUES ('association-credits', ${already}, 'Decided', 'master', now())`
    await migrateAll()
    const rows = await sql`SELECT "on", changed_by FROM common_switches WHERE name = 'association-credits'`
    return rows.map((row: { on: boolean; changed_by: string | null }) => [row.on, row.changed_by])
  })

assert.deepEqual(await migrated([]), [])
assert.deepEqual(await migrated([true, false]), [])
checked.push("off stays off")
assert.deepEqual(await migrated([false, true]), [[true, null]])
checked.push("on stays on")
assert.deepEqual(await migrated([true], false), [[false, "master"]])
checked.push("a switch already there stays")

console.log(JSON.stringify({ checked }))
process.exit(0)
