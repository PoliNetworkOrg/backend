import { z } from "zod"

/**
 * The main PostgreSQL database's settings, shared by the backend's environment (src/env.ts) and the pre-deploy
 * migration (src/db/deploy.ts), which reads only these so its job or init container needs nothing else.
 */
export const DATABASE_ENV = {
  DB_HOST: z.string().min(1),
  DB_PORT: z.coerce.number().min(1).max(65535).default(5432),
  DB_USER: z.string().min(1),
  DB_PASS: z.string().min(1),
  DB_NAME: z.string().min(3).default("polinetwork_backend"),
}

/** `"true"` or `"false"`, as Kubernetes passes it; `z.coerce.boolean()` would read "false" as true. */
export const booleanEnv = (fallback: boolean) =>
  z
    .enum(["true", "false"])
    .optional()
    .transform((value) => (value === undefined ? fallback : value === "true"))
