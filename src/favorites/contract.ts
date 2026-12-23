import { z } from "zod"

/** Far more than the dashboard has sections: it only keeps an account from filling the table. */
export const MAX_FAVORITES = 100

/**
 * A section of the dashboard, as Admin names it: `service/section` (`telegram/users`). The backend checks only the
 * format, so a new page in Admin needs no backend release.
 */
export const sectionSchema = z
  .string()
  .max(80)
  .regex(/^[a-z0-9-]+\/[a-z0-9-]+$/, "Give the section as service/section.")

/** The account's favorite sections, oldest first. */
export const favoritesSchema = z.object({ sections: z.string().array() })
export type Favorites = z.infer<typeof favoritesSchema>

export const setFavoriteInputSchema = z.object({ section: sectionSchema, favorite: z.boolean() })
export type SetFavoriteInput = z.infer<typeof setFavoriteInputSchema>
