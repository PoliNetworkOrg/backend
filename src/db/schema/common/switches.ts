import { boolean, text, timestamp } from "drizzle-orm/pg-core"
import { createTable } from "../create-table"

/**
 * The stored values of the switches in `src/switches/registry.ts`. One without a row has its default; a row whose name
 * left the registry is ignored. The history is the audit log.
 */
export const switches = createTable.common("switches", {
  name: text("name").primaryKey(),
  on: boolean("on").notNull(),
  reason: text("reason"),
  /**
   * IdP subject of who decided. Null if an earlier release copied the value from an environment variable, or a migration
   * from another setting.
   */
  changedBy: text("changed_by"),
  changedAt: timestamp("changed_at", { precision: 3, withTimezone: true }).notNull(),
})
