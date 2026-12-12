import { bigint, boolean, index, varchar } from "drizzle-orm/pg-core"
import { timeColumns } from "@/db/columns"
import { createTable } from "../create-table"

export const users = createTable.tg(
  "users",
  {
    userId: bigint("user_id", { mode: "number" }).primaryKey(),
    // Encrypted with `userCipher` (src/utils/users.ts). A 64-code-unit Unicode name can use 192 UTF-8 bytes: 442
    // characters in the legacy hex format, 300 in the v2 format.
    firstName: varchar("first_name", { length: 512 }).notNull(),
    lastName: varchar("last_name", { length: 512 }),
    // A normalized username has at most 32 ASCII bytes: 122 characters in the legacy format, 86 in v2.
    username: varchar("username", { length: 128 }),
    // HMAC-SHA256 of the normalized username, in hex (`usernameIndex` in src/utils/users.ts), to find users by
    // username without decrypting every row. Several rows can share one when a username moved to another account.
    usernameIndex: varchar("username_index", { length: 64 }),
    isBot: boolean("is_bot").notNull(),

    // https://stackoverflow.com/questions/17848070/what-data-type-should-i-use-for-ietf-language-codes
    // how 35? idk
    langCode: varchar("lang_code", { length: 35 }),

    ...timeColumns,
  },
  (t) => [index("tg_users_username_index_idx").on(t.usernameIndex)]
)
