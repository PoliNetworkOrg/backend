import type { SQL as DrizzleSQL } from "drizzle-orm"
import { PgDialect } from "drizzle-orm/pg-core"

/** The part of Bun's SQL client this uses: a transaction whose queries can be cancelled on the server. */
export type CancellableClient = {
  begin<T>(work: (tx: CancellableTransaction) => Promise<T>): Promise<T>
}
export type CancellableTransaction = {
  unsafe(query: string, params?: unknown[]): PromiseLike<unknown> & { cancel(): unknown }
}

export type Deadlines = {
  /** `statement_timeout` for the transaction's statements, in milliseconds. */
  readonly statementTimeoutMs: number
  /** `lock_timeout`: how long a statement may wait for a row or table lock. */
  readonly lockTimeoutMs: number
}

const dialect = new PgDialect()

/**
 * Runs one statement in its own transaction, with transaction-local deadlines, and cancels it on the server when
 * `signal` aborts: PostgreSQL stops the statement and the transaction rolls back. A timeout that only stops awaiting the
 * promise would leave the statement running.
 *
 * `first` runs before it in the same transaction, under the same deadlines: a lock taken there is held before
 * `statement` takes its snapshot, so it sees what the lock's previous holder committed.
 */
export async function runCancellable<Row>(
  client: CancellableClient,
  statement: DrizzleSQL,
  options: Deadlines & { readonly signal: AbortSignal; readonly first?: DrizzleSQL }
): Promise<Row[]> {
  const { signal } = options
  signal.throwIfAborted()
  return client.begin(async (tx) => {
    // Integers only, validated here: SET takes no bind parameters.
    await tx.unsafe(`set local statement_timeout = ${integer(options.statementTimeoutMs)}`)
    await tx.unsafe(`set local lock_timeout = ${integer(options.lockTimeoutMs)}`)
    if (options.first) await cancellable(tx, options.first, signal)
    return (await cancellable(tx, statement, signal)) as Row[]
  })
}

async function cancellable(tx: CancellableTransaction, statement: DrizzleSQL, signal: AbortSignal) {
  signal.throwIfAborted()
  const { sql, params } = dialect.sqlToQuery(statement)
  const query = tx.unsafe(sql, params)
  // Returns nothing: Bun treats a Query returned from an event listener as unhandled once it rejects.
  const cancel = () => {
    query.cancel()
  }
  signal.addEventListener("abort", cancel, { once: true })
  try {
    return await query
  } finally {
    signal.removeEventListener("abort", cancel)
  }
}

function integer(value: number) {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`Expected a non-negative integer, got ${value}`)
  return value
}
