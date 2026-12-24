import { sql } from "drizzle-orm"
import type { BunSQLDatabase } from "drizzle-orm/bun-sql"
import type { schema } from "@/db/schema"
import { blobs } from "@/db/schema/regulations"

/** The backend's database, as the regulations modules use it (the backend's `DB`, or the collab service's own). */
export type RegulationsDb = BunSQLDatabase<typeof schema>
export type RegulationsTx = Parameters<Parameters<RegulationsDb["transaction"]>[0]>[0]

/** SHA-256 hex of bytes, for content-addressed blobs. */
export function sha256(data: Uint8Array | string): string {
  return new Bun.CryptoHasher("sha256").update(data).digest("hex")
}

/**
 * `insert(blobs)....onConflictDoUpdate(storedAgain)`: a PDF stored again counts as new. The compile cleanup
 * (`cleanRegulationsCompiles`) deletes only PDFs stored weeks ago, checked again on the row's latest version, so it
 * never deletes one a writer has just stored and is about to point to; one it is deleting is inserted again.
 */
export const storedAgain = { target: blobs.hash, set: { createdAt: sql`now()` } }
