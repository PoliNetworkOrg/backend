# Migrations and rollback

How schema changes reach production and how to back out a release. Owner of the schema, the journal and the migration
launcher: A3 (see the plan). This runbook describes the safe order; it does not replace reviewing each migration.

## Today

- Importing `@/db` never migrates. The server's startup (`src/server.ts`, the `database` step) applies the pending
  migrations while `DB_MIGRATE_ON_START` is true (the transitional default), through the runner of
  [migrations.md](migrations.md): under an advisory lock, online indexes first. A failing migration stops the new pod;
  with `maxUnavailable: 0` the old pod keeps serving.
- In every mode the startup then checks that the database has every migration of the build
  (`assertSchemaCompatible`) and fails before readiness if not.
- During a rollout two pods can run at once (one replica plus one surge). The lock makes one of them migrate; the
  other finds nothing pending.

Target: the versioned pre-deploy step (`db/deploy.js`) as an init container, with `DB_MIGRATE_ON_START=false` on the
API ([migrations.md](migrations.md#cutover)).

## Rules for a change

1. **Additive first.** New columns nullable or with defaults, new tables, new indexes. The previous release must keep
   working against the new schema, because it will, during the rollout and after a rollback.
2. **Never edit an applied migration**, never `db:push` against a shared database. Generate (`bun run db:generate`)
   after rebasing, read the SQL, check the journal timestamps increase, run `tests/drizzle-journal.test.ts`.
3. **Large tables**: build indexes `CONCURRENTLY` in a tracked pre-step outside a transaction (never inside the Drizzle
   batch), with a lock budget; verify `pg_index.indisvalid` and `indisready` before the regular migration validates the
   index. Drop an invalid build separately.
4. **Destructive steps** (drop, rename, type narrowing) only in a later release, after no deployed or rollback-target
   release reads the old shape.
5. Test a clean install and an upgrade from the previous release, on PostgreSQL 17 and 18.

## Deploy

1. Back up or confirm the latest restorable backup and its time.
2. Run the migration (today: the new pod at startup; target: the pre-deploy job). Watch for lock waits:

   ```sql
   select pid, wait_event_type, wait_event, state, now() - query_start as running, left(query, 80)
   from pg_stat_activity where datname = current_database() and state <> 'idle' order by running desc;
   ```

3. Watch the rollout: the new pod becomes ready (`/readyz` 200), error share per caller stays at baseline on the
   dashboard, `release` label switches.

## Roll back

- **Application first.** Roll the Deployment back to the previous image tag. Additive schema stays in place: the old
  release ignores new columns and tables.
- **Feature switches before code** when the change is behind one (`GROUP_SEARCH_MODE=live`,
  `ASSOCIATION_DELIVERY_MODE=paused`/`legacy`, Admin totals off). Revert consumers (Admin, Web, the bot) before server
  capabilities they call.
- **Schema rollback is a new forward migration**, reviewed like any other, and only for a change that breaks the old
  release. Remove an expensive index separately, after checking no running release uses it.
- **Data repair** from backup only on an isolated restore first; record the recovery time and the data-loss window.

## A failed migration

The new pod logs `[DB] Migration error` and exits; the old pod keeps serving. Do not retry blindly:

1. Read the error (lock timeout, duplicate object, invalid data).
2. Check what applied: compare the journal table (`drizzle.__drizzle_migrations`) with `drizzle/meta/_journal.json`.
   A `CONCURRENTLY` pre-step runs outside any transaction and can leave an invalid index behind.
3. Fix forward with a new migration, or roll the image back. Clean up an invalid index from a failed concurrent build
   before retrying.
