---
name: postgres-change
description: Change the database schema or add a migration safely. Use for any edit under src/db/schema or drizzle/, or a new index.
---

# PostgreSQL change

## Trigger

You change a table, column, index, view or trigger, or write a data migration.

## Inputs

- The schema change and the queries that rely on it.
- Whether the table is large or busy in production.

## Commands

1. Rebase on `origin/main` first. Edit `src/db/schema`, then `bun db:generate --name <name>`. Read the SQL.
2. `bun run test tests/drizzle-journal.test.ts`. If it fails after a rebase, delete the migration's `.sql`, snapshot
   and journal entry and generate it again; copy back any SQL you wrote by hand.
3. Run the fresh-install suites: `bun run agent:test-db -- tests/seed-db.test.ts`, then the area's
   `tests/*-postgres.test.ts`.
4. For an upgrade, apply the previous release's migrations to a disposable database, then yours, and run the area's
   fixture against it: `withMigrationDatabase(...)` with `migrateBefore(tag)`, then `migrateAll()`, in
   `tests/fixtures/migration-postgres.ts`. A fixture that needs the backend's `@/db` calls `migratedDb()` from
   `tests/fixtures/migrated-db.ts`: importing `@/db` never migrates.
5. For an index on a large table, check the plan with `EXPLAIN (ANALYZE, BUFFERS)` on synthetic data before and
   after. `CREATE INDEX CONCURRENTLY` cannot run inside the migration: register it for the pre-deploy step
   (`src/db/online-indexes.ts`, [migrations](../../../docs/operations/migrations.md)).
6. `bun run check:changed`. Schema changes run every suite and need a test database.

## Stop when

The journal test passes, fresh and upgrade runs pass, and the plan shows the index used for the query that needs it.

## Expected output

A new `drizzle/NNNN_<name>.sql`, a snapshot and one journal entry with a later `when`; passing PostgreSQL suites.

## Cleanup

`agent:test-db` removes its databases. Never run `db:push` or edit an applied migration.
