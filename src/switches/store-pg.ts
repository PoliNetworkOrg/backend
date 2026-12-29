import { eq, type SQL, sql } from "drizzle-orm"
import type { DB } from "@/db"
import { switches as SWITCHES } from "@/db/schema/common/switches"
import { runCancellable } from "@/runtime/sql"
import { SWITCHES as REGISTRY, type SwitchName } from "./registry"
import type { StoredSwitch, SwitchStore } from "./service"

/** How long PostgreSQL may take for one statement, the wait for a lock included. */
const STATEMENT_LIMIT_MS = 2_000

/** The switches' values in `common_switches`. */
export function createSwitchPgStore(db: typeof DB): SwitchStore {
  const read = (signal: AbortSignal, where = sql``) =>
    runCancellable<StoredSwitch>(db.$client, selectWhere(where), {
      statementTimeoutMs: STATEMENT_LIMIT_MS,
      lockTimeoutMs: STATEMENT_LIMIT_MS,
      signal,
    })
  return {
    all: (signal) => read(signal),
    find: async (name, signal) => (await read(signal, sql`WHERE ${SWITCHES.name} = ${name}`))[0] ?? null,
    update: (name, decide) =>
      db.transaction(async (tx) => {
        await tx.execute(sql`set local statement_timeout = ${sql.raw(String(STATEMENT_LIMIT_MS))}`)
        // One change at a time. A row lock would not do: two first changes of a switch have no row to lock. Changes are
        // rare, and reading goes on meanwhile.
        await tx.execute(sql`lock table ${SWITCHES} in share row exclusive mode`)
        const [current = null] = await tx.select().from(SWITCHES).where(eq(SWITCHES.name, name))
        const next = decide(current)
        if (!next) return current
        await tx
          .insert(SWITCHES)
          .values({ name, ...next })
          .onConflictDoUpdate({ target: SWITCHES.name, set: next })
        return { name, ...next }
      }),
  }
}

/**
 * The stored value, read by the caller's own transaction: for writes that must not depend on the value in memory, a few
 * seconds old. It throws when it can't be read.
 */
export async function readSwitch(reader: Pick<typeof DB, "select">, name: SwitchName): Promise<boolean> {
  const [row] = await reader.select({ on: SWITCHES.on }).from(SWITCHES).where(eq(SWITCHES.name, name))
  return row?.on ?? REGISTRY[name].default
}

const selectWhere = (where: SQL) => sql`SELECT ${SWITCHES.name} AS "name", ${SWITCHES.on} AS "on",
  ${SWITCHES.reason} AS "reason", ${SWITCHES.changedBy} AS "changedBy", ${SWITCHES.changedAt} AS "changedAt"
  FROM ${SWITCHES} ${where}`
