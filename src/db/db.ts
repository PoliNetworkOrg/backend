import { drizzle } from "drizzle-orm/bun-sql"
import { env } from "@/env"
import { logger } from "@/logger"
import { runMigrations } from "./migrations"
import { schema } from "./schema"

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

// Transitional: until the deployment runs the pre-deploy migration (db/deploy.js, docs/operations/migrations.md),
// importing the database migrates it, as before, but through the runner: under the migration lock, with the online
// indexes built first. DB_MIGRATE_ON_START=false leaves it to the pre-deploy step; the API then only checks the schema
// (assertSchemaCompatible in ./migrations). Tests and scripts that import the database rely on the default.
if (env.DB_MIGRATE_ON_START) {
  await runMigrations({ applicationName: "backend-migrate-on-start" })
    .then((report) =>
      logger.info(
        {
          applied: report.applied,
          indexes: report.indexes.map(({ name, outcome, durationMs }) => ({ name, outcome, durationMs })),
          ms: report.durationMs,
        },
        "[DB] Migration completed"
      )
    )
    .catch((err) => {
      logger.error({ err }, "[DB] Migration error")
      throw err
    })
}
