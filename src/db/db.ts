import { drizzle } from "drizzle-orm/bun-sql"
import { env } from "@/env"
import { schema } from "./schema"

/**
 * The backend's Drizzle handle on its one PostgreSQL pool. Importing it connects lazily and never migrates: the API
 * migrates at startup while `DB_MIGRATE_ON_START` is true, and checks the schema in every mode (src/server.ts, with
 * `migrateOnStart` and `assertSchemaCompatible` from ./migrations). Scripts and test fixtures that need a migrated
 * database call `runMigrations` from ./migrations first, or run `bun run db:deploy`.
 */
export const db = drizzle({
  connection: {
    database: env.DB_NAME,
    host: env.DB_HOST,
    port: env.DB_PORT,
    user: env.DB_USER,
    password: env.DB_PASS,
    ssl: false,
  },
  schema,
})
