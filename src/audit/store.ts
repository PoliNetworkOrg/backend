import { DB, SCHEMA } from "@/db"
import type { AuditEvent } from "."

/**
 * Kept apart from `src/audit` so that importing the tRPC setup does not open the database. Several events (a call's,
 * then the entries it added) are written in one statement.
 */
export async function writeAuditEvent(event: AuditEvent | AuditEvent[]) {
  await DB.insert(SCHEMA.COMMON.auditEvents).values(Array.isArray(event) ? event : [event])
}
