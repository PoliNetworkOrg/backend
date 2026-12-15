import { type SQL, sql } from "drizzle-orm"
import type { AnyPgColumn, PgTableWithColumns, TableConfig } from "drizzle-orm/pg-core"

type ColNames<TC extends TableConfig> = Readonly<(keyof TC["columns"])[]>
type SetSQL<TC extends TableConfig> = Partial<Record<ColNames<TC>[number], SQL<unknown>>>

export function upsertMultipleSetSql<TC extends TableConfig>(
  table: PgTableWithColumns<TC>,
  columnsToUpdate: ColNames<TC>
): SetSQL<TC> {
  return columnsToUpdate.reduce<SetSQL<TC>>((acc, curr) => {
    acc[curr] = sql.raw(`excluded.${table[curr].name}`)
    return acc
  }, {})
}

export function lower(column: AnyPgColumn): SQL {
  return sql`lower(${column})`
}

/** The unique constraint a write violated (SQLSTATE 23505), looking through the driver's error wrappers. */
export function violatedUnique(error: unknown): string | null {
  for (let cause = error; cause && typeof cause === "object"; cause = (cause as { cause?: unknown }).cause)
    if ("errno" in cause && cause.errno === "23505" && "constraint" in cause) return String(cause.constraint)
  return null
}

/**
 * A list's new order, for one `UPDATE ... FROM` that saves it: each of `ids` with its index in the list as
 * `position`. The ids travel as a single array parameter, so the statement and its plan stay the same whatever the
 * list's length. They are bigints, as a lone id parameter would be, so an id beyond the integer range matches no row
 * instead of failing the statement. Reject duplicate ids first: PostgreSQL would update such a row once, with either
 * index.
 *
 * @example tx.update(T).set({ position: order.position }).from(order.source).where(eq(T.id, order.id))
 */
export function listOrder(ids: readonly number[]) {
  if (!ids.every(Number.isSafeInteger)) throw new TypeError("List ids must be safe integers")
  return {
    source: sql`unnest(${`{${ids.join(",")}}`}::bigint[]) WITH ORDINALITY AS list_order(id, ordinal)`,
    id: sql`list_order.id`,
    position: sql`list_order.ordinal - 1`,
  }
}
