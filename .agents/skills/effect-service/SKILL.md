---
name: effect-service
description: Write or change an Effect service that coordinates I/O, deadlines, retries or resource lifetimes. Use when adding Effect code under src/, or when a change touches src/runtime/.
---

# Effect service

## Trigger

The work coordinates independent I/O, a deadline, a retry or a resource that must be released. Plain queries and
pure logic stay plain TypeScript.

## Inputs

- The operation, for example `AssociationDelivery.drain`, and its dependencies.
- The boundary that runs it (cron, tRPC, shutdown).

## Commands

1. `bun run effect:guide -- Service` prints the installed Effect version, its own guides (`AGENTS.md`,
   `ai-docs/src/index.md`), the source for the topic, and local services with their tests. Read the installed
   source, not memory: the API differs between versions.
2. Follow the conventions in [effect](../../../docs/internals/effect.md). Start from the reference service,
   `AssociationDelivery` in [`src/associations/delivery/service.ts`](../../../src/associations/delivery/service.ts),
   and its test [`tests/association-delivery.test.ts`](../../../tests/association-delivery.test.ts). Its cron boundary
   on the process runtime is [`src/runtime/association-delivery.ts`](../../../src/runtime/association-delivery.ts).
3. Test with a fake layer and `effect/testing/TestClock`: no environment, socket or database.
4. `bun scripts/agents/architecture-check.ts <files>` rejects `Effect.run*` outside hosts, Effect in routers or
   contracts, unbounded retries and retries around writes.
5. After `bun run build:npm`, `bun scripts/agents/architecture-check.ts --declarations` checks the package.
6. `bun run check:changed`.

## Stop when

The service's tests pass with fakes, the architecture check passes, and the boundary maps results to plain values.

## Expected output

`architecture: N file(s), passed` and the service tests passing without `SEED_TEST_DB_PORT`.

## Cleanup

None.
