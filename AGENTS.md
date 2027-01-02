# Agent instructions

Start here. [CONTRIBUTING.md](CONTRIBUTING.md) sets up the local backend, authentication and test databases. The
[README](README.md) explains how each area works. [docs/internals](docs/internals) records the design decisions and
the tests that guard them.

## Check your change

Run `bun run check:changed` before you push. It compares your branch with `origin/main` (committed, staged, unstaged
and untracked files), picks the suites that own the paths you touched, and runs typecheck, Biome, the contract and
architecture checks and those suites. Add `--explain` to see the plan and why, `--json` for a report.

- Shared code (`src/trpc.ts`, `src/idp`, `src/audit`, `src/db`, `drizzle`), the package manifest, tooling and paths
  it does not know run everything.
- Suites that need PostgreSQL fail the run when no test database is set. Start one with
  `bun run agent:test-db -- --print-env`, or follow [PostgreSQL integration tests](CONTRIBUTING.md#postgresql-integration-tests).
- A failing step prints its command, the first useful diagnostic and the path of the full log.
- CI still runs the full suite. Don't run the whole suite locally unless you need to.

## Find the right page

| Task | Read | Quickest check |
| --- | --- | --- |
| Add or change a tRPC procedure | [contracts](docs/internals/contracts.md), skill [change-procedure](.agents/skills/change-procedure/SKILL.md) | `bun run contract:check -- --path <file>` |
| Add or change a mutation | [Audit log](#audit-log) below | `bun run test tests/idp-router.test.ts` |
| Change the schema or a migration | [database](docs/internals/database.md), skill [postgres-change](.agents/skills/postgres-change/SKILL.md) | `bun run test tests/drizzle-journal.test.ts` |
| Write an Effect service | [effect](docs/internals/effect.md), skill [effect-service](.agents/skills/effect-service/SKILL.md) | `bun run check:changed` |
| Claim a speedup or fix a slow call | [performance](docs/internals/performance.md), skill [performance-regression](.agents/skills/performance-regression/SKILL.md) | `bun run check:changed` |
| Write or fix tests | [testing](docs/internals/testing.md) | `bun run test <file>` |
| Run the backend or a database locally | [CONTRIBUTING.md](CONTRIBUTING.md), skill [backend-sandbox](.agents/skills/backend-sandbox/SKILL.md) | `bun run agent:doctor` |
| Move code between modules | [architecture](docs/internals/architecture.md) | `bun scripts/agents/architecture-check.ts <files>` |
| Change what clients receive or the npm package | [contracts](docs/internals/contracts.md#consumers), [consumer replay](scripts/consumers/README.md) | `bun run consumers:check` (minutes) |
| Startup, shutdown, readiness or cron jobs | [README: Process lifecycle](README.md#process-lifecycle) | `bun run test tests/runtime-lifecycle.test.ts tests/cron-handles.test.ts` |
| Deploy a release or change production settings | [production rollout](docs/operations/production-rollout.md), [migrations](docs/operations/migrations.md) | `bun run db:deploy --check` |
| Turn a feature on and off in Admin | [README: Switches](README.md#switches) | `bun run test tests/switches.test.ts tests/switches-router.test.ts` |
| Metrics, traces, alerts or runbooks | [telemetry](docs/operations/telemetry.md), [operations index](docs/operations/README.md) | `bun run test tests/telemetry-units.test.ts tests/telemetry-alerts.test.ts` |
| Exam links, group suggestions and their matchers | [README: Suggestions](README.md#suggestions) | `bun run test tests/group-matchers.test.ts tests/group-label-suggester.test.ts` |
| Language model pass for unmatched groups | [README: Language model pass](README.md#language-model-pass), [groups-privacy](docs/groups-privacy.md#titles-sent-to-a-language-model) | `bun run test tests/group-llm-suggestions.test.ts` |
| Group search | [README: Search](README.md#search), [Exam names](README.md#exam-names), [Prepared search](README.md#prepared-search) | `bun run test tests/groups-ranking.test.ts tests/group-search-serving.test.ts tests/group-exam-names.test.ts` |
| Group recommendations | [README: Recommendations](README.md#recommendations) | `bun run test tests/group-recommendations-postgres.test.ts` |
| Groups' short links on polinet.cc | [README: Short links](README.md#short-links), [Links for clients](README.md#links-for-clients) | `bun run test tests/polinetcc.test.ts tests/group-short-links-postgres.test.ts tests/group-short-links-public-postgres.test.ts` |
| Politecnico courses and exams (yearly import) | [polimi-courses](scripts/polimi-courses/README.md) | `bun run test tests/polimi-exams.test.ts tests/polimi-exam-crawl.test.ts` |
| Rank or recommend groups, or measure how they are used | [groups-privacy](docs/groups-privacy.md): the groups' own titles, tags, links and labels are fine; no other Telegram data (members, joins, messages), not even totals; anonymous counts only | `bun run test tests/groups-ranking.test.ts` |
| People, Soci, e-signing | [README](README.md#people) | `bun run check:changed` |
| Telegram encryption | [telegram-encryption](docs/telegram-encryption.md) | `bun run test tests/cipher.test.ts` |
| Regulations | [regulations-dev](docs/regulations-dev.md), [documents](docs/regulations-documents.md) | `bun run check:changed` |
| Associations | [associations](docs/associations/README.md) | `bun run check:changed` |
| Progetti portal (owners, claims, new projects, proposals, invitations) | [projects](docs/projects/README.md) | `bun run test tests/project-portal-router.test.ts` |
| Blog posts and tags, and the Markdown they allow | [README: Blog](README.md#blog), [blog](docs/blog.md) | `bun run test tests/posts-markdown.test.ts tests/posts-images.test.ts tests/posts-accounts.test.ts tests/posts-postgres.test.ts tests/posts-public-postgres.test.ts` |
| Blog's short links on polinet.cc | [README: Blog](README.md#blog), [Short links](README.md#short-links) | `bun run test tests/posts-short-links.test.ts tests/posts-short-links-postgres.test.ts` |

## Rules for every change

- **Policy first.** Build every procedure with `policy(...)` from `src/trpc.ts`. Identity comes only from the verified
  token, never from the input. `tests/idp-router.test.ts` fails on a procedure without a policy.
- **Additive contract.** Clients call the backend through the published tRPC types. Add procedures and optional input
  fields; never change an existing output or remove a procedure in the same release. `bun run contract:check` fails on
  any difference from its baseline; update the baseline with `-- --update` and let review see the diff.
- **Name the clients.** Before calling a change done, say which consumers it reaches and what you checked: Admin
  (dashboard), Web (website), the Telegram bot, Auth (events and snapshots), the e-signing agent and live-audience.
  [contracts](docs/internals/contracts.md#consumers) lists what each one calls.
- **Migrations only.** Change the schema in `src/db/schema` and generate a migration. Never edit an applied migration
  and never run `db:push`.
- **Switches for risk.** Ship new behavior behind a switch in `src/switches/registry.ts`, not a new environment variable,
  whose default keeps the old path, and test both. Settings that differ per deployment (URLs, secrets, sizes) stay in
  `src/env.ts`.
- **Synthetic data.** No production credentials, deploys, package publishes, real emails or Telegram messages.
- **Shared machines.** Use unique ports and container names. Stop only processes and remove only containers you
  started. Never point tests at the Compose ports of another checkout, a shared database or a remote one.
- **Effect at the edges.** Run effects only in process hosts (`src/server.ts`, `src/cron.ts`, `src/runtime/`) and
  tests. Keep Effect types out of routers and contracts. The architecture check enforces both.

## Git commits

Use Conventional Commits for every commit message:

```text
<type>[optional scope][!]: <description>
```

Choose an accurate type such as `feat`, `fix`, `docs`, `refactor`, `test`,
`build`, `ci`, or `chore`. Add a body when the change needs context. Mark
breaking changes with `!` or a `BREAKING CHANGE:` footer.

## Pull requests

- Never make a PR unless the developer explicitly asks you to do so.
- Conventional commit titles, plain language: `fix(web): new threads no longer spike CPU`.
- Body: the problem in a sentence or two, then how you fixed it. In Verification, list your proof (including ephemeral repro output or captures); End with the model and harness that did the work.
- UI changes need before/after images; motion or timing needs a short video. Upload PR evidence to GitHub—never commit PR-only screenshots or assets.
- One request is one PR. Split only when asked.
- When babysitting: in T3code, call `watch_pull_request` and end your turn. Do not poll or sleep. Verify each bot finding against the source, fix real ones, dismiss false positives with a written reason. Stay quiet when nothing is new; stop when bots are green on the latest commit.

## Audit log

Every tRPC mutation is recorded in `common_audit_events` by the audit middleware in `src/trpc.ts`; see "Audit log" in
`README.md` and the types in `src/audit/option.ts`. When you add or change a mutation:

- Declare how it is recorded in its procedure meta, next to its policy: `audit.full({ fields?, target? })`,
  `audit.minimal({ target? })` or `audit.none(why)`. A test fails on a mutation without one. Use `minimal` only where
  the area keeps its own history behind its own permissions, and `none` only with a `why` (the bot's ingestion,
  moderation in `tg_audit_log`).
- Keep inputs that carry personal data, free text, file contents or caller-chosen blobs out of the event with a
  `fields` allowlist: only scalar values of the listed fields are kept.
- Name what changed. Call `ctx.audit.set({ target: { type: "<area>.<thing>", id, label }, before, after })` in the
  handler, or pass `target` in the meta when the raw input (unvalidated, possibly `FormData`) or the result is enough.
  Read `before` in the same transaction as the write, and set `after` from what was saved, not from the input.
- Fields named like secrets (`key`, `code`, `token`, `ticket`, `password`, `*Key`, `*Secret`, ...) are stored as
  `(hidden)`. If such a field identifies a record (a document's `key`), name it as the target instead.
- A bulk mutation records each row as its single-row procedure would, with `ctx.audit.add({ action, target, error })`,
  and names the counts in its own event (see `auditRows` in `src/people/router.ts`).
- Call `ctx.audit.skip()` when a call changed nothing. A handler that returns `false`, `{ error }` or
  `{ success: false }` is recorded as a failure.
- A new top-level router is a new area: add it to `AUDIT_AREAS` in `src/routers/audit.ts`.
- Changes made outside tRPC (webhooks, cron jobs, workers, socket handlers) are not recorded. If a feature adds one,
  list it under "Audit log" in `README.md`, or record it explicitly.
- Test what the event keeps: mock `@/audit/store` and assert on the target, input and states (see
  `tests/idp-router.test.ts`).
