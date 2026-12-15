import { z } from "zod"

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
 * The environment variable's schema, used by `src/env.ts`. Unset or blank means `legacy`; case and surrounding spaces are
 * ignored. Any other value fails the environment's validation, so the process does not start: a typo must never start a
 * second sender, nor silently keep the wrong one (during a rollout the previous pods keep serving).
 */
export const associationDeliveryModeEnv = z.preprocess(
  (value) => (typeof value === "string" ? value.trim().toLowerCase() || undefined : value),
  z.enum(ASSOCIATION_DELIVERY_MODES).default("legacy")
)
