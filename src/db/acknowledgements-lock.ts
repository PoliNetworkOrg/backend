import { sql } from "drizzle-orm"
import type { DB } from "@/db"

type Transaction = Parameters<Parameters<typeof DB.transaction>[0]>[0]

/** Shared by acknowledgement edits and People transactions that merge or delete linked records. */
export const lockAcknowledgements = (tx: Pick<Transaction, "execute">) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtext('web_acknowledgement_projects'))`)
