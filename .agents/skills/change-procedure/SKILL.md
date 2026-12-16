---
name: change-procedure
description: Add or change a tRPC procedure without breaking clients, policies or the audit log. Use for any edit to a router, a procedure's input or output, its policy or its audit option.
---

# Change a procedure

## Trigger

You add, rename, remove or change a procedure in `src/routers/` or an area router such as `src/people/router.ts`.

## Inputs

- The procedure path, for example `tg.users.get`.
- Who calls it: dashboard users, the bot, the website (see [contracts](../../../docs/internals/contracts.md#consumers)).

## Commands

1. Map the file: `bun run contract:check -- --path src/routers/tg/users.ts` lists each procedure's policy, audit option
   and the tests that name it.
2. Make the change. Keep it additive: a new procedure or an optional input field. Build it with `policy(...)`. For a
   mutation, follow the [audit checklist](../../../AGENTS.md#audit-log).
3. A new top-level router goes into `AUDIT_AREAS` in `src/routers/audit.ts`.
4. `bun run contract:check`. Read each difference. A `bot-field-added`, `removed-procedure` or `changed-policy` needs
   a reason in the PR.
5. `bun run contract:check -- --update` and commit `scripts/agents/contract/baseline.json` with the change.
6. With local consumer clones: `bun run contract:check -- --consumers <dir>` reports uses of procedures that no longer
   exist.
7. `bun run check:changed`.

## Stop when

`contract:check` passes against the updated baseline, `check:changed` passes, and the PR names each consumer the
change reaches.

## Expected output

`contract:check: passed`, and a baseline diff that shows only the procedures you meant to change.

## Cleanup

None. Do not leave a baseline update without the code change that explains it.
