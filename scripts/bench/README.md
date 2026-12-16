# Benchmarks

`bun run bench` recreates the four experiments of the December 2026 scaling study from synthetic seeds and compares
revisions. Each trial writes one JSON record (`record.ts`). The study's own scripts and raw results are in
`docs/backend-scaling-evidence.zip`, outside the repository.

```sh
bun run bench -- ab HEAD HEAD                          # identical builds: how noisy is this machine?
bun run bench -- ab origin/main my-branch              # control A, candidate B, all scenarios, smoke size
bun run bench -- run --scenario people.courses         # this working tree only
bun run bench -- compare .bench/results/<run>/records.jsonl
```

You need Docker, Git and Bun. Each command starts its own PostgreSQL container (`postgres:18-alpine`, 2 CPUs, 1 GiB,
loopback port), builds what it measures, and removes the container, databases and worktrees it created when it ends
or is interrupted. Results go to `.bench/results/<run id>/`: `records.jsonl`, `report.md` and `artifacts/` (sanitized
plans and statement profiles from the first round). On a shared machine, run under the machine's slot limiter.

## Scenarios

| Scenario | Caller and procedure | Data (smoke / full) | Study's control → candidate p95 |
|---|---|---|---|
| `search.web` | Website, `groups.search.search`, both platforms, 6 results | 2,000 groups, 100 labels | 134.94 → 9.83 ms |
| `search.bot` | Bot, `tg.groups.search`, Telegram, 9 results | same | 107.76 → 7.55 ms |
| `people.courses` | Admin, `people.courses.list`, 4 at once | 1,000 people, 143 courses | 38.36 → 1.69 ms |
| `admin.history` | Admin, `tg.messages.getLastByUser`, latest 15 by author | 20,000 / 500,000 messages | 10.16 → 1.09 ms |
| `admin.overview` | Admin, four totals in one batch | 1,000 / 10,000 encrypted users | 165.71 → 1.75 ms |

Search cycles the study's five repeated terms, including a typo and one with no match. History asks every tenth call for
an author with no messages. The overview sends today's four lists, or lane A6's four `count` procedures when the
revision has all of them (`--overview lists|counts` forces one). `tg.users.storedCount` counts stored rows, not readable
users, so the overview is not a like-for-like gain.

## How a comparison runs

- `ab A B` creates a detached worktree of each revision under `$BENCH_WORKTREE_ROOT` (default: the system temp
  directory), copies this harness into it, shares `node_modules` when the lockfiles match (otherwise installs the
  revision's frozen lockfile) and bundles `host.ts` there as a production build. `@/server` is replaced by a stub
  because importing it starts the whole server. The host serves the real app router over loopback HTTP with
  `NODE_ENV=production`, so there is no development delay.
- Each revision migrates and seeds its own template database. Encrypted rows use that revision's ciphers, and an index
  that only the candidate adds is absent from the control. The run stops if the row counts differ. Every trial gets a
  fresh copy of its template and a fresh host process. Warm-up calls are not recorded. Statement counters reset after
  warm-up.
- Rounds alternate AB and BA. The report pools each arm's raw samples for the absolute p50, p95 and p99, and never
  averages percentiles. Ratios (B/A) pair the arms within each round. Their 95% interval comes from a t-test on the
  log ratios across rounds. Two rounds give very wide intervals, so use `--size full` (6 rounds) for a decision.
- Output parity: each record keeps a hash of the answer to each distinct input. The report flags inputs whose answers
  differ between the arms.

A record keeps the client time of each call, from start through decode, and the bytes of each response. It also keeps
the statements the app role ran (`pg_stat_statements`, top level, `BEGIN`/`COMMIT` included), the host's peak RSS, WAL
bytes, errors and timeouts. The frozen `peakRssBytes` is the process peak, and loading the bundle dominates it (about
500 MiB). `meta.measuredPeakRssBytes` samples the RSS from `/proc` during the measured calls only, and the report shows
both. Under `meta` it records the revision with `-dirty` for local changes, the Bun and PostgreSQL
versions, image digest, container limits, host CPU, seed, row counts, arrival mode, warm-up, start-up time, offered,
dropped and completed calls, the maximum calls in flight and throughput. Each revision keeps its default connection
pool.

## Full runs

Smoke defaults (2 rounds of 30 calls for `ab`) finish in seconds per scenario and only show that the harness works.
For a decision, on a quiet machine with a fixed CPU allocation:

```sh
bun run bench -- ab A B --size full                                  # 6 rounds × 200 calls: 1,200 per arm
bun run bench -- ab A B --size full --concurrency 1,4,16,32          # concurrency sweep
bun run bench -- ab A B --size full --scale 10                       # 10× data
bun run bench -- ab A B --size full --arrival rate:50 --concurrency 64   # open loop: dropped starts are counted
bun run bench -- ab A B --scenario admin.history --size full --churn 20 --skew   # bot writes, popular authors
```

- `--arrival burst` (the default) sends groups of N calls at once, as the study did. `closed` keeps N calls in flight.
  `rate:R` offers R calls per second and drops an arrival when N are already in flight. Compare offered with
  completed calls to find where the queue stops draining.
- `--churn R` runs background writes during the measured calls: label toggles for search, real `tg.messages.add`
  ingestion for history. The statements of ingestion are counted with the reads, and `meta.churn` gives the number of
  writes.
- Not modeled yet: retention deletions, cold PostgreSQL start (each trial reuses the server's warm cache) and the
  consumer's full page or command time.

## Deterministic budgets in CI

`tests/bench-budgets.test.ts` needs no database or timing:

- **Payload budgets.** It runs the real procedures on the synthetic rows in `fixtures/payloads.ts` and checks the
  encoded result size against `fixtures/payload-budgets.json`. A new field or an unbounded list fails it. If the
  growth is intended, raise the budget in the same change and give the measured size in its note.
- **Statement budgets.** `query-counter.ts` is a Drizzle database that records every statement and answers with no
  rows. The course-list budget (one projected read, no lock) checks lane A5's `listCourses`, and the total budgets
  lane A6's four `count` procedures; each skips on a checkout without them. Prepared-search parity belongs to lane A4's
  suite.

`tests/bench-harness.test.ts` checks the record schema against `fixtures/trial-record.json`, the statistics and the
report. `tests/agent-trial-record.test.ts` checks `checkTrialRecord`, the stricter check the agent kit uses: no unknown
top-level field, one `bytes` entry per call, and a duration for every call that did not fail.

## Reading the numbers

Timings from a shared or busy host are noise. Run `ab HEAD HEAD` on the same machine first. A candidate's interval
should clear the identical-build spread before it counts. Statement counts, bytes, WAL and parity are deterministic,
and they are the evidence to trust on a busy machine. The host gives every synthetic identity every permission, so the
benchmark measures work, not authorization.
