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
