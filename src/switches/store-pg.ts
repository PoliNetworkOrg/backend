import { eq, sql } from "drizzle-orm"
import type { DB } from "@/db"
import { switches as SWITCHES } from "@/db/schema/common/switches"
import type { SwitchStore } from "./service"

/** The switches' values in `common_switches`. */
export function createSwitchPgStore(db: typeof DB): SwitchStore {
  return {
    all: () => db.select().from(SWITCHES),
    find: async (name) => (await db.select().from(SWITCHES).where(eq(SWITCHES.name, name)))[0] ?? null,
    update: (name, decide) =>
      db.transaction(async (tx) => {
        await tx.execute(sql`set local lock_timeout = '5s'`)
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
