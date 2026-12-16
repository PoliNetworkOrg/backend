# Database migrations in deployment

Until now every backend process applied pending migrations when it imported the database (`src/db/db.ts`), inside
its startup. That had three problems:

- **Pods could race.** Two pods starting together both migrated.
- **Large indexes blocked writes.** A plain `CREATE INDEX` on a large table blocked writes for the whole build.
- **Slow migrations restarted the pod.** A migration slower than the startup probe was killed and rolled back, then
  retried on every restart.

Migrations now run **once per release, before the new API starts**, in a pre-deploy step. The API only checks that
the schema is new enough.

## What the pre-deploy step does

`bun run db/deploy.js` in the backend image, or `bun run db:deploy` from a checkout. The code is in
`src/db/deploy.ts`, `src/db/migrator.ts` and `src/db/online-index-builder.ts`.

1. **Lock.** It takes a session-level PostgreSQL advisory lock (`MIGRATION_LOCK_KEY`). A second runner (another pod,
   a retried job) waits for it, up to 10 minutes, then finds nothing pending. To find the holder:
   `SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND classid = 80 AND objid = 1313687879`.
2. **Online indexes.** It builds the indexes of pending migrations online (see below): `CREATE INDEX CONCURRENTLY`,
   outside any transaction, while writes go on.
3. **Migrations.** It applies the pending migrations in **one transaction**, exactly as Drizzle does. It writes the
   same rows to `drizzle.__drizzle_migrations`, so `drizzle-kit migrate` and the runner stay interchangeable. A
   failure rolls the whole batch back: the database stays on the previous release's schema, which keeps serving.
4. **Check.** It checks that the database now has every migration of this build, then exits 0. On any failure it
   exits 1.

It runs on a connection of its own, whose settings never reach the API's pool:

| Setting | Default | Flag | Why |
| --- | --- | --- | --- |
| `statement_timeout` per migration statement | `15min` | `--statement-timeout` | Room for a backfill, a bound for a runaway |
| `lock_timeout` per migration statement | `5s` | `--lock-timeout` | The lock budget: while a migration queues for a table lock, every later query on that table queues behind it |
| Batch attempts after a lock timeout or deadlock | 4, waiting 5 s, 10 s, 15 s | none | A busy table fails the attempt; the batch rolls back whole and runs again |
| Wait for another runner's lock | 600 s | `--lock-wait-seconds` | |
| `client_connection_check_interval` (PostgreSQL 14+) | `5s` | none | A runner killed mid-statement has its statement cancelled and its lock released within seconds |

The runner restores both timeouts after every migration. Before, `0019` ran `SET LOCAL statement_timeout = '5s'`
and `lock_timeout = '500ms'`, which lasted until the batch committed. On a fresh install they applied to every later
migration, and under load they once cancelled an unrelated `CREATE TABLE`.

Other modes:

- `--check` is read-only. It exits 0 when the database has every migration of this build and 2 when it lacks some.
- `--indexes-only` only builds the online indexes, e.g. at a quiet time ahead of a release.
- The step reads only `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASS`, `DB_NAME` and `LOG_LEVEL`.

## What the API does at startup

| `DB_MIGRATE_ON_START` | The `database` step of `src/server.ts` | Who migrates |
| --- | --- | --- |
| `true` (**default, transitional**) | Runs `migrateOnStart()` (`runMigrations()`, logged): the same runner, locked, online indexes first | Every process, serialized by the lock: the first migrates, the others find nothing pending |
| `false` | Migrates nothing | The pre-deploy step |

