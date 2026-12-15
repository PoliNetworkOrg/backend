/**
 * Which implementation sends association mail, from `ASSOCIATION_DELIVERY_MODE`. Exactly one runs per queue:
 * - `legacy` (the default): the outbox in `mail-outbox.ts`. It never claims a row being dispatched or of unknown outcome.
 * - `paused`: nothing is claimed or sent. Closed mail is still deleted after its retention.
 * - `effect`: the `AssociationDelivery` service (`./service.ts`), with delivery states, a dispatch marker and fencing.
 *
 * Rollback is `paused`, then `legacy`: the quarantined `dispatching` and `unknown` rows stay where they are.
 */
export const ASSOCIATION_DELIVERY_MODES = ["legacy", "paused", "effect"] as const
export type AssociationDeliveryMode = (typeof ASSOCIATION_DELIVERY_MODES)[number]

/**
 * Unset or empty means `legacy`. Any other value that is not a mode means `paused`: a typo must never start a second
 * sender, nor silently keep the wrong one. `valid` is false then, for the caller to log.
 */
export function parseAssociationDeliveryMode(value: string | undefined): {
  mode: AssociationDeliveryMode
  valid: boolean
} {
  const trimmed = value?.trim().toLowerCase()
  if (!trimmed) return { mode: "legacy", valid: true }
  const mode = ASSOCIATION_DELIVERY_MODES.find((m) => m === trimmed)
  return mode ? { mode, valid: true } : { mode: "paused", valid: false }
}
