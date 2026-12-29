# Contracts

## Decision

TypeScript clients call the backend with tRPC 11, Zod inputs and SuperJSON. The npm package publishes the router's
types from [`src/index.ts`](../../src/index.ts). We keep this contract for every client and change it only by
addition: new procedures, new optional input fields. A removed procedure or a changed output breaks a deployed client
that has not been rebuilt.

Every procedure declares who may call it with `policy(...)` from [`src/trpc.ts`](../../src/trpc.ts). Shared policies
are in [`src/idp/policies.ts`](../../src/idp/policies.ts). Every mutation declares how it is audited
([`src/audit/option.ts`](../../src/audit/option.ts)); the checklist is in [AGENTS.md](../../AGENTS.md#audit-log).

## Invariant

- Every procedure has a policy, every mutation an audit option, and `audit.none` says why.
- A procedure the bot or the website calls never gains, loses or retypes a response field without review.
- The reviewed inventory, [`baseline.json`](../../scripts/agents/contract/baseline.json), matches the code.

The inventory keeps policies and audit options for all procedures. It keeps input and output keys only for
procedures a service or Telegram actor may call: dashboard-only shapes reach Admin through the package declarations,
which Admin's typecheck compares. For bot reads it also calls the procedure against a synthetic in-memory database and
records the keys that came back. It never stores values.

## Where it is enforced

- `bun run contract:check` fails on a missing policy, an unrecorded mutation or any difference from the baseline.
  After a reviewed change, run `bun run contract:check -- --update` and commit the baseline with the change.
- `bun run contract:check -- --path src/routers/tg/users.ts` lists the procedures a file defines, with their policy,
  audit option and the tests that name them.
- [`tests/idp-router.test.ts`](../../tests/idp-router.test.ts) walks the router with the same walker and checks
  policies, audit options and refusals without a token.
- [`tests/agent-contract-check.test.ts`](../../tests/agent-contract-check.test.ts) seeds a missing policy, an
  unrecorded mutation and an extra bot field and expects each to fail.

## Consumers

Pins are in [`scripts/consumers/consumers.json`](../../scripts/consumers/consumers.json), shared by two checks.
`bun run contract:check -- --consumers <dir>` scans `<dir>/<name>` at the pinned commit, reading git objects only, and
reports procedures each one uses, calls to review (casts, computed access) and calls to procedures that no longer
exist. `bun run consumers:check` ([its README](../../scripts/consumers/README.md)) packs the client package, installs it
in a copy of each consumer at its pin and typechecks and builds it, and keeps the reviewed inventory of untyped calls
and casts in the same file. `bun run consumers:check refresh` moves the pins to each default branch; rerun both checks
after it.

| Consumer | Calls |
| --- | --- |
| Admin (dashboard) | Most `user` procedures, with the dashboard scope and IdP permissions, and the socket for live updates. |
| Web (website) | Public reads (`groups.search`, `groups.recommend`, `web.*` lists, the blog with its previews) with `backend:public:read`, and report creation. It gets short URLs for the groups; a group without one still gives its invite until the switch `groups-short-links-only` is on ([links for clients](../../README.md#links-for-clients)). |
| Telegram bot | `tg.*` reads and ingestion, moderation records and cards, group sync, and the socket for commands. |
| Auth | `POST /internal/events` for access changes and account merges; the backend polls its snapshot. |
| E-signing agent | `/esign/agent` HTTP routes through Admin's proxy. |
| live-audience | `/internal/secret-santa/emails`. |
