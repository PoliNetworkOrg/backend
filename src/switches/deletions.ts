import { type SQL, sql } from "drizzle-orm"
import { compiles } from "@/db/schema/regulations"
import { users } from "@/db/schema/tg/users"
import { postImages } from "@/db/schema/web/posts"
import { unseenProfiles, unusedCompileRefs, unusedCompiles, unusedPostImages } from "@/retention-rules"
import { type CancellableClient, runCancellable } from "@/runtime/sql"
import { endedMeasures } from "@/utils/audit-log"
import type { DeletingSwitchName } from "./registry"

/** How many records a switch would delete, with what they are, e.g. `{ count: 1234, unit: "Telegram profiles" }`. */
export type Deletion = { count: number; unit: string }
export type CountDeletion = () => Promise<Deletion>

const DEADLINES = { statementTimeoutMs: 10_000, lockTimeoutMs: 5_000 }

/**
 * What turning on each switch with `deletes: true` would delete if the whole nightly job ran now: what an earlier step of
 * it deletes keeps nothing. One without a count doesn't compile. Kept out of the registry, which imports nothing.
 */
export function createDeletions(client: CancellableClient, now = () => new Date()) {
  const count = async (unit: string, statement: SQL): Promise<Deletion> => {
    const signal = new AbortController().signal
    const [row] = await runCancellable<{ count: number }>(client, statement, { ...DEADLINES, signal })
    if (!row) throw new Error("the count returned no row")
    return { count: row.count, unit }
  }
  return {
    "tg-users-cleanup": () => {
      const at = now()
      const kept = sql`(${endedMeasures(at)}) is not true`
      return count(
        "Telegram profiles",
        sql`select count(*)::int as "count" from ${users} where ${unseenProfiles(at, kept)}`
      )
    },
    "regulations-compile-cleanup": () => {
      const at = now()
      const kept = sql`(${unusedCompileRefs(at)}) is not true`
      return count(
        "preview compiles",
        sql`select count(*)::int as "count" from ${compiles} where ${unusedCompiles(at, kept)}`
      )
    },
    "post-images-cleanup": () =>
      count("blog images", sql`select count(*)::int as "count" from ${postImages} where ${unusedPostImages(now())}`),
  } satisfies Record<DeletingSwitchName, CountDeletion>
}
