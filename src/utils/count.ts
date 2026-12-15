import { count, type SQL } from "drizzle-orm"
import type { PgTable } from "drizzle-orm/pg-core"
import { z } from "zod"
import { DB } from "@/db"

/** A dashboard total. Only `count(*)` leaves the database: no row, ciphertext or user data is read. */
export const CountSchema = z.object({ count: z.int().nonnegative() })

/** How many rows of `table` match `where` (all of them without it). */
export async function countRows(table: PgTable, where?: SQL): Promise<z.infer<typeof CountSchema>> {
  const [row] = await DB.select({ count: count() }).from(table).where(where)
  return { count: row?.count ?? 0 }
}
