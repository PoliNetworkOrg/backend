# Effect

## Decision

We use Effect 4 (`effect@4.2.1`, exact) for work that coordinates independent I/O, deadlines, retries or resource
lifetimes: first association mail delivery and process shutdown. Small queries stay plain Drizzle and pure logic stays
plain TypeScript. The tRPC, Zod and SuperJSON contract does not change.

[`src/runtime/runtime.ts`](../../src/runtime/runtime.ts) composes the process's one `ManagedRuntime`, and
[`src/runtime/lifecycle.ts`](../../src/runtime/lifecycle.ts) acquires and releases the process's resources in order.
The reference service is `AssociationDelivery` in
[`src/runtime/association-delivery.ts`](../../src/runtime/association-delivery.ts), with its fake layer and tests in
[`tests/runtime-association-delivery.test.ts`](../../tests/runtime-association-delivery.test.ts); its live layer comes
with plan lane A2. [`src/azure/graph-reads.ts`](../../src/azure/graph-reads.ts) bounds and shares Graph reads with
Effect behind plain Promises, a recorded exception to the rule below.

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

## Tracing

Effect's own spans (the names given to `Effect.fn`) are not exported yet. Effects run in three places: the process
lifecycle (`Effect.runFork` in `src/runtime/lifecycle.ts`), the managed runtime (`src/runtime/runtime.ts`) and
`src/azure/graph-reads.ts` at its module edge. A tracer would have to be provided in each. Bridge them once, with an
Effect `Tracer` that maps onto the OpenTelemetry tracer of `src/telemetry/tracing.ts`, when association delivery runs
on the managed runtime. Until then, wrap I/O worth tracing in `withSpan` from `@/telemetry` at the Promise boundary.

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
