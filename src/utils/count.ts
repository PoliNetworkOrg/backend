import { count, type SQL, sql } from "drizzle-orm"
import type { PgColumn, PgTable } from "drizzle-orm/pg-core"
import { z } from "zod"
import { DB } from "@/db"
import { CountSchema } from "./count-schema"

export { CountSchema }

/** How many rows of `table` match `where` (all of them without it). */
export async function countRows(table: PgTable, where?: SQL): Promise<z.infer<typeof CountSchema>> {
  const [row] = await DB.select({ count: count() }).from(table).where(where)
  return { count: row?.count ?? 0 }
}

/** The groups students can find, and those hidden from them. */
export const VisibilitySchema = z.object({ visible: z.int().nonnegative(), hidden: z.int().nonnegative() })

/** How the groups of `table` split between the two, in one statement. */
export async function countVisibility(table: PgTable & { hide: PgColumn }): Promise<z.infer<typeof VisibilitySchema>> {
  const [row] = await DB.select({
    visible: sql`count(*) filter (where not ${table.hide})`.mapWith(Number),
    hidden: sql`count(*) filter (where ${table.hide})`.mapWith(Number),
  }).from(table as PgTable)
  return row
}
