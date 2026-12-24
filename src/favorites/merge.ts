import { and, eq, inArray } from "drizzle-orm"
import { dashboardFavorites as favorites } from "@/db/schema/common/dashboard-favorites"
import type { RegulationsTx } from "@/regulations/db"

/**
 * Follows an account merge in PoliNetwork Auth (see `applyAccountMerge`): what `from` starred is added to `into`'s
 * favorites, each keeping when it was starred; a section both starred stays `into`'s. Returns how many `from` had.
 * Applying it again changes nothing.
 */
export async function applyFavoritesMerge(tx: RegulationsTx, merge: { from: string; into: string }): Promise<number> {
  const shared = await tx
    .delete(favorites)
    .where(
      and(
        eq(favorites.sub, merge.from),
        inArray(
          favorites.section,
          tx.select({ section: favorites.section }).from(favorites).where(eq(favorites.sub, merge.into))
        )
      )
    )
    .returning({ section: favorites.section })
  const moved = await tx
    .update(favorites)
    .set({ sub: merge.into })
    .where(eq(favorites.sub, merge.from))
    .returning({ section: favorites.section })
  return shared.length + moved.length
}
