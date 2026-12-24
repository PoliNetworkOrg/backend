import { z } from "zod"

/**
 * What a dashboard total returns: a number, never a row, ciphertext or user data. Apart from `count.ts`, which opens the
 * database, for the routers whose service counts.
 */
export const CountSchema = z.object({ count: z.int().nonnegative() })