Importing `@/db` never migrates: it only builds the pool's handle. Scripts and test fixtures call `runMigrations()`
themselves (see [Local development and tests](#local-development-and-tests)).

The values are `"true"` and `"false"`, read with an explicit parser: `z.coerce.boolean()` would turn `"false"` into
true.

`src/server.ts` calls, from `src/db/migrations.ts`, in its `database` step:

- `await migrateOnStart()` only when `env.DB_MIGRATE_ON_START` is true, before the API's pool opens. It returns
  `{ applied, attempts, indexes, compatibility, lockWaitMs, durationMs }` and logs `[DB] Migration completed`.
- `await assertSchemaCompatible({ client: DB.$client })` before the process reports ready, **in every mode**:
  - It throws `SchemaIncompatibleError`, which lists the pending tags, when the database lacks a migration of this
    build. Never migrate in response; report not ready and keep checking.
  - It is read-only (one `SELECT`) and passes when the database is ahead of the build (a rollback to an older image).
  - Once it passes it keeps passing, so a readiness check may cache the success.
  - `checkSchemaCompatibility()` returns the same result without throwing:
    `{ compatible, database, build, pending, ahead }`.
  - A failed check fails the `database` step: the pool is closed, nothing else starts, and the process exits 1 with
    `SchemaIncompatibleError` in the startup failure log. The pod restarts and checks again.

A new pod whose check fails never becomes ready. With `maxUnavailable: 0` the old pod keeps serving: a failed upgrade
leaves the old API up.

## Online indexes: the CONCURRENTLY pre-step

A plain `CREATE INDEX` holds a SHARE lock on the table until the migration batch commits. `CREATE INDEX CONCURRENTLY`
does not block writes, but it cannot run inside a transaction, and Drizzle's batch is one. So:

- The index is registered in `src/db/online-indexes.ts`: name, table, the exact `USING ...` text as
  `pg_get_indexdef` prints it, and the owning migration. `tests/online-indexes.test.ts` checks the wiring.
- The owning migration is a guarded `DO` block (see `drizzle/0074_tg_messages_author_timestamp.sql` and
  `0077_tg_audit_log_target_type.sql`):
  - It keeps an identical index that is valid and ready.
  - It refuses a same-name index with another definition, and an invalid one.
  - Only when no index exists (a fresh install: empty table) does it run a plain `CREATE INDEX`.
- **Never put `CONCURRENTLY` in a migration file.**
- Register only indexes on tables and columns that the previous release already has. Otherwise the pre-step skips
  the index and its migration builds it.

Registered now:

| Index | Definition | Migration |
| --- | --- | --- |
| `tg_messages_author_timestamp_idx` | `btree (author_id, "timestamp" DESC)` | `0074` |
| `tg_audit_log_target_type_idx` | `btree (target_id, type)` | `0077` |

For each index whose migration is pending, the pre-step does one of these:

| Found | Outcome |
| --- | --- |
| No table yet (fresh install) | Skipped; the migration creates the index on the empty table |
| Same name, other definition, other table, or not an index | **Refused** (`UnexpectedIndexError`), never touched |
| The exact index, `indisvalid` and `indisready` | Kept |
| The exact index, invalid, being built by another session | **Refused** (`IndexBuildInProgressError`) |
| The exact index, invalid (an interrupted build) | Dropped with `DROP INDEX CONCURRENTLY` as its own step, then built again |
| None | Built with `CREATE INDEX CONCURRENTLY` |

How a build runs:

- **Lock budget.** `lock_timeout` is `30s` (`--index-lock-timeout`).
- **Retries.** After a lock timeout or deadlock it retries 3 times, waiting 15 s, then 30 s. Each retry first drops
  the invalid index the failed attempt left.
- **Progress.** Every 10 s it logs `pg_stat_progress_create_index`: the phase, blocks and tuples, and in a
  `waiting for ...` phase, the pid and transaction start of the session it waits for.
- **Bound.** One build may take at most `3h` (`--index-statement-timeout`).
- **Verification.** Afterwards the definition must equal the expected `pg_get_indexdef` text, and `indisvalid` and
  `indisready` must be true. Only then does the batch run.
- **Tracking.** Every outcome (`built`, `kept`, `cleaned`, `failed`, with the error) is appended to
  `drizzle.__online_index_builds`.

**The lock budget also covers long transactions.** A concurrent build waits for every transaction that writes to the
table, and then for **every transaction in the database that holds an older snapshot**, even one that only reads
another table. These waits count against `lock_timeout` (verified on PostgreSQL 17 and 18). A report or a sweep
running longer than the budget therefore fails the attempt, which is retried. Give the budget more than your longest
transaction, or run `--indexes-only` at a quiet time.

While such a transaction lasts, even the cleanup cannot drop the invalid index. Out of attempts, the step exits 1, and
the next run drops the index first. To drop it by hand: `DROP INDEX CONCURRENTLY <name>`. An invalid index costs
writes but is never read.

### Rehearsal

`scripts/rehearse-migration-deploy.ts --port <port>` runs the rehearsal on a disposable server:

1. It creates a database at the previous release's schema and fills it with synthetic messages and moderation
   records.
2. It clones it twice and migrates both clones with writers inserting into `tg_messages` and `tg_audit_log`
   throughout: one through the runner, one through the old path (Drizzle's `migrate()`, plain `CREATE INDEX` inside
   the batch).
3. It reports write latency and stalls, build progress, and the audit-log reads.

Results with 4 writers:

| Run | Runner: author index | Runner: writes during | Old path |
| --- | --- | --- | --- |
| PG 18, 3,000,000 messages (936 MB), 300,000 records | Built online in 1.5 s, every phase reported | 1,452/s, p99 7.4 ms, longest stall 27 ms (baseline max 29 ms) | Writers on both tables stalled **1,240 ms** |
| PG 17, 500,000 messages | Built in 0.28 s | Longest stall 20 ms | Writers stalled 320 ms |

With 300,000 records, the audit index changes lane A6's reads (PG 17 and 18 alike):

- **Retention sweep selection:** over 60 s (timeout) without the index, 0.41 s with it.
- **One target's moderation history:** 19 ms and 3,183 buffers without it, 0.1 ms and 15 buffers with it.

## Deployment proposal (polinetwork-cd)

This is a proposal; that repository is not changed here. Today:

- `apps/backend/deployment.yaml` runs one replica, `RollingUpdate` with `maxUnavailable: 0` and `maxSurge: 1`.
- The startup probe is a TCP check on port 3000: 30 × 2 s, so **60 s**.
- `clusters/k3s/apps/backend.yaml` (a Flux `ResourceSet`) pins every `ghcr.io/polinetworkorg/backend` image to the
  current digest. Its `backend` Kustomization has `wait: true` and `timeout: 5m`, and `regulations-collab` depends on
  it.

The port opens only after the startup migration, so the startup probe kills any migration slower than 60 s.

### Option A (recommended now): an init container

Add to the backend pod in `apps/backend/deployment.yaml`:

```yaml
      initContainers:
        - name: migrate
          image: ghcr.io/polinetworkorg/backend:latest # Flux's images override pins it to the API's digest
          command: ["bun", "run", "db/deploy.js"]
          env:
            - { name: DB_NAME, value: "polinetwork_backend" }
            - { name: DB_HOST, value: "postgres-service.postgres.svc.cluster.local" }
            - { name: DB_PORT, value: "5432" }
            - name: DB_USER
              valueFrom: { secretKeyRef: { name: azure-kv, key: db-user } }
            - name: DB_PASS
              valueFrom: { secretKeyRef: { name: azure-kv, key: db-pass } }
            - { name: LOG_LEVEL, value: "info" }
          resources:
            requests: { cpu: "20m", memory: "128Mi" }
            limits: { memory: "256Mi" }
```

Then, in the `backend` container, set `DB_MIGRATE_ON_START: "false"` (cutover step 3).

- **Not subject to probes.** Init containers run before probes start. The new pod waits in `Init` while the old pod
  serves.
- **Failure leaves the old API serving.** The new pod goes to `Init:Error`/`CrashLoopBackOff`, the rollout stalls
  (`progressDeadlineSeconds`, 600 s by default, marks it failed), and with `maxUnavailable: 0` the old pod keeps
  serving.
- **Restarts are cheap.** Every pod start runs it: the lock, one `SELECT`, exit 0.
- **Same image.** The images override in the ResourceSet rewrites init containers too, so the step always runs the
  API's own build.
- **Only the backend pod.** Do not add it to `regulations-collab`; it waits for `backend` already.

### Option B (several replicas, or to decouple): a Flux-managed Job

1. Add `apps/backend-migrate/job.yaml`: a `Job` running the same command and environment, with
   `restartPolicy: Never`, `backoffLimit: 1`, `activeDeadlineSeconds: 3600` and `ttlSecondsAfterFinished: 86400`.
2. Add a third Kustomization `backend-migrate` to the ResourceSet with the same `images` override, `force: true` (a
   Job's template is immutable, so Flux recreates it for each new digest), `wait: true` and `timeout: 60m`.
3. Make `backend` `dependsOn: backend-migrate`.

A failed Job leaves `backend-migrate` not ready. Flux then does not apply the new Deployment, and the old API keeps
serving. This keeps migrations out of pod starts entirely, at the cost of one more Kustomization to watch.

### Cutover

1. **This release:** nothing changes in CD.
   - `DB_MIGRATE_ON_START` defaults to true, so the API migrates at startup through the runner: locked, with
     `tg_messages_author_timestamp_idx` and `tg_audit_log_target_type_idx` built online first. It still runs inside
     the 60 s startup budget.
   - **Release gate.** Measure the production table first:
     `SELECT count(*), pg_size_pretty(pg_total_relation_size('tg_messages')) FROM tg_messages`.
   - If the build could approach 60 s (the rehearsal built 3,000,000 rows in 1.5 s), prebuild ahead of the rollout:
     run the new image once with `bun run db/deploy.js --indexes-only` (a one-off pod with the init container's
     environment). Then the startup only adopts the indexes.
2. **Done in the integration (lanes A1 and A3b):**
   - `src/server.ts` calls `assertSchemaCompatible()` before it reports ready, and exposes readiness over HTTP
     (`/readyz`).
   - The deployment's readiness probe moves from `tcpSocket` to that endpoint (polinetwork-cd).
3. **CD change:** add the init container (Option A) and set `DB_MIGRATE_ON_START=false` on the API container, in the
   same commit.
4. **A later release:** default `DB_MIGRATE_ON_START` to false. Once no deployment depends on it, remove the
   startup migration from `src/server.ts`.

### Rollback

- **Image rollback** (an older release on a newer schema): all of `0074`–`0077` are additive, and the check passes
  on a database ahead of the build.
- **Switch rollback:** remove the init container and set `DB_MIGRATE_ON_START=true` (or unset it). The startup
  migration takes over, with the same runner and lock.
- **Schema:** leave it in place. If an index must go, drop it online with `DROP INDEX CONCURRENTLY
  tg_audit_log_target_type_idx`. Do not delete rows from `drizzle.__drizzle_migrations`: the next deploy would run
  the migration again.
- **`drizzle.__online_index_builds`** is bookkeeping only. It can stay, or be dropped.

## Local development and tests

- `bun dev` migrates at startup, as before (`DB_MIGRATE_ON_START` defaults to true). `bun run seed:db` migrates
  first too.
- `bun run db:deploy` is the production path, against the database in `.env`. `bun run db:deploy --check` tells
  whether it is up to date.
- `bun db:migrate` (`drizzle-kit migrate`) still works and records the same rows. It has no lock, no online indexes
  and no timeout reset. If it fails on a fresh database with `canceling statement due to statement timeout`, use
  `bun run db:deploy`.
- Importing `@/db` never migrates. Fixtures get a migrated database with `migratedDb()` from
  `tests/fixtures/migrated-db.ts` (the runner, then `@/db`); `tests/seed-db.test.ts` runs `src/db/deploy.ts`.
  `tests/fixtures/migration-postgres.ts` migrates with
  drizzle-orm's `migrate()`, for upgrades from a given migration. It exposes `connection` and `folderBefore(tag)` for
  the runner.
- Migration tests skip without `SEED_TEST_DB_PORT`:
  - `tests/migration-deploy-postgres.test.ts`: the runner, the lock, the timeouts and every pre-step outcome.
  - `tests/tg-messages-chat-order-postgres.test.ts`
  - `tests/tg-messages-index-postgres.test.ts`
- The journal rules still hold: `when` must increase (`tests/drizzle-journal.test.ts`). Never edit an applied
  migration, and never `db:push`.
