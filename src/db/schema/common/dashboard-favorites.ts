import { primaryKey, text, timestamp } from "drizzle-orm/pg-core"
import { createTable } from "../create-table"

/**
 * The dashboard sections each account starred for its sidebar, one row each. Keyed on the account, so they follow it to
 * every device. `section` is the dashboard's own name for a section (see `sectionSchema` in `src/favorites/contract.ts`):
 * the backend doesn't know which ones exist, and the dashboard leaves out the ones the account can't open.
 */
export const dashboardFavorites = createTable.common(
  "dashboard_favorites",
  {
    /** The account's `sub`. */
    sub: text().notNull(),
    section: text().notNull(),
    /** The sidebar lists them oldest first, so a new one never moves the others. */
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.sub, t.section] })]
)
