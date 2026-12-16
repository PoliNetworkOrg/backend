# Database

## Decision

PostgreSQL is the source of truth. The schema is TypeScript in [`src/db/schema`](../../src/db/schema). Drizzle Kit
generates each migration into [`drizzle`](../../drizzle) with a journal entry. One runner
([`src/db/migrator.ts`](../../src/db/migrator.ts)) applies them, under an advisory lock, with large indexes built online
first: the pre-deploy step `bun run db:deploy` (`db/deploy.js` in the image), and the server's startup while
`DB_MIGRATE_ON_START` is true. The server checks the schema before it reports ready. Importing
[`src/db/db.ts`](../../src/db/db.ts) never migrates. See [Database migrations in
deployment](../operations/migrations.md).

## Invariant

- A migration, once applied anywhere, never changes. Fix forward with a new one.
- Each journal entry's `when` is later than the previous one. Drizzle skips a migration whose `when` is not later than
  the newest one a database applied, so a renumbered migration that keeps its old `when` passes CI and is skipped in
  production.
- Schema changes go through `bun db:generate`. `db:push` changes a database without a migration.
- `CREATE INDEX CONCURRENTLY` cannot run inside the migration transaction. Ship it as a tracked pre-step and verify
  `pg_index.indisvalid` before relying on it.

## Where it is enforced

- [`tests/drizzle-journal.test.ts`](../../tests/drizzle-journal.test.ts) fails on an out-of-order or misnumbered journal
  and prints how to regenerate.
- The PostgreSQL suites apply every migration to a fresh database (`migratedDb()` in
  [`tests/fixtures/migrated-db.ts`](../../tests/fixtures/migrated-db.ts)): `tests/*-postgres.test.ts` and
  [`tests/seed-db.test.ts`](../../tests/seed-db.test.ts), with `SEED_TEST_DB_PORT` set. `bun run check:changed` fails
  when a change needs them and no test database is set.
- [`tests/migration-deploy-postgres.test.ts`](../../tests/migration-deploy-postgres.test.ts) runs a fresh install and
  an upgrade with data through the runner. For an area's own upgrade, `withMigrationDatabase(...).migrateBefore(tag)`
  in [`tests/fixtures/migration-postgres.ts`](../../tests/fixtures/migration-postgres.ts) gives a database on the
  previous release. `bun run db:deploy -- --check` tells whether a database has every migration of the checkout. The
  [postgres-change](../../.agents/skills/postgres-change/SKILL.md) skill lists the steps.
