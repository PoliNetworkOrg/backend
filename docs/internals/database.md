# Database

## Decision

PostgreSQL is the source of truth. The schema is TypeScript in [`src/db/schema`](../../src/db/schema). Drizzle Kit
generates each migration into [`drizzle`](../../drizzle) with a journal entry. Today
[`src/db/db.ts`](../../src/db/db.ts) applies pending migrations when the server imports it; plan lane A3 moves this to
one pre-deploy step.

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
- The PostgreSQL suites apply every migration to a fresh database: `tests/*-postgres.test.ts` and
  [`tests/seed-db.test.ts`](../../tests/seed-db.test.ts), with `SEED_TEST_DB_PORT` set. `bun run check:changed` fails
  when a change needs them and no test database is set.
- `bun run db:verify` (plan lane A3, pending) will apply fresh and upgrade migrations in isolated databases and print
  plans for affected fixtures. Until it lands, follow the
  [postgres-change](../../.agents/skills/postgres-change/SKILL.md) skill by hand.
