import { primaryKey, text } from "drizzle-orm/pg-core"
import { createTable } from "../create-table"

/**
 * Deletion approvals of the Telegram re-encryption job (backend#136 part 2), which part 3 removed. Nothing reads or
 * writes it any more; it stays, empty, until a later migration drops it, since a part 2 pod could still run the job
 * while part 3 rolled out (docs/telegram-encryption.md).
 */
export const reencryptDeleteApprovals = createTable.tg(
  "reencrypt_delete_approvals",
  {
    tableName: text("table_name").$type<"tg_users" | "tg_messages">().notNull(),
    rowId: text("row_id").notNull(),
    fingerprint: text("fingerprint").notNull(),
  },
  (t) => [primaryKey({ columns: [t.tableName, t.fingerprint] })]
)
