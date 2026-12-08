import { sql } from "drizzle-orm"
import type { RegulationsTx } from "@/regulations/db"

/** Serializes account merges and mutations that must resolve the latest merged subject. */
export async function lockAccountMerge(tx: RegulationsTx, mode: "exclusive" | "shared" = "exclusive") {
  await tx.execute(
    mode === "shared"
      ? sql`select pg_advisory_xact_lock_shared(198074, 2)`
      : sql`select pg_advisory_xact_lock(198074, 2)`
  )
}
