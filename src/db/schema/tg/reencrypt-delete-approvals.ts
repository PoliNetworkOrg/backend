import { primaryKey, text } from "drizzle-orm/pg-core"
import { createTable } from "../create-table"

export const reencryptDeleteApprovals = createTable.tg(
  "reencrypt_delete_approvals",
  {
    tableName: text("table_name").$type<"tg_users" | "tg_messages">().notNull(),
    rowId: text("row_id").notNull(),
    fingerprint: text("fingerprint").notNull(),
  },
  (t) => [primaryKey({ columns: [t.tableName, t.fingerprint] })]
)
