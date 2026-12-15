# Performance

## Decision

Speed comes from doing less work per request, so we measure work, not only time. A claim needs two commits compared
on one machine with alternating runs (A B, then B A). Deterministic budgets (query count, payload bytes, one SQL read
for a list) belong in tests. Timings belong on a controlled runner, never in a shared CI job.

Every trial writes one JSON record with the scenario, revision, seed, variant, concurrency, call count, errors,
duration samples, bytes, query count and peak RSS. The shape is checked by
[`scripts/agents/lib/trial-record.ts`](../../scripts/agents/lib/trial-record.ts) against a tiny fixture.

## Invariant

- Report p95 and p99 per caller from raw samples. Never average percentiles.
- Compare identical builds first to know the noise floor.
- A result without both arms on the same machine is not a speedup.

## Runtime or declaration build

Two different regressions look alike as "it got slower":

- **Runtime**: requests take longer. Reproduce with the benchmark (`bun run bench -- ab`, plan lane A9, pending) or a
  focused test that counts queries. Profile with `bun --cpu-prof` on the production bundle (`bun run build`).
- **Types**: `bun run typecheck` or the declaration build (`bun run build:npm`) take longer, often from deep inferred
  types such as Effect or Drizzle generics in exported signatures. Time both on the base and on your branch. Add
  explicit return types at module boundaries.

## Where it is enforced

- [`tests/agent-trial-record.test.ts`](../../tests/agent-trial-record.test.ts) checks the trial record shape.
- The [performance-regression](../../.agents/skills/performance-regression/SKILL.md) skill lists the steps.
