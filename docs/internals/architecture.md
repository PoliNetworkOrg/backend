# Architecture

## Decision

The backend is one Bun process. Hono serves tRPC under `/api/trpc`, the public webhook routes, the e-signing agent
routes and the socket of the bot and the dashboard. The same process runs the scheduled jobs. The collaborative editor
([`src/collab.ts`](../../src/collab.ts)) and the regulations worker
([`src/regulations/worker/server.ts`](../../src/regulations/worker/server.ts)) are separate entry points.

Each area keeps its logic in a service that takes its dependencies as parameters, and its persistence in a store:
[`src/people/service.ts`](../../src/people/service.ts) with [`src/people/store-pg.ts`](../../src/people/store-pg.ts) is the
reference. Routers stay thin: they declare the policy and the audit option, validate input and call the service.
Only the entry points wire real resources together.

## Invariant

Domain code never imports a process entry point (`src/server.ts`, `src/index.ts`, `src/collab.ts`). A module that
needs the bot's socket uses [`src/websocket/registry.ts`](../../src/websocket/registry.ts), which `src/server.ts`
fills at startup; one that changes what an open dashboard shows calls `announce` from
[`src/websocket/live.ts`](../../src/websocket/live.ts), filled the same way. The public route guard runs before every
other route.

## Where it is enforced

- `bun scripts/agents/architecture-check.ts` rejects entry-point imports; there are none left (the TG groups and
  grants routers reach the bot through the registry). Findings of other rules that a lane kept on purpose are recorded
  in [`exceptions.json`](../../scripts/agents/architecture/exceptions.json) with an owner and a reason, and may not
  grow.
- [`tests/public-routes.test.ts`](../../tests/public-routes.test.ts) fails when a route is registered before the guard.
- [`tests/agent-architecture.test.ts`](../../tests/agent-architecture.test.ts) tests each rule on seeded violations.

## Switches

Features that people turn on and off live in [`src/switches`](../../src/switches): declared in code, stored in PostgreSQL
and changed through tRPC ([README](../../README.md#switches)). They replace on/off environment variables, whose change
took a pull request to `polinetwork-cd` and a restart and recorded no reason. We don't use an external service (Unleash,
Flagsmith): switches are on or off for everyone, and Admin, Auth and the audit log already give sign-in, permissions and
history, while a service would be one more thing to run and to depend on. The registry imports nothing, so any module can
read it; the counts of what a switch would delete are apart from it, and share their predicates
([`src/retention-rules.ts`](../../src/retention-rules.ts)) with the code that deletes, which reads the switches.
[`tests/switches.test.ts`](../../tests/switches.test.ts) checks the registry.

## Clients

A change can reach six consumers. [Contracts](contracts.md#consumers) lists what each calls; check the ones yours
touches before calling it done.
