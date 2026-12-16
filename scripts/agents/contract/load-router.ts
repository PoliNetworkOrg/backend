import { plugin } from "bun"
import { type Column, getTableColumns, getTableName, isTable, type Table } from "drizzle-orm"

/**
 * Loads the app router without a database, Redis or server: `@/db` becomes an in-memory stand-in that answers every
 * query with the rows a fixture set for its table, and `@/server` an empty socket registry. Bun only (runtime plugin).
 */
export const fakeDb = {
  /** Rows each table returns, by SQL name. `execute` answers raw queries. */
  rows: {} as Record<string, unknown[]>,
  reset() {
    this.rows = {}
  },
}

/** A value of the column's type: what a row read from PostgreSQL would hold, without meaning anything. */
export function placeholder(column: unknown): unknown {
  const { dataType, enumValues } = (column ?? {}) as Partial<Column> & { enumValues?: string[] }
  if (enumValues?.length) return enumValues[0]
  switch (dataType) {
    case "number":
      return 1
    case "bigint":
      return 1n
    case "boolean":
      return false
    case "date":
      return new Date(0)
    case "json":
      return {}
    case "array":
      return []
    case "buffer":
      return new Uint8Array()
    default:
      return "x"
  }
}

/** One synthetic row per table, keyed like Drizzle returns it, for tests that need every table to answer. */
export function syntheticRows(tables: Record<string, unknown>): Record<string, unknown[]> {
  const rows: Record<string, unknown[]> = {}
  for (const table of Object.values(tables)) {
    if (!table || typeof table !== "object" || !isTable(table)) continue
    const columns = getTableColumns(table as Table)
    rows[getTableName(table as Table)] = [
      Object.fromEntries(Object.entries(columns).map(([key, column]) => [key, placeholder(column)])),
    ]
  }
  return rows
}

type QueryState = { table?: unknown; fields?: Record<string, unknown> }

function rowsFor(state: QueryState): unknown[] {
  const table = state.table
  const rows =
    table && typeof table === "object" && isTable(table) ? (fakeDb.rows[getTableName(table as Table)] ?? []) : []
  const fields = state.fields
  if (!fields) return rows
  // `select({ ... })` returns exactly the selected keys.
  return rows.map((row) =>
    Object.fromEntries(
      Object.entries(fields).map(([key, column]) => [key, (row as Record<string, unknown>)[key] ?? placeholder(column)])
    )
  )
}

/** A query builder that accepts any chain of calls and, awaited, returns the rows of the table it names. */
function query(state: QueryState): unknown {
  return new Proxy(() => {}, {
    get(_target, prop) {
      if (prop === "then")
        return (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) =>
          Promise.resolve(rowsFor(state)).then(resolve, reject)
      return (...args: unknown[]) => {
        if ((prop === "from" || prop === "update" || prop === "insert" || prop === "delete") && args[0])
          state.table = args[0]
        return query(state)
      }
    },
  })
}

const DB: unknown = new Proxy(
  {},
  {
    get(_target, prop) {
      if (prop === "transaction") return async (fn: (tx: unknown) => unknown) => fn(DB)
      if (prop === "execute") return async () => fakeDb.rows.execute ?? []
      if (prop === "query")
        return new Proxy(
          {},
          {
            get: (_t, name: string) => ({
              findMany: async () => fakeDb.rows[name] ?? [],
              findFirst: async () => (fakeDb.rows[name] ?? [])[0],
            }),
          }
        )
      if (prop === "then") return undefined
      if (typeof prop === "string" && prop.startsWith("select"))
        return (fields?: Record<string, unknown>) => query(fields && typeof fields === "object" ? { fields } : {})
      return (...args: unknown[]) => query({ table: args[0] })
    },
  }
)

let registered = false

export function registerFakes(): void {
  if (registered) return
  registered = true
  plugin({
    name: "agent-kit-contract-fakes",
    setup(build) {
      build.module("@/db", async () => {
        const [common, esign, tg, wa, web, views] = await Promise.all([
          import("@/db/schema/common"),
          import("@/db/schema/esign"),
          import("@/db/schema/tg"),
          import("@/db/schema/wa"),
          import("@/db/schema/web"),
          import("@/db/schema/views"),
        ])
        return {
          loader: "object",
          exports: {
            DB,
            SCHEMA: { COMMON: common.schema, ESIGN: esign.schema, TG: tg.schema, WA: wa.schema, WEB: web.schema },
            VIEWS: { GROUPS: views.views },
          },
        }
      })
      build.module("@/server", () => ({ loader: "object", exports: { WSS: {} } }))
      // Audit events go nowhere: the inventory never records anything.
      build.module("@/audit/store", () => ({ loader: "object", exports: { writeAuditEvent: async () => {} } }))
    },
  })
}

/** Synthetic settings, so that importing the router validates its environment without real credentials. */
export const SYNTHETIC_ENV: Record<string, string> = {
  NODE_ENV: "test",
  LOG_LEVEL: "silent",
  ENCRYPTION_KEY: "0".repeat(64),
  DB_HOST: "127.0.0.1",
  DB_PORT: "1",
  DB_USER: "contract",
  DB_PASS: "contract",
  DB_NAME: "contract",
}

export async function loadAppRouter() {
  // Real settings must not leak into the inventory, and a missing one must not stop it.
  for (const [key, value] of Object.entries(SYNTHETIC_ENV)) process.env[key] = value
  registerFakes()
  const [{ appRouter }, { schema }] = await Promise.all([import("@/routers"), import("@/db/schema")])
  return { appRouter, tables: schema as Record<string, unknown> }
}
