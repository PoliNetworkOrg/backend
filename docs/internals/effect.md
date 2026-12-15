# Effect

## Decision

We use Effect 4 (`effect@4.2.1`, exact) for work that coordinates independent I/O, deadlines, retries or resource
lifetimes: first association mail delivery and process shutdown. Small queries stay plain Drizzle and pure logic stays
plain TypeScript. The tRPC, Zod and SuperJSON contract does not change.

Plan lane A1 adds the dependency and one composition function under `src/runtime/`. Lane A2 adds the
`AssociationDelivery` service there. These paths land with those lanes; check them when this page is integrated.

## Conventions

- Import modules as namespaces from subpaths: `import * as Effect from "effect/Effect"`, never `import { Effect } from "effect"`.
- One module per service: errors, the `Context.Service` tag with its interface inline, a private `make`, then `layer`
  built with `Layer.effect`. Dependencies come from the environment, not from `make`'s parameters.
- Failures are `Schema.TaggedError` classes with bounded fields: an operation, an id, a category. Never copy
  `cause.message` into a field or the message. Catch known tags with `Effect.catchTags` where the context is known.
  Defects are not expected failures.
- Name operations with `Effect.fn("AssociationDelivery.drain")`. Use plain functions inside loops.
- Model normal skips and pauses as values, not failures.
- Never wrap a whole drain or a write in a retry. Retry only work that is idempotent or fenced, with a bound.
- Build the runtime once with `ManagedRuntime.make` in `src/runtime/`. Call `Effect.run*` only in process hosts
  (`src/server.ts`, `src/cron.ts`, `src/runtime/`) and tests. Map results to plain values at the cron or tRPC boundary.
- Tests provide fake layers: a service test needs no environment, socket or database. Use ordinary Vitest with
  `effect/testing/TestClock`; `@effect/vitest@4.2.1` needs Vitest 5.

## Invariant

No `Effect.run*` or `ManagedRuntime` outside a host, and no Effect import in routers, contracts or `src/index.ts`, so
the npm declarations stay free of Effect types.

## Where it is enforced

- `bun scripts/agents/architecture-check.ts` (rules `runtime-outside-host`, `effect-in-public-surface`,
  `unbounded-retry`, `retry-around-write`), tested in
  [`tests/agent-architecture.test.ts`](../../tests/agent-architecture.test.ts).
- `bun scripts/agents/architecture-check.ts --declarations` checks the built package after `bun run build:npm`.
- The [effect-service](../../.agents/skills/effect-service/SKILL.md) skill finds the installed Effect sources and the
  reference service.
