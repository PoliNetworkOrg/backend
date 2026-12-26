import type { DeletingSwitchName } from "./registry"

/** How many records a switch would delete, with what they are, e.g. `{ count: 1234, unit: "Telegram profiles" }`. */
export type Deletion = { count: number; unit: string }
export type CountDeletion = () => Promise<Deletion>

/**
 * What turning on each switch with `deletes: true` would delete now. One without a count doesn't compile. Kept out of
 * the registry, which must not import the code that deletes (`src/retention.ts` reads the switches).
 */
export const DELETIONS = {} satisfies Record<DeletingSwitchName, CountDeletion>
