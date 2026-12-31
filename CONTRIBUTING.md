# Contributing to the PoliNetwork backend

This guide gets a development environment ready for the backend. The [README](README.md) explains how the backend
works: authentication, People, the audit log and the e-signing service.

The dashboard's tRPC calls need a bearer token. For local API work, [connect to Auth](#connect-it-to-auth) or
[use the local stand-in](#or-use-the-stand-in-for-auth). Tests use their own authentication fixtures.

## Prerequisites

- **Git**.
- **[Bun](https://bun.sh)** 1.4.4 or newer, as declared in `package.json`.
- **Docker** with Compose, for the local PostgreSQL and Redis.
- **OpenSSL**, to generate the local encryption key.
- **curl**, for the stand-in smoke check.
- **Node** 22 for the key-generation command when [connecting to Auth](#connect-it-to-auth).

## Set up the backend

```sh
git clone git@github.com:PoliNetworkOrg/backend.git
cd backend
bun install
cp .env.example .env
docker compose up -d --wait
```

`compose.yaml` starts PostgreSQL on `localhost:55433` and Redis on `localhost:56379`, reachable only from your machine.

Run `openssl rand -hex 32` and put the result in `ENCRYPTION_KEY` in `.env`. Bun loads this file automatically. The
template already matches the Compose services. See `src/env.ts` for supported settings.

Then apply the migrations and start the server:

```sh
bun db:migrate
bun dev
```

The backend listens on **http://localhost:3000**. Without the Auth settings below it logs
`Token authentication is not configured: every request is rejected` and rejects protected API calls.

Optionally, fill the database with sample data (Telegram users, groups and messages, course groups and labels, website
content, reports, audit log entries and grants) in a disposable local database:

```sh
bun run seed:db
```

The default seed fills empty tables and uses retained Telegram users and groups as references. Use `bun run seed:db --force`
only on a disposable database. It can truncate populated Telegram tables with `CASCADE` and clear data in other tables.

Microsoft 365 is optional: without `AZURE_TENANT_ID`, `AZURE_CLIENT_ID` and `AZURE_CLIENT_SECRET` the Azure routes use a
seeded in-memory directory, reset at every restart, and the e-signing service uses in-memory drives.
The short links of the groups and the blog are the same: without `POLINETCC_API_URL` and a token they use an in-memory shortener.

## Connect it to Auth

Follow steps 1–3 of [Connect the local stack](https://github.com/PoliNetworkOrg/auth/blob/main/CONTRIBUTING.md#connect-the-local-stack)
to start Auth, generate the key and register the backend. Then enable the corresponding settings in the backend's `.env`:

```sh
IDP_PUBLIC_URL=http://localhost:3003
# The same identifiers as in Auth's .env.local.
OAUTH_BACKEND_RESOURCE_URI=https://backend.internal.polinetwork.org
OAUTH_INTERNAL_RESOURCE_URI=https://localhost:3003/api/internal
# The backend application registered in Auth, and the private key generated for it.
OAUTH_BACKEND_CLIENT_ID=
OAUTH_BACKEND_PRIVATE_JWK=
```

Start `bun dev`, or restart it if already running. A watch restart does not reload `.env`. The backend verifies tokens
from local Auth and pulls its access snapshot every 30 seconds. When configured, Auth's `OAUTH_BACKEND_EVENTS_URL`
also triggers a refresh on access changes. Continue with step 4 of the Auth guide to register and start the dashboard.

### Or use the stand-in for Auth

When your work doesn't touch Auth itself, `scripts/regulations/dev-idp.ts` can take its place on
http://localhost:4300. It serves the keys and the access snapshot for a fixed set of accounts and gives out tokens for
them, so you register nothing:

1. Run `bun scripts/regulations/dev-idp.ts env` and copy its output into `.env`, replacing any existing IdP settings
   for those keys. Keep the generated private key local.
2. Run `bun scripts/regulations/dev-idp.ts serve` in its own terminal, then start or restart `bun dev`.
3. In a backend terminal, mint a token and call the authenticated `me.access` procedure:

   ```sh
   token=$(bun run regulations:token dev-admin)
   curl -fsS -H "Authorization: Bearer $token" http://localhost:3000/api/trpc/me.access
   unset token
   ```

   Expect `sub` to be `dev-admin`, `stale` to be `false`, and `permissions` to contain `admin:access`, `people:read`
   and `tg:users:read`. If the snapshot is still loading, retry after a few seconds. The token is valid for two hours.

Use the same token in [Admin's token-backed agent mode](https://github.com/PoliNetworkOrg/admin/blob/main/CONTRIBUTING.md#agent-mode-with-backend-data).

The accounts are in `scripts/regulations/dev-accounts.json`, and [`docs/regulations-dev.md`](docs/regulations-dev.md)
lists their permissions. They were made for the regulations editor, so they hold few others: `dev-admin` has only
`admin:access`, `people:read` and `tg:users:read`. For other permissions, point `DEV_IDP_ACCOUNTS` at your own file in
the same format when you start the stand-in. It checks no client credentials and refuses to run with
`NODE_ENV=production`: never point a deployed backend at it.

## Everyday commands

| Command              | What it does                                                                       |
| -------------------- | ---------------------------------------------------------------------------------- |
| `bun dev`            | Development server on http://localhost:3000, restarted on every change             |
| `bun run test`       | Vitest. The default run skips tests that need PostgreSQL                          |
| `bun run typecheck`  | TypeScript checks                                                                  |
| `bun run check:changed` | The checks your branch's changes need; `--explain` shows the plan             |
| `bun run check`      | Formatting and lint (Biome); `bun run check:fix` applies the fixes                 |
| `bun db:generate`    | Generates a Drizzle migration after a change to `src/db/schema`                    |
| `bun db:migrate`     | Applies the migrations                                                             |
| `bun run db:deploy`  | Applies them as production does: locked, large indexes built online first         |
| `bun run seed:db`    | Sample data. Use `--force` only to reset a disposable database                     |
| `bun run email`      | Previews the email templates on http://localhost:3012                              |
| `docker compose down`| Stops PostgreSQL and Redis; add `-v` to also delete their data                     |

Change the database only through migrations (`db:generate`, then `db:migrate`). `db:push` changes the schema without
recording a migration, so a later `db:migrate` fails on changes that already exist.

A database skips any migration whose journal `when` is not later than the last one it applied. If a rebase changes your
migration's number, delete it (`.sql`, snapshot and journal entry) and generate it again to get a fresh `when`. Keep
any SQL you wrote by hand and copy it back: a custom migration starts empty. `tests/drizzle-journal.test.ts` fails when
the journal is out of order.

An index on a large existing table must not block writes while it builds: write its migration to adopt an identical
index built beforehand, and register it for the pre-deploy step. [Database migrations in
deployment](docs/operations/migrations.md) explains the pre-deploy step and how to register such an index.

## PostgreSQL integration tests

`bun run test` without the test port variables runs without Docker or Auth. The
[test workflow](.github/workflows/test.yaml) sets `SEED_TEST_DB_PORT` to enable `seed-db` and `people-postgres`.
Run those suites against a separate PostgreSQL 18 instance with user and password `seed_test` and database
`seed_review_test`. The seed suite truncates tables between cases, and the People suite creates and drops its own
database. The suites apply their migrations themselves.

```sh
seed_db=$(docker run --rm -d -p 127.0.0.1::5432 \
  -e POSTGRES_USER=seed_test -e POSTGRES_PASSWORD=seed_test \
  -e POSTGRES_DB=seed_review_test postgres:18-alpine)
```

Once `docker exec "$seed_db" pg_isready -h 127.0.0.1 -U seed_test -d seed_review_test` reports ready, run:

```sh
seed_address=$(docker port "$seed_db" 5432/tcp)
SEED_TEST_DB_PORT=${seed_address##*:} bun run test
docker stop "$seed_db"
```

The Freshman suite is separately opt-in. It creates and drops a database using user and password `freshman_test`,
and requires an isolated host port of at least `10000`. Start its own disposable instance:

```sh
freshman_db=$(docker run --rm -d -p 127.0.0.1::5432 \
  -e POSTGRES_USER=freshman_test -e POSTGRES_PASSWORD=freshman_test postgres:18-alpine)
```

Once `docker exec "$freshman_db" pg_isready -h 127.0.0.1 -U freshman_test -d postgres` reports ready, run:

```sh
freshman_address=$(docker port "$freshman_db" 5432/tcp)
FRESHMAN_TEST_DB_PORT=${freshman_address##*:} bun run test tests/freshman.integration.test.ts
docker stop "$freshman_db"
```

## Parallel checkouts

Set a unique project name in each checkout. On Naydra, let Docker allocate both dependency ports:

```sh
export COMPOSE_PROJECT_NAME=backend-my-worktree BACKEND_DB_HOST_PORT=0 BACKEND_REDIS_HOST_PORT=0
docker compose up -d --wait
docker compose port db 5432
docker compose port redis 6379
```

Set `DB_PORT` and `REDIS_PORT` in `.env` from the two results before running migrations or starting the backend. Keep
the exports for `docker compose down -v` when removing the disposable services. Choose a free `PORT` in `.env` for a
second backend process and use it in the smoke check above. For a second stand-in, set a free `DEV_IDP_PORT` in the
shell running all its commands, including `env`, before generating its settings. See
[Run multiple local stacks](https://github.com/PoliNetworkOrg/auth/blob/main/CONTRIBUTING.md#run-multiple-local-stacks)
for the URLs to update across the stack.

## Pull requests

- Run `bun run check:changed` before pushing; it picks the typecheck, lint, contract and test runs your change needs.
  Run `bun run typecheck`, `bun run test` and `bun run biome ci .` for the full set. For CI-equivalent test coverage,
  enable the test database as described in [PostgreSQL integration tests](#postgresql-integration-tests).
- Every tRPC procedure is built with `policy(...)` from `src/trpc.ts`, which declares who may call it;
  `tests/idp-router.test.ts` fails on a procedure without one.
- For a new or changed mutation, follow the [audit metadata checklist](AGENTS.md#audit-log).
- A schema change ships with its generated migration in `drizzle/`.
- Use [Conventional Commits](https://www.conventionalcommits.org) for commit messages:
  `<type>[optional scope][!]: <description>`, with an accurate type (`feat`, `fix`, `docs`, `refactor`, `test`, `build`,
  `ci`, `chore`), a body when the change needs context, and `!` or a `BREAKING CHANGE:` footer for breaking changes.
  Releases are cut from these messages.
