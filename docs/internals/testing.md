# Testing

## Decision

Tests use Vitest. `bun run test` needs no Docker, Redis or Auth. Suites that need PostgreSQL read
`SEED_TEST_DB_PORT` (or `FRESHMAN_TEST_DB_PORT`) and skip themselves without it. Each one runs a fixture as its own
Bun process against a database it creates, such as
[`tests/people-postgres.test.ts`](../../tests/people-postgres.test.ts) with
[`people-postgres.fixture.ts`](../../tests/people-postgres.fixture.ts). Router tests mock `@/db` with the real schema
and no connection, and mock `@/audit/store` to assert on audit events
([`tests/idp-router.test.ts`](../../tests/idp-router.test.ts)).

## Invariant

- A skipped database suite is not a passing one. When a change needs PostgreSQL coverage, the run must fail until a
  database is provided.
- Tests use synthetic data and their own resources: their own database name, port and temporary directory.
- Tests wait on outcomes, not time. Drain a worker or await the event that marks the step; use
  `effect/testing/TestClock` for Effect code instead of sleeps.
- Each author owns the tests for their change, even when another tool runs them.

## Where it is enforced

- `bun run check:changed` classifies each suite by the variables it reads and reports `missing-db` instead of a
  silent skip. [`tests/agent-check-changed.test.ts`](../../tests/agent-check-changed.test.ts) covers this.
- `bun run agent:test-db` starts a disposable PostgreSQL on a free local port, runs the suites you name and removes
  the container on success, failure or interruption.
- CI runs every suite with a PostgreSQL service ([`test.yaml`](../../.github/workflows/test.yaml)).
