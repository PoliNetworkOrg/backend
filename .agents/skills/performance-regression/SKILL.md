---
name: performance-regression
description: Find, fix and prove a performance change or regression in the backend. Use when a call is slow, when claiming a speedup, or when typecheck or the declaration build got slower.
---

# Performance regression

## Trigger

A caller reports a slow action, a change claims to be faster, or `bun run typecheck` or `bun run build:npm` slowed.

## Inputs

- The procedure or action and its caller.
- Two commits to compare: the base and the candidate.

## Commands

1. Decide which kind it is ([performance](../../../docs/internals/performance.md#runtime-or-declaration-build)):
   runtime (requests) or types (typecheck, declarations).
2. Runtime: write a test that counts queries or payload bytes for the call on synthetic data, and make it fail on the
   regression (an extra query, an oversized response). Run it with `bun run agent:test-db -- <test>` when it needs
   PostgreSQL.
3. Compare the two commits on one machine with alternating rounds: `bun run bench -- ab` (plan lane A9, pending).
   Until it lands, run the same script on both commits A B B A and keep the raw samples.
4. Each trial writes one record that passes `checkTrialRecord` in `scripts/agents/lib/trial-record.ts`.
5. Types: time `bun run typecheck` and `bun run build:npm` on both commits. Look for large inferred types in exported
   signatures and add explicit return types at module boundaries.
6. `bun run check:changed`.

## Stop when

A deterministic test fails on the regression and passes on the fix, and the comparison reports p95 and p99 per caller
from both arms on the same machine.

## Expected output

The budget test, the raw trial records, and a short table: caller, base p95, candidate p95, samples, errors.

## Cleanup

Remove benchmark databases and builds you created. Keep raw reports out of the repository unless they are small
fixtures.
