import { TRPCError } from "@trpc/server"
import { and, asc, eq, type SQL, sql } from "drizzle-orm"
import { mergedSubjects } from "@/db/schema/common/account-merges"
import { dashboardFavorites as favorites } from "@/db/schema/common/dashboard-favorites"
import { lockAccountMerge } from "@/idp/account-merge-lock"
import type { RegulationsDb } from "@/regulations/db"
import { type Favorites, MAX_FAVORITES, type SetFavoriteInput } from "./contract"

/** The account `sub` belongs to now: a session from before a merge keeps the old subject until its token expires. */
const accountOf = (sub: string): SQL<string> =>
  sql`coalesce((select ${mergedSubjects.intoSub} from ${mergedSubjects} where ${mergedSubjects.sub} = ${sub}), ${sub})`

/** Each account's favorite sections of the dashboard. Every method takes the `sub` of the account that calls. */
export function createFavoritesService(db: RegulationsDb) {
  const sectionsOf = async (reader: Pick<RegulationsDb, "select">, sub: string) => {
    const rows = await reader
      .select({ section: favorites.section })
      .from(favorites)
      .where(eq(favorites.sub, accountOf(sub)))
      .orderBy(asc(favorites.createdAt), asc(favorites.section))
    return rows.map((row) => row.section)
  }

  return {
    async list(sub: string): Promise<Favorites> {
      return { sections: await sectionsOf(db, sub) }
    },

    /** Adds or removes one section, and returns the favorites as they are now. Asking again changes nothing. */
    async set(sub: string, { section, favorite }: SetFavoriteInput): Promise<Favorites> {
      return db.transaction(async (tx) => {
        // Holds off a merge until this commits, so no row lands under the subject it retires (`applyFavoritesMerge`).
        await lockAccountMerge(tx, "shared")
        const before = await sectionsOf(tx, sub)
        if (before.includes(section) === favorite) return { sections: before }
        if (favorite) {
          if (before.length >= MAX_FAVORITES)
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: `An account can have at most ${MAX_FAVORITES} favorites.`,
            })
          await tx
            .insert(favorites)
            .values({ sub: accountOf(sub), section })
            .onConflictDoNothing()
        } else {
          await tx.delete(favorites).where(and(eq(favorites.sub, accountOf(sub)), eq(favorites.section, section)))
        }
        return { sections: await sectionsOf(tx, sub) }
      })
    },
  }
}
