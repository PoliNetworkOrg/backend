import { sql } from "drizzle-orm"
import type { RegulationsTx } from "@/regulations/db"

/**
 * Serializes account merges and mutations that must resolve the latest merged subject.
 *
 * Advisory locks of the backend's class 198074: 1 People (src/people/store-pg.ts), 2 account merges
 * (src/idp/account-merge-lock.ts). 3 is free: it was the Telegram re-encryption job of backend#136, removed. A new lock
 * takes the lowest free number and is added to this list in every file that takes one.
 */
export async function lockAccountMerge(tx: RegulationsTx, mode: "exclusive" | "shared" = "exclusive") {
  await tx.execute(
    mode === "shared"
      ? sql`select pg_advisory_xact_lock_shared(198074, 2)`
      : sql`select pg_advisory_xact_lock(198074, 2)`
  )
}
