import { drizzle } from "drizzle-orm/pg-proxy"

/**
 * A database that answers every statement with no rows and records the SQL it was sent, for budgets that count
 * queries without PostgreSQL or timing (e.g. "the course list is one SQL read"). Pass `db` where code takes a Drizzle
 * database or transaction. Transactions run inline and record `begin`/`commit`, as pg_stat_statements counts them.
 */
export function createQueryCounter() {
  const statements: string[] = []
  const proxy = drizzle(async (sql) => {
    statements.push(sql)
    return { rows: [] }
  })
  const db: typeof proxy & { transaction: <T>(fn: (tx: typeof db) => Promise<T>) => Promise<T> } = Object.assign(
    Object.create(proxy),
    {
      transaction: async <T>(fn: (tx: typeof db) => Promise<T>): Promise<T> => {
        statements.push("begin")
        try {
          const result = await fn(db)
          statements.push("commit")
          return result
        } catch (error) {
          statements.push("rollback")
          throw error
        }
      },
    }
  )
  return {
    db,
    statements,
    get count() {
      return statements.length
    },
    reset: () => {
      statements.length = 0
    },
  }
}
