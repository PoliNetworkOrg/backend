/**
 * `@/db` on a migrated database, for fixtures run in their own Bun process. Importing `@/db` never migrates (the API
 * migrates at startup, src/server.ts): this first applies the pending migrations with the runner the API's startup and
 * the pre-deploy job use (`runMigrations`, src/db/migrations.ts), on the database the DB_* variables name. Set them
 * before calling it.
 */
export async function migratedDb() {
  const { runMigrations } = await import("@/db/migrations")
  await runMigrations({ applicationName: "backend-test-fixture" })
  return import("@/db")
}
