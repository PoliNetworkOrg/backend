/** Replaces quoted literals in plan text fields, keeping the plan's shape, costs, row counts and buffers. */
export function sanitizePlan(plan: unknown): unknown {
  if (Array.isArray(plan)) return plan.map(sanitizePlan)
  if (plan && typeof plan === "object")
    return Object.fromEntries(
      Object.entries(plan).map(([key, value]) => [
        key,
        typeof value === "string" ? value.replace(/'(?:[^']|'')*'/g, "'?'") : sanitizePlan(value),
      ])
    )
  return plan
}
