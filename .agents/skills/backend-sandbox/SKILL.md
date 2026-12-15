---
name: backend-sandbox
description: Prepare a disposable local environment for backend work and run database-backed suites without touching shared resources. Use before running PostgreSQL tests, a local server or the stand-in IdP.
---

# Backend sandbox

## Trigger

You need to run a PostgreSQL suite, a local server, or `check:changed` reported `missing-db`.

## Inputs

- The suites to run, or the command that needs a database.
- Whether the Freshman suite is involved (it needs its own database on a port of at least 10000).

## Commands

1. `bun run agent:doctor`. Fix every `missing` line. `warn` lines say which suites will skip.
2. Run suites against a fresh database that is removed afterwards:
   `bun run agent:test-db -- tests/people-postgres.test.ts`.
3. Run any command with the database set: `bun run agent:test-db -- --run bun run check:changed`.
4. For the Freshman suite: `bun run agent:test-db -- --freshman tests/freshman.integration.test.ts`.
5. To keep a database for a session: `bun run agent:test-db -- --print-env`, export the printed line, and remove it
   with the printed `docker rm -f` command when done.
6. For a local server with the stand-in IdP, follow [CONTRIBUTING.md](../../../CONTRIBUTING.md#or-use-the-stand-in-for-auth).
   Use a unique `COMPOSE_PROJECT_NAME`, `PORT` and `DEV_IDP_PORT` per checkout.

## Stop when

The suites you named ran (not skipped) and passed, or you have the first failing assertion and its log.

## Expected output

`agent:test-db: <name> ready on 127.0.0.1:<port>`, the Vitest summary, then `agent:test-db: removed <name>`.

## Cleanup

`agent:test-db` removes its own container after success, failure or Ctrl-C. A `--print-env` database is yours to
remove. Never remove containers or stop processes you did not start. The stand-in's keys stay in `.dev-idp/`, which
git ignores; never copy them into `.env.example`, commits or messages.
