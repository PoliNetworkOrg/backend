/**
 * Which implementation drains the association mail outbox (`ASSOCIATION_DELIVERY_MODE`):
 * - `legacy`: today's `deliverAssociationMail()`, the default;
 * - `paused`: claims nothing, so that no process sends while implementations change over;
 * - `effect`: the `AssociationDelivery` service in the process runtime (src/runtime/association-delivery.ts).
 * Exactly one mode runs against a queue: never two senders side by side.
 */
export const ASSOCIATION_DELIVERY_MODES = ["legacy", "paused", "effect"] as const
export type AssociationDeliveryMode = (typeof ASSOCIATION_DELIVERY_MODES)[number]
