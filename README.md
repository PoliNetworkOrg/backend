# Backend

> [!NOTE]
>
> ### WIP
>
> This is a rewrite currently WIP that will take time. Drink a coffee and join us if you would like to contribute.

Currently we are building a backend which can be reached by other services/repos with a tRPC client.
If you are using another language than TS... then you might fulfill a PR and implement gRPC (are you sure u want pain?).

## Quickstart

Follow [CONTRIBUTING.md](CONTRIBUTING.md) to start local PostgreSQL and Redis, copy the matching env template, apply
migrations, seed sample data and choose how to authenticate. See [PostgreSQL integration tests](CONTRIBUTING.md#postgresql-integration-tests)
to run the database-backed suites locally.

## Authentication

Every caller authenticates with a PoliNetwork IdP token ([RFC v3](https://github.com/PoliNetworkOrg/auth/blob/main/docs/idp-telegram-integration-rfc-v3.md), Phase 5):

- **With a token** (`Authorization: Bearer <IdP access token>`): the token is verified with [`@polinetwork/auth-kit`](https://github.com/PoliNetworkOrg/auth-kit), and the call is fully enforced. Every procedure declares, per actor kind, the scope it needs and, for people, the permission they must hold in the IdP's access snapshot. A token that fails verification is rejected. The bot acts for a Telegram user with `X-PN-Actor: telegram:<id>`, which only a service token with `backend:tg:act-as` may send.
- **Without a token**: refused (`UNAUTHORIZED`). There is no anonymous access, and handlers always receive the token's actor in `ctx.actor`.

Procedures are built with `policy(...)` from `src/trpc.ts`; the bare tRPC procedure is not exported, and `tests/idp-router.test.ts` fails if any procedure lacks a policy.

Who acted always comes from the token, never from the input: procedures take no actor fields (`createdBy`, `modifiedBy`, `updatedBy`, `adderId`, `interruptedById`, `performerId`, `adminId`). Inputs are plain zod objects, so a key an older client still sends is stripped, not rejected. Content tables record the author in `*_by_sub` columns; rows written before the IdP migration keep their author's Telegram ID in `legacy_*_by_tg_id`. Grants are in `tg_grants` and record the grantor's IdP subject. People sign in only through the IdP: the backend has no login of its own. The bot records moderation actions with `tg.auditLog.record`, which takes an idempotency key and flags `idp_permission` actions the snapshot does not back.

The bot's socket.io client authenticates with its service token in `auth.token` (scope `backend:tg:events`) and is disconnected when the token expires; a socket without a token is refused. Set `OAUTH_BOT_CLIENT_ID` on the backend to the same registered OAuth client ID used by the bot. This is the actual client ID, not its display name. Sockets are rejected if this setting is absent, the client ID differs, the token is not a service token or the scope is missing.

The dashboard's server connects to the `/dashboard` namespace of the same socket with its user's token; see [Live updates](#live-updates).

The IdP notifies `POST /internal/events` when access changes, or when two of its users are merged (see "Account
merges" below); the backend also polls the snapshot every 30 s. The last good signing keys and snapshot are stored in `common_idp_state`, so a restart during an IdP outage resumes from them. Permission checks deny once the snapshot is more than an hour old. Configuration is in `.env.example`.

### Account merges

PoliNetwork Auth can merge two of its users into one: user `from` then no longer exists, its subject is an alias of
`into`, and its roles are held by `into`. Auth announces each merge with an `account-merged` Security Event Token on
`POST /internal/events`, before the access change it causes (auth-kit `docs/contract.md` §3.2). auth-kit verifies it,
and `src/idp/account-merge.ts` applies it in one transaction, once per `jti`: a retry waits for an attempt still running
and then finds it applied, and the same `{ from, into }` applied twice changes nothing more. A merge into a user that
was merged since lands on the user it became.

- **Live state keyed on the subject is repointed** to `into`:
  - **People:** a record linked to `from` follows the account to `into`. If `into` has a record too, an automatic one
    (made by People for a role given in Auth, untouched since) is folded into the other; two records made by people
    stay apart: `into`'s keeps the link, `from`'s is unlinked, its roles back to `pending`, and it is flagged
    `needs_attention` for HR to merge the two (`linking.attention`; `linking.link` or `linking.dismissAttention`
    clears the flag). Role changes still queued for `from` are sent anyway, since Auth applies them to `into`; a queued
    unlink of a record the merge unlinked is cancelled (one Auth applied anyway, already on its way, is recorded as
    applied), and the record can be linked again once the others are answered. Auth's People directory may list merges too (`merged: [{ from, into }]`): People applies them
    before the roles, so a directory read that arrives before the event never takes the roles of a merged account.
  - **Regolamenti:** draft memberships (keeping the higher access where both were members) and deleghe (where both hold
    an active one for the same document, the longer-lasting one stays and the other is revoked by "PoliNetwork Auth").
  - **eSign:** pending signatures and open signing jobs. `into` gets `from`'s profile, with the CIE identity bound to
    it, when it has none, once: a later event for `from` doesn't bind an identity a manager reset since.
  - **Progetti:** the projects `from` manages and the requests it sent (`src/projects/merge.ts`). A project both manage
    is `into`'s once; where both have a claim waiting on the same project, `into`'s stays and `from`'s closes. A claim
    waiting on a project the other account managed closes. Emails not sent yet go to `into`, and an invitation `from`
    accepted counts as accepted by `into`.
  - **Blog posts** are not repointed: they keep the subject they were written under, and belong to the account it is now.
  - **Dashboard favorites:** what `from` starred is added to `into`'s favorites, once each (`src/favorites/merge.ts`).
- **Columns recording who did something** (`*_by`, `actor_sub`, `created_by_sub`, …) keep the old subject. `from` is
  kept in `common_merged_subjects` (a chain of merges points at the last user): names shown for it resolve to `into`,
  and rights that come from having done something (a draft's creator, a comment's author, an eSign request's
  requester) carry over to `into`.
- Each merge is kept in `common_account_merges` with what it changed, and in the audit log as `people.accountMerged`.

## Audit log

`common_audit_events` records who used which permission to change what through the backend. The tRPC audit middleware
(`src/audit`) writes one event per mutation: the action (the procedure path), the caller from the token, the target,
the outcome (`success`, `failure` when an error is thrown or returned, `denied` when the policy refuses the caller), the
request id shared by the calls of one HTTP request, and when. Calls without a valid token are not recorded.

Every mutation declares how it is recorded in its procedure meta, and a test walks the router so that none ships
without one, like its policy:

- `.meta(audit.full())`: also the input, the reason and the states before and after that the handler adds with
  `ctx.audit.set(...)`. `fields` keeps only those fields of the input, for inputs that carry personal data or free
  text not worth keeping; a dotted field (`output.driveId`) keeps one field of a nested object.
- `.meta(audit.minimal({ target }))`: only the actor, the action, the target and the outcome, for areas that keep their
  own history behind their own permissions. People records each change in the person's activity history, and the
  Libro Soci in `soci_activity`. `people.persons.delete` is the exception: the record's history goes with it, so its
  event is `full` and keeps a snapshot of what was deleted (see [Deleting and merging records](#deleting-and-merging-records)).
- `.meta(audit.none(why))`: not recorded, e.g. the bot's ingestion, or Telegram moderation, which `tg_audit_log` keeps
  under its own retention rules.

Handlers call `ctx.audit.skip()` when a call changed nothing, and `ctx.audit.add({ action, target, error })` for one more
event next to the call's own, with only that action, target and outcome, and the states before and after if given: a bulk
call records each row this way. Inputs and states are stored without secrets
(`password`, `token`, `ticket`, `code`, `*Key`, `*Secret` fields) or file contents, and are cut when too large. Denied
calls keep no input.

Events are deleted 24 months after they were written (`AUDIT_EVENTS_RETENTION_MONTHS`). Dashboard users with the IdP
permission `audit:read` read the log with `audit.list`, newest first, paged by `cursor` and filtered by area, outcome,
target, actor, date or text.

Changes made outside the backend's tRPC procedures are not in the log: directly in Telegram or WhatsApp, the cron jobs,
the e-signing agent endpoints (each request keeps its own history), the GitHub webhook (regulations publications and
document creations completing when their pull request merges, which keep their emanation record and the document's
`creation` state) and roles and permissions in the IdP. Account merges announced by the IdP are recorded explicitly, as
`people.accountMerged` by the `polinetwork-auth` service.

The association mail worker (`deliverAssociationMail`, or `AssociationDelivery.drain()` in the `effect` mode, see
[Association mail delivery](#association-mail-delivery)) runs outside tRPC and is not in the log: each row of
`web_association_mail` keeps its own state, attempts and delivery time. An operator's decision on a mail whose delivery
is unknown is a mutation, `associationPortal.delivery.resolve`, recorded in full: the mail's id, the attempt, the
resolution and whether it is sent again, with the state before and after, never a recipient or a mail.

The Progetti portal's outbox (`deliverProjectMail`, the `project-mail` cron job) runs outside tRPC too: each row of
`web_project_mail` keeps its attempts and delivery time, and is queued by a decision or an invitation that is itself
recorded.

Values of the [switches](#switches) written with the incident runbook's SQL are not in the log either: the switch's row
keeps the last one, with its reason.

The nightly run of the group matchers (`runMatchersNightly`, the `group-matchers` cron job, see
[Suggestions](#suggestions)) is not in the log. The exams it linked and the labels it gave by itself are the accepted
rows of `common_group_suggestions` without a `decided_by`. The same run started from the dashboard,
`groups.suggestions.run`, is recorded with each link and label.

The sync of the groups' short links (`src/groups/short-links.ts`, see [Short links](#short-links)) is not in the log
either: it only passes on to polinet.cc the invite links that recorded mutations have changed, and notes in
`common_group_join_links` what it pushed and when. Nor is that of the blog's (`src/posts/short-links.ts`), which also
gives the codes, in `web_post_short_links`.

## Dashboard counts

Admin's Overview shows totals and trends. Each one has a procedure that counts in PostgreSQL (or in Microsoft Graph) and
returns only numbers, so that a card never loads a list to count it. Each is one statement, needs what the list it
replaces needs, and counts only what the caller would see in it. Days and months are Europe/Rome's.

| Procedure | Counts | Instead of |
| --- | --- | --- |
| `audit.activity` | Successful changes by day and area | `audit.list`, page by page |
| `tg.messages.history` | Telegram messages by day, up to yesterday | |
| `tg.groups.history` | Groups at the end of each month, those deleted since included | |
| `tg.groups.visibility`, `wa.groups.visibility` | Visible and hidden groups | `*.groups.getAll` |
| `web.reports.history` | Reports opened, resolved and dismissed by month, and the median hours to resolve | `web.reports.list` |
| `web.contentCounts` | Projects, FAQs, documents and labels | four lists |
| `web.projectPortal.counts` | Projects, and those with an owner | `web.projectPortal.directory` |
| `people.persons.counts`, `people.persons.history` | Volunteers now, by team, and at the end of each month | `people.persons.list` |
| `people.linking.approvalsCount` | Roles waiting for approval | `people.linking.approvals` |
| `soci.members.activeCount`, `soci.fees.totals` | Active soci, and a year's fees by status | `soci.members.list`, `soci.fees.list` |
| `associationPortal.count`, `associationEvents.approvedByMonth` | Associations, and approved events by the month they start in | `directory`, `queue` |
| `esign.requests.history`, `esign.requests.inboxCount` | Requests in all and by month, and those waiting for the caller, past the 200 `list` returns | `esign.requests.list` |
| `regulations.drafts.counts` | Open drafts by state | `regulations.drafts.list` |
| `azure.members.counts`, `azure.groups.count` | Accounts, licensed accounts and groups | `azure.*.getAll` |

- **Series.** `months` (12, at most 60) and `days` (90, at most 731) end with the current one. A series by month has every
  month; one by day leaves out the days without rows.
- **Deleted groups.** A trigger on `tg_groups` keeps the two dates of every deleted group in `tg_removed_groups`. Those
  deleted before it came from the audit log, so the ones deleted before the log began are missing from past months.
- **Messages.** `tg_messages` keeps a week. The nightly retention job first writes each day's count to `tg_message_days`,
  which keeps no chat, author or text, so the series starts six days before that table was added.
- **Telegram users.** `tg.users.getCreationHistory` counts the users stored now, plus those the retention job deleted
  since, from `tg_removed_user_days`: a count for each day, without IDs or names. Someone deleted who comes back counts
  again, as new. `tg.users.storedCount` counts only the users stored now. A backend from before that table leaves the
  deleted users out of the past days; after a rollback the counts are still in the table, and the chart is whole again
  with the next version that reads them.
- **Volunteers.** The history comes from the dates of the roles. A role in a team that no longer exists counts in no month,
  as it does not count today. The register is read as last saved, without its lock and without asking Auth.

`tests/dashboard-totals.test.ts` compares the policies with the lists', and `tests/dashboard-counts-postgres.test.ts` and
the areas' own PostgreSQL suites compare the numbers.

## Dashboard favorites

`me.favorites.list` and `me.favorites.set` (any signed-in dashboard account, about itself) keep the dashboard sections an
account starred for its sidebar, so they follow it to every device. A section is stored under Admin's own name for it,
`service/section` (`telegram/users`): the backend checks only the format, and Admin leaves out the sections the account
can't open or that no longer exist. They grant nothing and nobody else sees them, so the audit log doesn't record them.
Kept in `common_dashboard_favorites`, listed in the order they were added. An account with 100 can't add more; two
merged accounts keep both lists.

## Telegram data encryption

Telegram names, usernames and messages are encrypted field by field, in a format that binds each value to its row and
column, with a username blind index for lookups. [docs/telegram-encryption.md](docs/telegram-encryption.md) describes
the format, the rollout of backend#136 that replaced the legacy zero-IV format, and what that means for restoring older
backups.

## Process lifecycle

`src/server.ts` starts the backend one resource at a time and stops it in reverse order: the database (it applies the
pending migrations under the migration lock, building a release's new indexes online first, checks that the schema has
every migration of this build, then checks a query), the [switches](#switches), Redis (optional: it waits up to 2 s, then keeps retrying in the background),
telemetry ([docs/operations/telemetry.md](docs/operations/telemetry.md)), the Effect runtime, the IdP client, the bot's
socket server, HTTP and the cron jobs. When a step fails, what was already started is released and the process exits
with code 1. It never serves requests or schedules jobs against a database it could not reach, nor against one that
lacks a migration of this build (`SchemaIncompatibleError`): the previous release keeps serving
([docs/operations/migrations.md](docs/operations/migrations.md)). Importing `@/db` never migrates.

There is one readiness state. It follows this process: not ready while starting, ready once every resource has started,
not ready again from the moment a stop begins. While ready, it also checks the database (`select 1`, 1 s deadline,
results cached for 2 s). `GET /readyz` answers 200 with the check names, or 503 with `starting`, `draining` or the
failed check. `GET /ready` gives the same answer and is kept as an alias. `GET /livez` (and `GET /`) always answer, for
liveness. All of them, and `/internal/metrics`, are in-cluster only. The collab service (`src/collab.ts`) and the
regulations worker are separate entry points and are unchanged.

On SIGTERM or SIGINT, readiness is withdrawn, the cron jobs stop scheduling and the server stops accepting
connections. It then waits up to 15 s for the requests in progress (streamed responses included) and the running jobs.
Whatever is still running then gets its `AbortSignal` aborted: the retention job cancels its statement on the database,
which rolls the batch back. After a short wait the remaining connections are closed and the other resources released. A
second signal changes nothing. If the whole stop takes longer than 25 s, the process exits and logs the work still open.
Telemetry is flushed after the Effect runtime is disposed and before Redis and the database close, for at most 2.5 s;
spans not exported by then are dropped and counted.

These budgets are constants (`STOP_BUDGET` in `src/runtime/stop-budget.ts`), not settings: they fit Kubernetes' default
termination grace period of 30 s. tRPC requests may run for up to 255 s (Bun's idle timeout), and those still running at
the drain deadline are aborted. An uncaught exception is logged as a sanitized failure event and stops the process
within the same budget (exit code 70), and Kubernetes restarts it; an unexpected unhandled rejection is only logged, and
so is every cancellation (`AbortError`, timeouts). Each process runs the cron jobs, and their overlap protection is per
process: two replicas run every job twice (the group search refresh shares its work through a lock).

| Exit code | Meaning                                    |
| --------- | ------------------------------------------ |
| 0         | stopped                                    |
| 1         | startup failed; the log names the resource |
| 70        | stopped after an uncaught exception        |
| 124       | the stop exceeded its 25 s budget          |

The scaling release's rollout switches (`DB_MIGRATE_ON_START`, `ASSOCIATION_DELIVERY_MODE`, `GROUP_SEARCH_*`,
`SHUTDOWN_*`, `*_EXCEPTION_POLICY`, `*_REJECTION_POLICY`, `TELEMETRY_*`) are gone, and so are the variables that became
[switches](#switches) (`TG_DASHBOARD_ACTIONS`, `REGULATIONS_COMPILE_CLEANUP`, `TG_USERS_CLEANUP`,
`GROUPS_CLICK_SIGNALS`): a deployment that still sets one starts normally, and logs
`[PROCESS] ignoring settings of earlier releases` with their names.

The nightly retention job counts the last six days of Telegram messages by day (see [Dashboard counts](#dashboard-counts)),
then deletes expired Telegram messages, moderation records, audit events and links to blog drafts in batches of 5,000
rows, at most 200 batches per table each night, with a 30 s statement timeout and a 5 s lock timeout. In the same way it
clears the contact details of project requests decided more than 30 days ago (`docs/projects/README.md`) and what the
bot's moderation cards said (see [Telegram moderation](#telegram-moderation)). It skips rows
that another transaction holds, logs how many it deleted, and leaves the rest for the next night.

With the [switch](#switches) `regulations-compile-cleanup` on (off by default) it also deletes the regulations editor's
preview compiles that nobody used for 30 days, with their PDFs, in batches of 200. A draft's current and last good
compile stay, like any PDF that a version or a diff uses.

With the switch `post-images-cleanup` on (off by default) it also deletes the [blog](#blog)'s images that no draft has shown
for 7 days and no version shows, with their files, in batches of 100.

With the switch `tg-users-cleanup` on (off by default) it also deletes the profiles in `tg_users` (ID, name, username,
language) of the Telegram users the bot has not seen for 365 days (`TG_USERS_RETENTION_DAYS`). The bot saves a profile
again when its owner writes a message with text or a caption in a group, and that starts the 365 days over; joining,
reading, reactions and stickers don't. A profile stays while a moderation record names its owner, as the target or the moderator, and while a
grant of theirs is active or scheduled; a record or grant committed while a batch runs may come too late to keep it. After
that the dashboard and the bot show the ID, until the person writes again.

The published privacy policy states this period. `tg_removed_user_days` keeps the past days of
[new Telegram users](#dashboard-counts) whole.

These three cleanups read their switch in the database before each batch: turning it off stops a run after the batch in progress,
and none runs while it can't be read. `src/retention-rules.ts` says what they delete, for them and for the count that
Admin shows before one is turned on.

## Switches

Master Admins turn some backend features on and off in Admin, without a deploy. The switches are declared in
`src/switches/registry.ts`, each with a description, a safe default and a review date; Admin can only change those that
exist. They are on or off for everyone. Settings that differ per deployment (URLs, secrets, sizes) stay in `src/env.ts`.

- **Values** are in `common_switches`. A switch without a row has its default, and a row whose name left the registry is
  ignored. Each process reads them at startup, which fails if it can't, and again every 5 seconds.
- **`switches.isOn(name)`** answers from memory, for work on a request. While the database is unreachable the last values
  stay. **`await switches.isOnNow(name)`** asks the database, for jobs that delete data: if it can't answer, the switch
  counts as off.
- **`readSwitch(tx, name)`** (`src/switches/store-pg.ts`) reads the row in the caller's own transaction, for a check that
  must agree with what the transaction writes, such as [association credits](docs/associations/README.md#credits).
- **`switches.list`** (`audit:read`) shows every switch with its last change. **`switches.set`** (`switches:manage`) changes
  one: it needs a reason and the state the caller saw, on or off, and answers `CONFLICT` if it is in the other one by then
  (not if it was changed and changed back). Turning on a
  switch with `deletes: true` also needs its name in `confirm`, and is refused when what it would delete can't be counted;
  **`switches.preview`** gives that count beforehand. `error.data.reason` says why a call was refused (`SwitchRefusal` in
  `src/switches/service.ts`).
- **History** is the [audit log](#audit-log), with the target `switches.switch`.

**To add one:** add it to `SWITCHES`, with the value that is safe when nothing is stored as its default, and a `reviewBy`
date unless it is `permanent`. Test both values. If turning it on starts deleting data, set `deletes: true`, add its count
to `src/switches/deletions.ts` (it doesn't compile without one), from the same predicate as the deletion, and read it with
`isOnNow` before each batch.

**To remove one,** when its review date comes: delete it from `SWITCHES` together with the path that lost, and add its name
to `RETIRED_SWITCHES`. A name is never used again, because its row and its history stay.

If Admin is down, the [incident runbook](docs/operations/incident-runbook.md#turn-a-backend-switch-off) has the SQL that
turns a switch off.

## Telegram moderation

The cards the bot posts for moderators in its log group (user reports, campaign spam reviews and messages sent with a
grant) are also in `tg_moderation_items`, so that the dashboard can list the open ones and press their buttons
(`src/moderation`, `src/routers/tg/moderation.ts`).

- **The bot owns each card.** On every change it sends the whole state with `tg.moderation.sync` and a version that
  grows, so its retries and an answer that overtakes an update never bring back an older state. PostgreSQL is the
  dashboard's only source: the backend never reads the bot's Redis.
- **`tg.moderation.act` presses a button.** The backend checks the button's permission and sends
  `pressModerationButton` on the bot's socket; the bot checks it again and runs the same code as in Telegram, in the
  same queue, as the moderator's Telegram account. An account without Telegram is refused (`telegram_not_linked`).
  `error` tells a refusal from a bot that is offline or did not answer in 30 s, in which case the action may still have
  run. A card that already ended is not sent to the bot. The switch `tg-dashboard-actions` (see
  [Switches](#switches)), when off, refuses every press and leaves the cards visible.
- **Who sees the cards:** `admin:access` with `tg:moderate`, `tg:moderate:global`, `tg:messages:delete` or
  `tg:grants:manage`. Each item lists the `actions` its viewer may take.
- **A card ends** when it is decided, when a newer review of the same person in the same group supersedes it, when a ban
  from all groups settles the person's earlier reports and reviews, or at `expiresAt`, when its buttons stop working.
- **Personal data:** names, the message and the review are encrypted together in `content`
  ([Telegram data encryption](docs/telegram-encryption.md)), cleared 7 days after the card ended
  (`MODERATION_ITEM_CONTENT_RETENTION_DAYS`). An open card keeps them until it ends, since a moderator needs them to
  decide. The rest of the row goes after 24 months: IDs, dates, the outcome and the link to the card, which only members
  of the log group can open. A release from before this table does not clean it: after a long rollback, clear it by hand.

What moderators and the bot did to people is in `tg_audit_log`, listed by `tg.auditLog.list` (`tg:audit:read`).

## Live updates

An open dashboard learns at once that something changed, without asking again and again (`src/websocket/live.ts`):

- **Only the topic travels.** The event `changed` carries a `LiveTopic` ([`src/websocket/dashboard.ts`](src/websocket/dashboard.ts)):
  `tg.moderation`, `tg.auditLog`, `tg.groups`, `tg.grants` or `web.reports`. The dashboard reads the list again through
  its procedure, so no name or message leaves on the socket and permissions stay in one place.
- **Who connects.** The dashboard's server, once per open dashboard, on the `/dashboard` namespace (`DASHBOARD_NAMESPACE`)
  of the bot's socket path, with its user's access token in `auth.token`: scope `backend:admin` and permission
  `admin:access`. The browser never connects here: only `/public` is reachable from outside. The socket is cut when the
  token expires, and the dashboard's server connects again with a fresh one.
- **Who is told.** Each topic goes to the users who may read it (`TOPIC_PERMISSIONS`), checked against the access snapshot
  on every event, so a revoked permission stops at once.
- **A new topic**: add it to `LiveTopic` and to `TOPIC_PERMISSIONS`, then call `announce(topic)` after the write commits.
  Leave out what changes all the time, such as group messages and the users the bot sees.

It is best effort: events sent while a dashboard is disconnected are lost, so it reads everything again when it connects.
Events stay in the process, which is enough for the single replica: during a rolling update a dashboard still connected to
the old process misses what the new one writes until the old one closes its sockets.

## People

The `people` router is the admin dashboard's register of Group Admins, Capo Admins and team members. Each person
is one record in `people_persons`; their roles are rows in `people_assignments`, with an append-only history in
`people_activity`.

- **A record linked to a login account** (`account_sub`): PoliNetwork Auth is the source of truth. People reads
  who holds the roles bound to People from `GET /api/internal/people-roles` (15 s cache, the last answer during an
  outage of up to an hour) and creates linked records for people given a bound role by hand in Auth. Changes go to
  `POST /api/internal/people-roles` through the `people_role_commands` outbox: each command has an ID Auth applies at
  most once, so the cron sends it again until Auth answers. The assignment shows `sent` until Auth confirms it, and
  Auth's reason when it refuses.
- **A record that isn't linked yet**: its assignments stay `pending` in the backend, and are sent when the record is
  linked, acting as whoever links it by hand or, for an invite, as whoever made each assignment.
- **A role its actor can no longer give at linking** (they lost a permission since, or it would be their own) isn't
  sent: it stays current as `needs_approval`, with its start date and the reason, and so does one Auth refuses at
  linking. `linking.approvals` (`people:read`) lists them, and `assignments.approve` gives them acting as whoever
  approves, after the same rules. Before invites go out, `assignments.checkPending` (`people:read`) lists the
  pending roles whose assigner couldn't give them now, and `assignments.adopt` takes them over. `approve` and `adopt`
  take up to 500 assignments, with `dryRun`, and answer row by row. `me.status` tells any signed-in account its
  record and where each of its roles stands.

A record is linked to a login account in exactly two ways, never by matching emails, names or Telegram:

- **Email invite** (`people:write`, or the Lead of one of the person's teams): a single-use link to the contact
  email, stored hashed, valid for 14 days; a new invite revokes the previous one. Any signed-in account can open it
  (`me.invite`) and accept it (`me.acceptInvite`), with no People permission and whatever its email. An expired
  invite is no longer open: the record's account block shows `none`, and `linking.invites` lists it with
  `status: "expired"` so it can be sent again.
- **By hand** (`admin:access` + `people:link`): search the IdP directory and link an account; nobody links their own.

Unlinking (`people:link`) takes the record's roles back in Auth with a role command, then detaches the account; its
assignments go back to `pending`. `linking.recent` lists the links of the last 30 days, with method, date and who
made them, so a mistake or a forwarded invite is easy to spot and undo.

The backend checks every role change with the same rules as Auth (`src/people/rules.ts`, shaped like Auth's
`src/auth/people-binding.ts`): no self-grants, the right permission per kind, and bounded delegation against the
role's permissions. A concept with no role bound in Auth, or with more than one, can't be assigned. Writes are
serialized by one transaction lock. Grant `idp:people:roles` to the backend's OAuth client to let it change roles.

### Bulk operations

HR and agents (through the admin MCP) work on many records at once with the same checks as the single-row procedures:

| Procedure | Input | Same rules as |
| --- | --- | --- |
| `persons.createMany` | `{ people, allowDuplicates?, dryRun? }` | `persons.create` |
| `admins.assignMany` | `{ personIds, since, capoId?, dryRun? }` | `admins.assign` |
| `teams.addMembers` | `{ teamId, since, members: { personId, role, fields? }[], dryRun? }` | `teams.addMember` |
| `linking.sendInvites` | `{ personIds, dryRun? }` | `linking.sendInvite` |
| `linking.revokeInvites` | `{ personIds, dryRun? }` | `linking.revokeInvite` |
| `assignments.approve`, `assignments.adopt` | `{ assignmentIds, dryRun? }` | see above |

- **Each row passes or fails on its own.** The answer has one row per input row, in order:
  `{ index, personId, status, reason?, message }`. `done`; `skipped` for an expected no-op (already an admin or in the
  team, already linked, an invite that still works, no open invite, a likely duplicate); `failed` when a check refused
  it, with the reason code and a message that says what to do.
- **`dryRun: true`** runs every check and returns the same rows, then rolls the transaction back: nothing is saved and
  nothing is sent to Auth. The dashboard's confirmation dialog and agents use it to say what will happen.
- **One transaction per batch** (one lock, one read of the register), of at most 500 rows, each person once. Role
  changes on linked records are then sent to Auth one command per record, with the register read once before and
  Auth's answers saved 25 at a time, and a row Auth refused fails with `auth_refused`.
- **Role changes answer within about 20 seconds.** `assignMany` and `addMembers` send commands to Auth only while
  their delivery budget lasts, then answer `{ batchId, rows }`: the rows not sent yet say Auth hasn't answered, and
  the outbox sends them (the cron sweep sends queued commands for up to 30 seconds a minute). `batches.get({ batchId })`
  shows each of the batch's changes as `waiting`, `done` or `failed`, to whoever made the call and to People readers.
  `batchId` is null when nothing went to Auth (records not linked yet, or a dry run).
- **`createMany` flags likely duplicates**: a row with the contact email, or the first and last name (ignoring case,
  accents and spacing), of an existing record or of an earlier row is skipped as `possible_duplicate`, unless
  `allowDuplicates` lists its index.
- **`sendInvites`** skips records whose invite still works (`sendInvite` sends one again), replaces expired ones, and
  says how many emails it queued and at most about how long the outbox will take to send them (`estimatedSeconds`).
  To a caller without `people:read`, an ID that doesn't exist answers like a record they may not invite to. The outbox
  sends `PEOPLE_MAIL_PER_MINUTE` emails a minute (default 20, at most 30). Exchange Online accepts about 30 a minute per
  mailbox, and the Soci outbox sends up to 20 a minute from the same sender, so the two together can go over it when
  both are busy. The outbox claims one email at a time, and doesn't send an invite's email once the invite has been
  withdrawn, replaced, accepted or has expired. An open invite whose email failed is replaced too.
- **History:** each row writes the record's activity as the single-row procedure does, and an audit event with that
  procedure's action and the record as target (`denied` for a row refused for a missing permission, `failure` for
  another refusal). The call's own event names the counts
  (`3 done, 1 skipped, 0 failed`). Dry runs and calls that skipped every row record nothing. `approve` and `adopt`,
  which have no single-row procedure, record one event naming the records they changed.

### Invite emails

Each invite shows where its email stands, in `linking.invites` and in the record's account block:
`mail: { status: "pending" | "sending" | "sent" | "failed", error, attemptedAt }`. An expired invite is listed with
`status: "expired"`; it can be sent again, or withdrawn to take it off the list.

- **Transient failures are tried again.** Graph's throttling (429), its server errors (5xx), no answer and a 30-second
  timeout leave the email `pending`, with the failure in `error`, and the outbox tries it again after 1, 2, 4 and 8
  minutes, or after Graph's `Retry-After` up to 12 minutes: at most 5 attempts within an hour, then `failed`. Emails
  due for a retry go first, and a transient failure stops that minute's sending. The outbox turns off the Graph
  client's own retries and cancels a request it stops waiting for, so that an email it tries again isn't also sent
  by the request it gave up on.
- **Any other failure is permanent** (an address Graph refuses, the sender's mailbox refused): `failed`, with Graph's
  message, and the record's activity says so. Nobody received the link: correct the contact email if needed and send
  the invite again, which issues a new link. An email whose outcome is unknown (the backend stopped while sending it)
  is `failed` too.
- **`sent` means Graph accepted it.** Graph accepts an email for an address that doesn't exist; the recipient's server
  rejects it later with a bounce to the sender's mailbox, which People doesn't read. An invite that was `sent` but never
  opened may have bounced: check the contact email.
- **The link isn't kept.** `people_invites` stores only the token's hash. The email's text in `people_mail` holds the
  link only until it is sent, fails for good or is cancelled; then the token is replaced with `[redacted]`. Migration
  `0058_people_invite_mail_status` redacted the emails already in one of those states.

A record's profile: their Politecnico course (`course_code`, from `polimi_courses`), campus, other associations, and
student representative seats (CCS, school, Senate, Board, or Other with the seat's name). Which CCS and which school
follow from the course and are never stored. Rows carry the course and campus; associations and seats are personal data,
returned only with `people:read` (`courses.list` and `associations.suggest` need it too) and kept out of the audit log.
On update an omitted profile field is left unchanged, so a client that predates them never erases them. The course
list is updated once a year from Polimi's manifesti: see `scripts/polimi-courses/README.md`.

### Deleting and merging records

- **`persons.delete({ personId, dryRun? })`** (`admin:access` + `people:delete`, separate from `people:write`: it goes
  to the Direttivo and the HR Lead) deletes a record that never became real: never linked to an account (not now, not
  by an accepted invite, not in its history, not created for a role held in Auth), and none of its roles ever sent to
  Auth (all `pending`, or ended while pending). Its open invites are withdrawn, then it goes with its assignments,
  invites, emails, HR note and history; admins who had it as Capo Admin of reference have none. Anything else is
  refused with `record_was_linked` or `role_was_sent`, whose message says what to do instead: end the roles, or merge
  the record into the right one. `persons.get` says beforehand whether it would be allowed, with `deletion: { allowed,
  reason, message }`. The audit log keeps one event with a snapshot of the record: its ID, name, contact email,
  assignments and invites, with the HR note, the phone, the profile fields, Capo scopes and the history counted, not
  copied.
- **`persons.merge({ keepId, removeId, dryRun? })`** (`admin:access` + `people:write`, and `people:link` when a link
  moves) folds `removeId` into `keepId`, two records of the same person, e.g. HR's record and the automatic one made for
  a role given by hand in Auth:
  - **Assignments** move. Where both hold a current one for a concept, one stays: the one Auth holds, or else
    `keepId`'s, with the earlier `since`, the other's team fields for the keys it lacks, and the other's Capo scope and
    Capo Admin of reference where it has none. The other is dropped. Ended ones move as history.
  - **The HR note** of `removeId` is appended to `keepId`'s under `--- From P-xxxx (Name) ---`.
  - **Contact and profile fields** (contact email, phone, course, campus, representative seats) fill only gaps in
    `keepId`; other associations are added, all of them (past the 10 an update accepts, the next update has to trim
    them), and so is the HR note in full, even past the 2000 characters `setNote` accepts. An attention flag on
    `removeId` moves to `keepId` when it has none, unless it named `keepId`.
  - **The link** of `removeId`, if any, moves to `keepId`, whose open invites then close and whose attention flag
    clears. Refused with `records_both_linked` when both are linked to different accounts: merge the accounts in Auth
    first. Once merged, a linked record's pending roles (its own when the link moved to it, or those that moved onto
    it) are sent to Auth acting as whoever merged, as after linking by hand: one they can't give waits for approval.
    Nobody merges into the record linked to their own account (`self_link`).
  - **Invites, emails, role commands and history** move to `keepId`, `removeId`'s open invites withdrawn first, and
    the history interleaves by date with an entry naming what the merge did. `removeId`'s ID is never given again.

  The answer lists every assignment of both records as it is afterwards (`kept`, `moved`, or `dropped` as it was),
  the fields filled, whether the note was appended, what happened to the link and how many invites closed: the
  dashboard's preview runs it with `dryRun: true`. The audit event names `keepId`, labelled with the record merged
  into it.

`merge` refuses while a role change for either record waits for Auth (`auth_pending`), and `delete` while an email to
the record is being sent (`mail_sending`). For an agent, both are destructive: each needs an explicit instruction per
record.

### Telegram

A person's Telegram is the account they linked to their PoliNetwork Auth account with Telegram's own sign-in. Records,
rows, My area's contacts and roster, and the Capo area carry `telegram: { id, username } | null`:

- **`id`** comes from `GET /api/internal/people-roles` for the accounts it lists, and from the access snapshot for
  the others: accounts without a bound role, as long as the snapshot lists them, which it does only for accounts
  with a permission. An account with neither (e.g. one whose roles wait for approval) shows `null`, and the
  `not_linked` filter below lists it.
- **`username`** comes from `tg_users`, which the bot keeps current: a user it knows without a username has none. For
  a user the bot never saw, or whose profile the [retention job](#process-lifecycle) deleted, it comes from Auth, which saw
  it when the account was linked and may have an old one, for the accounts `people-roles` lists: the snapshot carries no
  username. Without a username,
  `tg://user?id=<id>` still opens the chat. `tg_users` is read once People's transaction is over, so a read never
  holds People's lock while it waits for another database connection.
- **`null`** for a record not linked to an account, and for an account without Telegram linked.

`persons.list` and `admins.list` take an optional `{ telegram: "linked" | "not_linked" }`, to find who still has to
link Telegram. People keeps no Telegram username of its own: the one HR used to type (`telegramUsername`) was removed,
with its column, by migration `0059_people_drop_telegram_username`, without keeping its values. An older client that
still sends it in `persons.create`, `persons.createMany` or `persons.update` has it dropped, like any unknown key. A
backend from before the migration selects the column, so it fails People calls against a migrated database: replace it
rather than run it alongside, and before rolling back past 0059, run
`ALTER TABLE people_persons ADD COLUMN telegram_username text`.

### Account identity and the Libro Soci

A person can be both in People and a socio. The two registers share no key: People records are linked to an Auth
account (`account_sub`), Soci records to a PoliNetwork APS account (`entra_object_id`). They are joined at read time
through the account, and the join is never stored:

```text
people_persons.account_sub → access snapshot bySub(sub).entraObjectId → soci_members.entra_object_id
```

- **`persons.get`** adds `identity` for a linked record (`null` otherwise): Auth's `name` and `email`, from
  `people-roles` or, for an account without a bound role, Auth's account search; `nameVerified` when Auth says whether
  the name is the association's or self-declared; the `telegram` above; and `microsoft365Linked`, true when the snapshot
  lists a PoliNetwork APS account for it. A viewer with `soci:read` also gets `socio`: the register entry
  (`number`, `status` `active` or `ended`, `endReason`, `admittedOn`, `endedOn`, `currentFee`), or `null`. Without
  `soci:read` the field is absent, so its absence says nothing. When Auth's account search can't be read, `name` and
  `email` are `null`; when the Libro Soci can't be read, `socio` is absent (and `socioNumber` below, and `me.get`'s
  `identity.socio` is `null`). The rest is still served.
- **`persons.list` and `admins.list`** add each row's `socioNumber` (or `null`) for viewers with `soci:read`.
- **`me.get`** adds `identity: { telegramLinked, microsoft365Linked, socio }` about the signed-in account, also when it
  has no record (`state: "none"`), for My area's setup checklist.
- **`me.get`** also returns that checklist's `checklist: { notSocio, passkeyDismissed, doneSince }`: what the account
  chose ("Not a socio", the passkey item dismissed) and when the dashboard first found every item done.
  `me.updateChecklist` (`people:self`) changes the fields it's given; `done: true` keeps the first `doneSince`, `false`
  clears it. Kept per account in `people_checklists`, with or without a record, and folded into the other account
  when Auth merges two.
- **`soci.members.get`** adds `person: { id, name, roles }` for viewers with `people:read`: the record linked to the
  account whose PoliNetwork APS account is the socio's, with its current roles, or `null`.

The join finds a socio only when the account linked to the record is the one with PoliNetwork APS linked: a socio who
accepted their invite with Google shows as not a socio, with `microsoft365Linked: false`, until they link PoliNetwork APS
to that account or merge the two accounts in Auth. The snapshot lists only accounts holding a backend permission, so an
account without one (e.g. whose roles wait for approval) shows as not linked too.

## Soci

The `soci` router is the Libro Soci: one record per admission in `soci_members`, keyed on the Microsoft 365 account
(`entra_object_id`) and the member number, with the bookkeeping data the association must keep and an append-only
history in `soci_activity`. Records are never deleted, and a re-admission is a new record with a new number.
Microsoft 365 stays the source of truth for who is a socio now: a PoliNetwork account in the Soci group. The design is
the admin repository's `docs/people/soci.md`.

- **Numbers are never reused.** `soci_numbers` keeps every number a record has held. A number is free only if no record
  has ever held it and no Microsoft 365 user has it as `employeeId`.
- **One active record per codice fiscale.** Codes are validated (format, omocodia, check character) and checked
  against the birth date.
- **Admitting** (`members.admit`) runs the Microsoft 365 workflow (account, `employeeId`, licences, Soci group, welcome
  email to a typed address that isn't stored), then writes the record. A record that can't be written deletes the
  account.
- **Admitting an existing account** (`members.admitExisting`) is for someone who already has a PoliNetwork account:
  it adds that account to Soci, gives it the chosen number if it has none, and writes the record with the first fee
  paid. Nothing is created and no email is sent. A record that can't be written takes the account out of Soci again.
  `members.findAccount` looks up one account by its address and says whether it can be admitted (or is already in Soci,
  or already has a record): there is no listing of the tenant's accounts.
- **Registering** (`members.register`) writes a record for an account already in Soci, with its current number; personal
  fields are optional. `members.unregistered` lists the Soci group's accounts without a record.
- `members.list` reports mismatches: an active record whose account isn't in Soci, or an ended one whose account is.

Every `members.*` and `fees.*` procedure needs `admin:access` and `soci:read` (list, get, unregistered, fees list and
file) or `soci:write` (admit, findAccount, admitExisting, register, update, setNumber, confirm, reject, markPaid). Microsoft 365 writes run one at
a time behind an in-process lock (`src/azure/member-writes.ts`), which also remembers numbers Entra's searches don't
show yet. `azure.members` is read-only: admitting a socio and changing a member number go through `soci.members.*`.

Directory reads go through `src/azure/graph-reads.ts`: at most 4 Graph requests at once, `Retry-After` honoured on
429 and 503, backoff with jitter for GETs only, and 30 seconds per read. Pages that show the Soci group or the accounts
(`members.list`, `get`, `unregistered`, `azure.members.getAll`) share a listing being read and reuse one read in the
last 10 seconds, until the next Microsoft 365 write through the backend. Admission and numbering always read anew.

### Local CSV import preview

`scripts/soci-import-preview.ts` normalizes a UTF-8 Libro Soci CSV **locally**, without a database, Microsoft 365,
environment configuration or emails. It does not start the server, call registration/admission, or offer an apply
option. Every candidate remains unresolved pending account/register reconciliation and financial review.

Try the synthetic example from the repository root:

```sh
bun --no-env-file scripts/soci-import-preview.ts \
  --input scripts/examples/soci-import.synthetic.csv \
  --mapping scripts/examples/soci-import.mapping.json
```

The same command is available as `soci:preview`; use `bun --no-env-file --silent run soci:preview` if invoking through
the package runner to avoid its command echo. Real input, mapping files containing private labels and detailed reports
belong outside Git worktrees. Do not paste them into issue/PR bodies or console logs.

Copy the example mapping and explicitly configure:

- `delimiter`: comma or semicolon; `dateFormat`: `iso` (`YYYY-MM-DD`) or `italian` (`DD/MM/YYYY`). No guessing.
- `scope`: `active-only`, `history` (requires mapped end date/reason columns; blank ends mean active), or `unknown`.
- `columns`: required `number`, `firstName`, `lastName`, `admittedOn`; optional `alias`, `codiceFiscale`, `birthDate`,
  `birthPlace`, `residence`, `phone`, `endedOn`, `endReason`, `endNote`, `mailbox`, `entraObjectId`. Values are exact
  header names after trimming. Each source column has one assignment; remaining headers require `ignoredColumns`.
- `endReasonValues`: optional exact translations, e.g. `{ "dimissioni": "resigned" }`; targets are `lapsed`,
  `resigned`, `expelled`, `deceased`, `other`. No fuzzy matching; keys with leading or trailing spaces are refused.
- `feeEvidence`: optional `{ "label": "Quota 2025/26", "column": "Quota" }` entries. Text is retained as unreviewed;
  blanks are unknown. The tool never creates Paid/Due status, payment dates, amounts or account identities.

The console shows counts and at most 100 coded diagnostics with physical source line references and canonical field
names, errors first. Warnings every row carries (`membership_unknown`, `account_unreconciled`, `fee_evidence_*`) are
counted per code instead of listed. Exit codes: **0** preview without blocked rows (still unresolved), **2** blocked
rows, **1** configuration, structural CSV or file errors. Malformed quoting, missing/duplicate/empty/unmapped headers
and invalid UTF-8 stop the preview. Records with invalid fields remain blocked in the report, with diagnostics and
source line but no normalized candidate. Rows blocked by an end-date, duplicate or tax-code check keep their candidate
so the conflict can be inspected, and count among the normalized rows. Duplicate numbers block every affected row.
Admissions sharing a tax code are kept for review when each ends before the next starts; multiple explicitly active
admissions (`active_code_conflict`) and admissions in force at the same time (`overlapping_admissions`) are blocked.

For a full **plaintext report containing personal data**, explicitly add `--out /private/directory/report.json`.
The directory must exist outside Git worktrees; the file is created exclusively with mode 0600, and existing files
or symlinks are refused. If writing fails partway the partial file is deleted; `output_partial` means it could not
be, and must be removed by hand. Protect and delete this report like the source book. Limits: 10 MiB input, 64 KiB
mapping, 50,000 data records, 256 columns and 16,384 characters per cell. UTF-8 BOM, CRLF/LF/CR, quoted cells,
escaped quotes and embedded newlines are supported; blank physical lines, including lines of only spaces or tabs, are
skipped. Other encodings need a separate local
conversion. Local snapshot reconciliation and any future application are separate steps.

### Fees

The rules are hard-coded from the Regolamento Interno (`src/soci/fees.ts`): €5.00 per fee year, 1 September – 31
August (`2026/27`), renewals until 31 December, and the fee year after a summer admission (1 June – 31 August) is
exempt. Fees live in `soci_fees`, one per socio and year; uploaded receipts in `soci_files` (PDF, PNG or JPEG up to 10
MB, judged by content, never expired).

- **Admitting or registering** records the admission's fee year as paid (method `admission`).
- **Every day at 08:00** (Europe/Rome) `runDaily` opens the current fee year for every active socio without a fee: Due,
  with the opening email (none once 31 December has passed), or Exempt. On 1 and 21 December it reminds every socio
  whose fee is still Due, unless an opening or rejection email since that day already gave them the deadline. It is
  idempotent, and does nothing until `SOCI_IBAN` and `SOCI_BENEFICIARI` are set.
- **The socio** (`me.*`, `people:self`, found by the Microsoft 365 object ID in Auth's access snapshot) sees their
  record, fees and bank details, uploads the transfer receipt as `FormData` (`file`, `transferDate`, `declaredCents`),
  and fills in their own empty fields.
- **The Direttivo** confirms or rejects (with a reason) an uploaded receipt, or marks a fee as paid by hand, which also
  opens a fee the year hasn't opened yet.
- **Birthdays:** at 08:00 `sendBirthdays` greets every active socio born that day (29 February: the 28th in years
  without one), whatever the bank details.
- **Season's greetings:** from 24 December to 6 January the Direttivo (`soci:write`) can send one email to
  `soci@polinetwork.org` with `greetings.send`; nothing sends it by itself. The outbox keeps `greetings:<year>`, so each
  season sends it once. `greetings.get` says whether it was sent. It is one Graph request with
  a one-minute limit and no automatic retry. A failure can still mean that Microsoft accepted it, so before `send` with
  `retry` (until 6 January) check noreply's Sent Items or the message trace: an empty Soci inbox is no proof. Don't
  roll back to a version without this email while it is queued: the old worker can't finish the batch it is in.
- **Emails** (Italian React Email templates, `bun run email` to preview) go to the socio's PoliNetwork mailbox through
  the `soci_mail` outbox, drained every minute. Each email's id is its idempotency key, e.g. `reminder:2026:dec-1:12`,
  so a job that runs twice never sends twice.

| Variable           | Purpose                                                              |
| ------------------ | -------------------------------------------------------------------- |
| `SOCI_IBAN`        | The IBAN soci pay the fee to. Until it and the beneficiary are set, no fee year is opened. |
| `SOCI_BENEFICIARI` | The account holder shown with the IBAN, e.g. `PoliNetwork APS`.     |

## E-signing with the CIE

The `esign` router and `/esign/agent/*` endpoints let dashboard users sign PDFs with the Italian identity card
(CIE). The backend prepares a PAdES baseline B-B signature (incremental update with a visible stamp), the user's
[PoliNetwork Sign Agent](https://github.com/PoliNetworkOrg/sign-agent) signs the digest with the card, and the backend
embeds the CMS, then saves the signed PDF to OneDrive and emails it. See the admin repository's
`docs/esign/contracts.md` for the flow.

| Variable                        | Meaning                                                                                                                      |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `ESIGN_DRIVES`                  | JSON array of the OneDrive/SharePoint libraries the dashboard offers, see below. Without Azure credentials in-memory drives are used. |
| `ESIGN_DASHBOARD_URL`           | Dashboard origin for links in emails (default `https://admin.polinetwork.org`).                                               |
| `ESIGN_ALLOW_TEST_CERTIFICATES` | `true` accepts certificates not issued by the CIE CAs (the agent's development key). Defaults to `true` outside production. |

`ESIGN_DRIVES` lists one entry per library; `id` is a stable key stored with each request (lowercase letters, digits
and dashes, keep it when changing the rest), `label` is shown in the dashboard, `driveId` is the Graph drive ID and
`rootId` the item ID of the folder the dashboard may browse and write (default `root`, the whole drive):

```sh
ESIGN_DRIVES='[{"id":"segreteria","label":"Segreteria","driveId":"b!…"},{"id":"tesoreria","label":"Tesoreria","driveId":"b!…","rootId":"01…"}]'
```

Requirements:

- IdP permissions `esign:sign` (sign and see one's requests) and `esign:requests:manage` (create and manage requests).
  `esign:drives:manage` sets which roles and permissions may use each drive (dashboard: Signatures › Drives).
- Graph application permission `Files.ReadWrite.All` (or `Sites.Selected` with write access to the site), with admin
  consent, for the drive; emails use the existing `Mail.Send` sender.
- The dashboard proxies `/api/esign/agent/*` to this backend's `/esign/agent/*`; the agent never calls the backend
  directly. Those endpoints are authenticated only by the job's single-use ticket.
- The proxy passes on the agent's `User-Agent: PoliNetwork-eSign/<version>` (`PoliNetwork-Sign-Agent/<version>` for
  0.1.x, released before the rename). An agent older than `MIN_AGENT_VERSION` (`src/esign/agent-version.ts`) gets 426
  `agent_outdated` when it loads a job, before the PIN, and the job fails so the dashboard can say why. No User-Agent,
  a development or source build (`dev`, `v0.1.1-6-g0cb0f7b`) or an unreadable version passes; preparing a signature
  still refuses an agent without protocol 2.

Emails (`src/emails/templates`, preview with `bun run email`):

- "Signature needed" tells signers their turn started.
- "Documento firmato" sends the signed PDF to the addresses the request names, in Italian since they are often outside
  PoliNetwork. The PDF is attached up to 2 MB, otherwise linked from OneDrive; replies go to whoever sent the request.
- "Request update" tells a request's creator that a signer declined, with the reason, or that everyone signed, unless
  the creator saw it by signing last or retrying the delivery. When saving or emailing the signed PDF fails, it tells
  the creator and every manager who may retry (`esign:sign` and `esign:requests:manage`, allowed on the request's
  drives), the last signer included: the delivery runs once they have signed. Nobody is emailed about what they just
  did, each outcome is emailed once, and an email that fails is only logged.

Signatures are checked against the CIE certification authorities of the Ministero dell'Interno bundled in
`src/esign/trust`. Tests: `bunx vitest run tests/esign-*.test.ts` (validated with poppler `pdfsig` when installed).

## Groups

Telegram groups are in `tg_groups` and WhatsApp groups in `wa_groups`; `groups_view` reads both. Their ids can be
equal, so a group is named by its platform and id. Labels (`common_group_labels`) are shared by both platforms and
linked to groups by `tg_group_label_relations` and `wa_group_label_relations`. Course labels are paths,
`didattica.<school>.<level>.<course>`, and cohort labels add the academic year: `didattica.<school>.<level>.<course>.26-27`.
Other labels are flat: a campus (`leonardo`), a language (`ita`, `eng`) or a reserved label below.

Giving a WhatsApp group another invite link (`wa.groups.modify`) also resolves the open reports of its broken link, in the
same transaction, each recorded in the audit log as `web.reports.resolve`. A link with the same invite code is not a new
one, and a report about the new link itself stays open. The website reports the link it showed, usually the group's
[short URL](#links-for-clients), which stays the same whatever the invite is. So `web.reports.create` also saves the invite
it led to, and `web.reports.list` returns both, as `reportedLink` and `inviteLink`.

### Join codes

Every group of both platforms has a permanent code, such as `K7MX3P`, in `common_group_join_links`. It is the last part of
the group's public URL (`polinet.cc/g/K7MX3P`), so it never changes when the invite link does. Clients get it inside
`joinUrl` ([Links for clients](#links-for-clients)), and `groups.search.getByJoinCode` finds a group by it, for the bot and
the dashboard. `groups_view` has it as `code`.

- **Format.** Six random characters from `23456789ABCDEFGHJKMNPQRSTUVWXYZ`, which leaves out 0, O, 1, I and L. Stored in
  upper case. With 2,000 groups, a random guess finds one about every 440,000 tries.
- **Unique across platforms**, and never given to another group: the row stays when its group is deleted, with
  `removed_at` and the invite the group had.
- **Assigned by triggers** on `tg_groups` and `wa_groups` (migration `0087_group_join_links`), whoever writes the group.
  A Telegram group that comes back has its old code. So does a group added under a new id with the invite link of a
  deleted one: a chat that migrated to a supergroup, or a WhatsApp group added again. The query and a trailing slash
  don't count, as in `wa.groups.modify`. There is no time limit.
- **One code per group.** If a group that already has a code takes the link of another one, it keeps its own, and the
  other code is marked as removed.
- **Backfill.** The migration gives a code to every existing group. `SELECT common_group_join_links_backfill()` does it
  again for any group without one and returns how many it assigned, so 0 means that none was missing.
- **Shortener.** `synced_target` and `synced_at` belong to the sync with polinet.cc ([Short links](#short-links)): the link
  the shortener has for the code, null for none, and when it last took it.

`tests/group-join-links-postgres.fixture.ts` checks this in PostgreSQL, from the previous release's schema on.

### Short links

`src/polinetcc` is the client of [polinet.cc](https://github.com/PoliNetworkOrg/polinet.cc), PoliNetwork's URL shortener,
where every group with an invite link has a permanent short URL, `polinet.cc/g/<code>` (backend#145).
`src/groups/short-links.ts` keeps those URLs pointing at the current invite links. The [blog](#blog)'s articles have theirs
at `polinet.cc/b/<code>`, by the same engine (`src/polinetcc/sync.ts`): what is said here of failures, pending links, the
nightly run and its limits is true of both.

| Variable | Meaning |
| --- | --- |
| `POLINETCC_API_URL` | The shortener's API, with the `/api` path. In production the in-cluster address, `http://polinetcc-service.polinetcc.svc.cluster.local:6111/api`. |
| `POLINETCC_API_TOKEN` | A service token (`pns_...`) of the groups' namespace, created by an admin in the shortener's dashboard. |
| `POLINETCC_PUBLIC_URL` | The base of the URLs handed out, default `https://polinet.cc`. The backend never calls it. |
| `POLINETCC_GROUPS_NAMESPACE` | The namespace of the groups' links, default `g`. |
| `POLINETCC_BLOG_TOKEN` | A service token of the blog's namespace. Without it, the blog's short links are off. |
| `POLINETCC_BLOG_NAMESPACE` | The namespace of the blog's links, default `b`. |

- **Off by default.** `polinetcc`, from `@/polinetcc`, is `null` unless both the URL and the token are set; with only one
  it also logs a warning. In development, with neither, it is an in-memory shortener (`createMemoryPolinetcc`, also for
  tests), empty from a restart to the next nightly run, whose URLs lead nowhere. `blogPolinetcc` is the same with the
  blog's token, except that the URL alone is no reason for a warning. It is also `null`, with a warning, if the two
  namespaces are the same: each nightly run would delete the other's links.
- **Methods.** `upsert`, `remove`, `sync` and `list` work on the namespace, and `joinUrl(code)` is the only place that
  builds a public URL. `sync` with `prune` deletes every link that isn't in the list.
- **Failures.** An attempt lasts at most 5 seconds (30 for `sync`). Network errors, timeouts and 5xx are tried three
  times in all, which is safe because every call can be repeated; a 4xx never is. The call then rejects with a
  `PolinetccError`, whose `kind` says whether trying later can help. Logs have the operation and the status, never the
  token.
- **What is pushed.** Each group's invite link under its [join code](#join-codes), tagged `tg` or `wa`. Only `t.me` and
  `chat.whatsapp.com` links are ever sent. A group that is deleted, or has no such link, has no short URL; a hidden one
  keeps its own, since `hide` only controls listing.
- **What is pending** is never queued: it is every code whose group's link differs from `synced_target`. A failure or a
  change halfway is found again by the next run, and the first run after the shortener is configured pushes every group.
  Each write first empties `synced_target`: if its result is lost, the code stays pending, whatever link the group has by
  then.
- **When.** Each group mutation starts a push in the background after it commits, and neither waits for it nor fails with
  it. The `group-short-links` job pushes what is still pending every 5 minutes, in requests of 500 links. At 04:47
  `group-short-links-full` sends the whole list with `prune`, which repairs what was changed on the shortener and
  **deletes every link of the namespace that isn't a group's**. One request takes at most 5,000 links.
- **What the nightly run never deletes.** A deleted link loses its clicks for good, and a database restored from an old
  backup lacks the newest groups. Join codes are never deleted here, so when polinet.cc has more than 10 links whose code
  this database never gave, the run leaves them all and logs an error. With no group left it removes only the codes it
  knows, so an empty database doesn't empty the namespace.
- **One run at a time**, across processes too (an advisory lock), so that an older link never overwrites a newer one.
- **State.** `groups.shortLinks.status` (`admin:access`) gives the dashboard `enabled`, `pending` and `lastSyncedAt`: when
  the shortener last took a change or the nightly list. Each run that did something logs its counts. When links stay
  pending for more than an hour, the log has an error every hour, and `pn_job_oldest_age_seconds{queue="group_short_links"}`
  has their age, both counted from when this process first saw them pending
  ([runbook](docs/operations/incident-runbook.md#job-age)).
- **Contract.** Requests and answers follow `@polinetwork/polinet.cc`, published by the shortener's repository. It needs
  the release candidate of `@ts-rest/core` 3.53, the first version with zod 4.

`tests/group-short-links-postgres.fixture.ts` checks the sync with the real routers and the in-memory shortener.

### Replacing invite links

`tg.groups.regenerateLinks` (`tg:groups:manage`) asks the bot, on its socket, to replace its invite links of up to 25
groups, the size of one of the bot's own batches. The old links stop working for good, and the short URLs follow the new
ones. The bot saves those with `tg.groups.create` before it answers.

- **One result for each group** (`src/groups/invite-links.ts`): replaced, refused by Telegram, replaced but not saved yet
  (the bot keeps trying), not reached, or unknown. Only `refused` and `skipped` mean that the old link still works. With
  an `error` there are no results: `groups` is empty.
- **`error`** tells a bot that is offline, which was asked nothing, from one that did not answer in 60 seconds, which may
  still replace the links. A bot too old to know the request never answers it.
- **Audit log:** one event for each group, `tg.groups.regenerateLink`, also with an `error`, and the call's own with the
  counts. The links themselves are in the bot's `tg.groups.create`.

`tests/group-invite-links-postgres.fixture.ts` checks it with a fake bot.

### Links for clients

Raw invite links are only for the bot (`backend:tg:read`) and the dashboard. A client with nothing but
`backend:public:read`, such as the website, gets the short URLs instead (`src/groups/join-urls.ts`).

| Field | Bot and dashboard | Public scope only |
| --- | --- | --- |
| `link` | The invite link | The short URL, the same as `joinUrl` |
| `joinUrl` | The short URL | The short URL |

- **Where.** `tg.groups` (`getAll`, `getById`, `getByTag`, `getByInviteLink`, `search`), `wa.groups` (`getAll`, `getById`,
  `getByInviteLink`), `groups.search` and `web.freshman.getContent`. `groups.recommend` returns only
  `joinUrl`. What `wa.groups.add` and `modify` return has no `joinUrl`: the new invite isn't on polinet.cc yet.
- **`joinUrl` is null** until polinet.cc has the group's current invite, also for the moments after it changes, and always
  while the shortener is off. A group with a `link` and no `joinUrl` is one still to push.
- **A group without a short URL.** The switch `groups-short-links-only` decides what the public scope gets as `link`. Off,
  the default, it is the invite link, so no group disappears while the short links are filled in. On, it is null, and the
  website leaves the group out until its link is pushed. Turn it on when `groups.shortLinks.status` is
  `enabled` with nothing `pending`: while the shortener is off nothing is pending either, and every group would disappear.
- **Freshmen's links typed by hand**, in the resource cards and in the Telegram slots without a group: the switch hides
  those too, if they are invites.
  Public usernames such as `t.me/polinetwork` always stay.
- **Not covered:** links that editors and associations write in their own content (FAQs, projects, association profiles
  and events) are returned as written.

`tests/group-short-links-public-postgres.fixture.ts` calls every procedure of the public scope and looks for invite links. A
new public procedure fails it until it is added there.

### Search

The website's `groups.search.search` (both platforms, with labels, at most 20 results) and the bot's
`tg.groups.search` (Telegram only, with the `@tag`; the bot asks for 9) share one search, `searchGroups` in
`src/groups/search.ts`. Their inputs and outputs are unchanged, plus an optional `context`. With a
[switch](#switches) on, they also find groups by the [names of their exams](#exam-names).

- **Matching.** Every word of the query must be found, in any order, in the title, the `@tag` (`PoliInformatica_2526`
  reads as "poli informatica 2526") or the labels' words (`ingegneria-informatica`), ignoring case and accents. A word
  matches a whole word or the start of one; numbers and single letters only whole words, and `1`/`I` up to `5`/`V` are
  the same. Stop words ("di", "e", "the"…) can be missing; a query of only punctuation or symbols finds nothing. A word of five letters or more is also found with a typo,
  through `pg_trgm`'s `word_similarity` (at least 0.6). Migration `0067_groups_search` enables `pg_trgm` and `unaccent`
  and adds `f_unaccent(text)`, an IMMUTABLE wrapper of `unaccent` usable in indexes; at about 800 groups there's no
  index yet.
- **Ranking**, in `src/groups/ranking.ts`, as a sum of points (`WEIGHTS`):
  - text: the title without years is the query (100), every word in the title (80, plus up to 18 for the words in
    sequence, the title starting with the first word and whole words), every word found with some only in the tag or
    labels (55 to 65), otherwise the trigram similarity (up to 50). An [exam's name](#exam-names) gives 60 to 78, when that
    is more;
  - academic year, read from titles (`24/25`, `2024/2025`, `2024-25`) and cohort labels (`.24-25`): the current
    cohort +20, the next one +8, each year back −8 down to −40, groups without a year 0. The year changes on
    `GROUPS_ACADEMIC_YEAR_SWITCH` (`MM-DD`, UTC, default `08-01`). Use a date that occurs every year.
  - `no-reco` −50;
  - `context`: the course label or a prefix of it +20, the campus label +6, the language (`it`/`en`, from the labels
    `ita`/`eng` or the title) +4. The context comes from the caller (the website reads it from the browser), only
    reorders results, and is neither stored nor logged;
  - signals: the clicks on the group's short link, up to +5 on a log scale. Off by default; see
    [Click signals](#click-signals). Nothing may come from Telegram: [docs/groups-privacy.md](docs/groups-privacy.md).
- **Order.** Best first; ties by title, platform and id. Groups of one family are listed together where the best of
  them is: duplicates (equal normalised titles) and sections of one exam ("Basi di Dati - Sez. A-L", "… (Sezione
  Cremona)", "Informatica B"). The cohort year used for ranking also identifies the family. It can come from the title
  (including after a section marker, as in "Fisica - Sez. B 2020/2021") or from a cohort label. Course numbers such as
  "Analisi 1" and "Analisi 2" distinguish families. Groups labelled `no-reco` are clustered only among themselves,
  so a curated copy is never pulled up next to its original.
- **Hidden groups** are never returned to the website or the bot; dashboard users get them with `showHidden`.

`tests/groups-ranking.test.ts` covers the scoring, and `tests/groups-search-postgres.fixture.ts` runs golden queries
on synthetic groups against PostgreSQL (`informatica` puts the current cohort first, `basi di dati` keeps its sections
together even when a context boost scores them apart, `analisi 1` excludes Analisi 2, `fisica` keeps cross-platform
duplicates together and a past cohort's section down): run it after changing a weight or the clustering.

### Exam names

A group is often known by another name than its title: "Calculus 1" is the English name of "Analisi e Geometria 1". With the
[switch](#switches) `groups-exam-name-search` on (off by default), both searches also return the groups
[linked](#exam-links) to an exam whose Italian or English name has every word of the query, by the same rules as titles but
without typos. Turn it on once the links have been reviewed: a wrong link becomes a wrong result.

- **Score.** 78 when the query is the exam's whole name, otherwise 60 to 65. So a title with every word comes first, and a
  group found by both its title and its exam keeps the higher score.
- **How it's read.** Each process keeps the names of every loaded year in memory (`src/groups/exam-names.ts`) and reads
  them again every hour. Only a query that matches a name costs one more statement. It is apart from the search's own, so
  [prepared search](#prepared-search) and its comparison don't change.
- **Failures.** A search never fails or waits long for exams. If the names can't be read again, the last ones stay and the
  process tries again a minute later. Without any names yet, or when the exams' groups take more than a second, search goes
  on without exams.
- The filters (hidden groups, platforms, labels) are the search's.

`tests/group-exam-names.test.ts` covers the matching, and `tests/groups-search-postgres.fixture.ts` both positions of the
switch.

### Click signals

The only sign of how much a group is used is the number of clicks on its own short link: nothing comes from Telegram,
and nothing describes who clicked ([rules](docs/groups-privacy.md)). `common_group_signals_daily` has one row per group and day (Europe/Rome)
with the day's total, and is kept without expiry because a total identifies nobody. Never add a column about visitors.
Nothing fills it yet: the nightly job that reads polinet.cc is issue #214.

The [switch](#switches) `groups-click-signals` (off by default) turns the signals on. Off, what is stored is ignored.
The published privacy policy already describes the counts.

**Score** (`src/groups/clicks.ts`, with its constants in `CLICKS`): the group's clicks a day over the last 30 complete days.

- A click counts half after 10 days.
- A day counts at most 5 clicks, or three times the group's median on its other days if that is more. A script, or a link
  shared once and clicked for a few days, buys almost no rank. A real rise counts in full once it has lasted for more than
  half of the days. In a group's first days, or just after counting starts, there is little to compare with: from the third
  day, clicks that were high on most days count in full.
- The result is pulled towards the average of the groups found by the same search, as if each had 5 more days like that.
  A group listed a few days ago, which has few days of its own, moves the most. Days before a group was listed, or before
  the first stored total, don't count as days without clicks.
- A new cohort's group (label `….27-28`) starts from what the previous cohort's groups of that course (`….26-27`) get now
  or got in the same days a year earlier, whichever is more, if that beats the average. This head start halves every 10
  days from the day the group was listed.

Clicks aren't joins, and groups listed first get more of them, so they weigh at most 5 points. They order groups that
match about equally well, and can outweigh a small difference: a title that starts with the word (3 points), an exact
title of several words over a longer one that starts with them (2), or the `context`'s language (4). They never outweigh
the cohort year, a word missing from the title, or `no-reco`.

**Badge.** With at least 10 clicks in those 30 days, after the daily cap and on 5 different days or more, a group has
`badges: ["popular"]` in the results of `groups.search.search` and `tg.groups.search`. The field is missing on the
others, on `no-reco` groups and when the signals are off. The numbers and the score are never returned.

Each process keeps the clicks in memory and reads them again every 10 minutes. Only the searches made before the first read
wait for it, for at most 2 seconds. If the clicks can't be read in that time, search goes on with the last ones, or without
signals, and the process tries again a minute later. When a Telegram group migrates to a supergroup, its rows move to the
new id (`moveGroupClicks`) and it keeps the date it was listed. A deleted group's rows stay, and count again if it comes
back with the same id. `bun seed:db` fills the table with made-up clicks.

### Prepared search

Deriving every group's search text (labels, folded title, words) on each request costs most of a search. Migration
`0076_group_search_prepared` keeps it in `common_group_search_prepared`, one row per group of both platforms, rebuilt by
`common_group_search_refresh()` from the same SQL functions the live query uses (`common_group_search_fold`,
`common_group_search_words`). Statement-level triggers append to `common_group_search_invalidations`, in the writer's
transaction, every change that can alter a group's text: inserts, deletions, key, title and tag changes, label edits and
relationship moves, cascades, bulk imports and truncation. Links, visibility and timestamps are read live and append
nothing.

`searchGroups` serves only **eligible** searches from it: no hidden groups, words to find, no label filters. The others
(dashboard searches with `showHidden`, `requiredLabels`/`excludedLabels`, empty or punctuation-only queries) keep the live
query. Only the derived text comes from the prepared row; the title, tag, invite link and visibility come from the
group's row on the same platform, and hidden groups are filtered there. The token matcher, similarity, ranking, `context`
and limit are the live ones, and so are the procedures' outputs.

**Readiness per group.** An eligible search sends one statement (`gatedSearch` in `src/groups/prepared-search.ts`). In
that statement's snapshot it reads the pending invalidations of the platforms it searches, and serves when the text was
built in format 1 and none of them covers a whole platform (`platform` or `source_id` null). Groups that a pending
invalidation names, and groups without a prepared row, are derived live in the same statement, one at a time, from
`common_group_search_source`, the view the refresh itself builds from. Every other group reads its prepared row. This is
exact in every snapshot: a change appends an invalidation naming its group in the writer's transaction, and the refresh
deletes only the invalidations its snapshot saw, so an unnamed group still has the text of the last refresh visible to
that snapshot. A label rename names the groups carrying the label when its trigger runs; a relation to that label added
meanwhile waits for the rename to commit (the label is unique, so the rename locks its row against the relation's
foreign key check) and names its group itself.

The live query runs next, as its own statement, when the text is in another format, when an invalidation covers a whole
searched platform (a truncation, or the migration's marker), or beyond the limits: more than 5,000 pending invalidations
of any platform (`PENDING_LIMIT`, duplicates included; the search reads no more) or more than 1,000 groups to derive
(`DERIVED_LIMIT`). The live query stays out of
the first statement because PostgreSQL counts the cost of even a skipped branch, and above `jit_above_cost` it would
compile the plan on every search. The groups derived inside it are read through CTEs capped at those limits, so its
estimated cost stays bounded (about 50,000 with 20,000 groups and 1,000 groups to derive) and below `jit_above_cost`
(100,000) at any backlog. No `SET LOCAL jit = off` is needed.

**Serving.** Eligible searches read the prepared text, except a fixed 1 % sample (`COMPARE_SAMPLE_PERCENT`) that runs
`compare`: it serves the live result, and ranks the prepared one from the same statement (same snapshot) and compares
every field, score and position. That sample is the mismatch breaker's signal. When the prepared text is not ready, the
prepared path serves the live query (`fallback`). This is `GROUP_SEARCH_SERVING` in `src/groups/prepared-search.ts`,
not a setting; tests and the replay pass their own to measure one path.

A comparison records only counts and field names (never the query, a title, a label or an id), logged once at error
level. The first difference trips the breaker: every eligible search then runs `compare` (serves the live result) until
the process restarts. A failed statement is retried with the live query alone and logged by SQLSTATE only.
`groupSearchStatus()` in `src/groups/prepared-search.ts` reports the serving, the process's counters (`live`, `prepared`, `partial`, `fallback`, `compared`, `notReady`, `mismatches`,
`errors`; `partial` counts the searches that derived some groups live), the breaker, and from the database `ready` (no
invalidation left), `servable` (searches of both platforms are served now), `stale` (the groups they derive live), the
rows, the age of the text and the backlog of invalidations. Each search also names what served it as its call's telemetry
variant (`live`, `prepared`, `fallback` or `compare`), so `pn_rpc_calls_total` and `pn_rpc_call_duration_seconds` split
`groups.search.search` and `tg.groups.search` by path.

**Refresh.** `refreshOnce()` in `src/groups/search-refresh.ts` rebuilds the text when it is not ready: in a REPEATABLE
READ transaction, behind a transaction-scoped try-lock, with DELETE and INSERT (never TRUNCATE), deleting only the
invalidations its snapshot saw. A write committed during a refresh keeps naming its group until the next one. It
returns `refreshed`, `clean`, `busy` (another worker holds the lock) or `conflict` (serialization failures after 3
attempts) with the counts, age and backlog, and throws only unexpected errors. `groupSearchRefresher.tick()` wraps it for
the scheduler: it never throws or overlaps, refreshes at most every 5 seconds, and backs off up to 5 minutes after
failures. Every backend server process schedules the cron job `group-search-refresh`, which ticks it every 2 seconds
(`protect: true`); the try-lock leaves each refresh to one process (the collab service runs no cron job). Between
refreshes, searches derive the changed groups live: each costs about as much
as one group of the live query, so a burst of writes costs little, and only a backlog beyond the limits (or a truncation)
costs the live search's latency until the next refresh. The full refresh of 2,000 groups takes about 0.1 s.

**Checking it.** The log line `[groups] prepared search differs from the live one: serving the live search only` means
the breaker tripped; `pn_rpc_calls_total{procedure=~"groups.search.search|tg.groups.search"}` shows the eligible searches
as `variant="prepared"`, about 1 % as `compare`, and the others as `live`. `scripts/group-search-replay.ts` measures both paths on synthetic data, and
`tests/group-search-serving-postgres.fixture.ts` checks their parity and the races with writers.

### Reserved labels

- `no-reco`: the group stays searchable but is demoted (−50) and never pulled up next to a group with its title or
  family, and is left out of the [recommendations](#recommendations). Use
  it for groups people may still look for but that shouldn't be suggested: cohorts older than their course, or an
  old group that still has members after a new one replaced it.

The matchers propose it for both ([Suggestions](#suggestions)), and accepting the first one creates the label.

Junk is **hidden**, not labelled `no-reco`: test groups and closed, duplicated or superseded groups
(`TEST …`, `[Gruppo chiuso] …`, `… (duplicated)`, `[use the other group]`). Hiding a group needs `tg:groups:manage`
or `wa:groups:manage`.

### Exam links

`tg_group_exam_links` and `wa_group_exam_links` say which exams a group is for, by `exam_code`. A group can have several
and an exam can have several groups. There is one table per platform, like the labels, because ids can be equal; a link
goes when its group is deleted, and follows a Telegram group that migrates to a supergroup.

- **A group that migrates** keeps what people decided on either row, over what the matcher did by itself. Where people
  decided differently on the two, the new row's decision stays.
- **`exam_code` has no foreign key**, because each year's import replaces that year's exams. A link to an exam that no
  loaded year has any more stays, without names.
- **`course_code`** is set only when the group is one course's edition of an exam that others share, such as
  "Fisica Tecnica [Gestionale]".
- **`source`** is `manual`, `matcher` or `llm`. `created_by_sub` is null when the matcher linked the group by itself.

`groups.exams.byCourse` returns a course's exams by track, study year and elective group, each with its groups, and
`groups.exams.forGroup` a group's exams. `link` and `unlink` need `groups:labels:write`. Linking by hand accepts the
suggestions for the same exam, and turns a link that the matcher made by itself into that person's. Accepting a
suggestion never changes a link that a person made. Unlinking rejects them, or writes a rejected one if nothing had
suggested the exam, so the matchers don't bring the link back.

### Suggestions

`common_group_suggestions` is a queue of proposed changes for a person to accept or reject. Accepting makes the change
through the code that the direct change uses, and is recorded in the audit log as that change.

| Kind | Accepting it | Needs |
| --- | --- | --- |
| `exam` | links the group to an exam | `groups:labels:write` |
| `label`, `no_reco` | gives the group a label, and creates it if it is a new cohort's or `no-reco` | `groups:labels:write` |
| `label_course` | links a course label to a Politecnico course (`common_group_label_courses`) | `groups:labels:write` |
| `hide` | hides the group | `tg:groups:manage` or `wa:groups:manage` |

- `groups.suggestions.list` returns only what the caller could accept, so its policy asks only for the dashboard.
  `accept`, `reject`, `acceptMany` and `rejectMany` check the permission of each suggestion. In a bulk call each one is
  its own transaction, and one that fails doesn't stop the others.
- An `exam` suggestion says where the exam is taught (`examProgrammes`): each course with its study years, CFU, campuses
  and languages, in the newest loaded year, and the tables open to many courses that list it.
- A decided suggestion stays: a source never proposes the same thing twice (`common_group_suggestions_once`).
- `platform` and `group_id` are null for `label_course`, and `label_id` for the others. `tg_group_id` and `wa_group_id`
  are computed from them only for the foreign keys, which delete a group's suggestions with it.

The matchers fill the queue (`src/groups/matchers`). They compare names, with no model or network, and run each night
(the `group-matchers` cron job, 05:11) and on `groups.suggestions.run`. A lock lets one run at a time, and a run and
people's decisions wait for each other (`holdOffMatchers` in `src/groups/changes.ts`).

- **Exams.** Each visible group's title against the names of every loaded year, in Italian and English. Titles and names
  are first written the same way: case, accents, articles, abbreviations ("Fond.", "Info"), Roman numerals, "Analisi 1"
  for "Analisi Matematica 1", sections ("~ A-CM"), academic years. Groups labelled `extra` are left out, and a group
  with a course's label only gets exams with exactly its title.
- **Which course an exam is for.** Many exams share a name. A title can name its courses ("[Gestionale]",
  "[Aut – Info]"): then only their exams match, and if none has that name, the one of theirs with every word of the title
  is proposed ("Elettronica [Informatica]" is "Fondamenti di Elettronica"). With an abbreviation of several courses in
  the list ("Mat" is Matematica and Materiali) a person checks. Otherwise a range of surnames can tell: a
  course splits all its exams by the same ranges, which are learned from the links that people made
  (`matchers/sections.ts`). These matches are at most `high`, since the ranges change over the years.
- **Courses.** Each `didattica.*` label against the courses' names, level and campuses. A label can be several courses:
  the same one under the old and the new regulation. A cohort label follows its course's label.
- **Course and cohort labels** (`course-titles.ts`). Each unlabelled group whose title is a course's name and nothing
  else, apart from the level ("LT", "Magistrale", "MSc"), the campus, the years and words like "Polimi", gets that
  course's label: `….ingegneria-aerospaziale`, or `….ingegneria-aerospaziale.24-25` when it names a cohort. The course
  leads to its labels through the crosswalk above; until a person confirms a label's courses, the matcher's guess at the
  label's own level and campus is used, and nothing is `exact`. A group that has a course's label can only get its
  cohort. "Polimi Matricole 2026/27" gets `didattica`, which puts it on every course page, while its year is the current
  one or the next.
- **Campus and language tags** (`leonardo`, `online`, `ita`, `eng`…), if the label exists and the group has none of its
  kind: the course's, if it has only one, or else what the title says ("[ENG]", "Bovisa").
- **Cohorts that are over.** `no-reco` for a group whose last cohort began at least as many academic years ago as its
  course lasts: 3 for a bachelor, 2 for a master, 5 for a single-cycle course. Not for an exam's group, unless it has a
  course's label.
- **Junk** (`hygiene.ts`). `hide` for tests, closed groups and copies, by their title. Groups of one platform with the
  same title get `no-reco`, or `hide` without an invite link: **all of them do, so accept all but the one to keep**. If
  their labels differ they are not copies, but one without labels can be a copy of each of them: then keep every group
  whose labels set it apart, and set aside the one without. Groups labelled `extra` are checked for junk only. A
  group that a person refused to hide is read like any other, whatever its title says.

A pending suggestion of any kind but `exam` is withdrawn by the next run when it no longer holds: the title changed, a
person chose the label, the other copy is gone, the matcher reads a label better. One that still holds gets the run's
confidence and reason, so a label becomes `exact` once a person has confirmed its courses, and goes on waiting for a
person.

Taking a label off a group (`groups.labels.untagGroup`) rejects its suggestion, or writes a rejected one if nothing had
suggested it, so the matchers don't bring the label back.

| Confidence | Exams, and courses for labels |
| --- | --- |
| `exact` | the title is the exam's name. Every code with that name is linked, unless the title names a course |
| `high` | the name with typos or with something else next to it, such as "(VENDO)" |
| `medium` | an acronym, a small part of the name, a title that can also be a course's, or an activity that every course has ("Tirocinio", "Workshop") |
| `low` | courses only: the slug shares some of the name's words |

**Automatic links.** With `GROUPS_EXAM_AUTO_ACCEPT=on`, the default, `exact` exam matches become links at once. A person
decides on everything else, and also on `exact` matches for a group with a course's label, with an exam linked by hand
or with one already rejected. Set it to `off` to leave every match in the queue.

**Automatic labels.** Off by default, because labels decide what the website shows. The [switch](#switches)
`groups-label-auto-accept` gives a group its course's or cohort's label at once when the match is `exact`: the course's
name, only one label that fits, and a crosswalk that a person confirmed. A person still decides on a cohort whose label
doesn't exist yet or that is over, for a group with a label they refused, and on every suggestion that was already
waiting.

| Confidence | Labels for groups |
| --- | --- |
| `exact` | the course's whole name, or the name without "Ingegneria" next to "Polimi", a level or "Matricole" ("Polimi Aerospaziale"); only one label fits |
| `high` | the same, through a crosswalk nobody confirmed; the name without "Ingegneria" and nothing next to it; a name that an exam has too ("Polimi Chimica"); tags, tests, closed groups, past cohorts |
| `medium` | several labels fit (two campuses, two schools, bachelor and master), part of a name, an acronym; groups with the same title |

`tests/group-label-suggester.test.ts` lists the titles, and `tests/group-label-suggestions-postgres.fixture.ts` checks
the queue, the switch and the audit events in PostgreSQL. For exams and the crosswalk,
`tests/group-matchers.test.ts` lists the titles and labels the matchers must read, and
`tests/group-suggestions-postgres.fixture.ts` checks the queue, the permissions and the audit events in PostgreSQL.

### Language model pass

Some groups stay without a suggestion, or with an unsure one: renamed exams ("Measurement Systems for Industry 5.0"),
abbreviations ("Progetto di API"), sections ("Economia PJ-ZZZ"). `scripts/group-suggestions/llm.ts` asks a language model
about them. It is a batch that a maintainer runs by hand, not a service: **after each
[yearly import](scripts/polimi-courses/README.md)**, once the matchers have run on it, or when many groups are left. Its
answers are pending suggestions with the source `llm`, for a person to decide on. The matchers never accept one for what
the model said. But if the group gets the exam's exact name later, they link the exam by themselves, as they do for any
group, and that settles the model's suggestion of it too.

- **Which groups.** The visible ones without an exam or a course's label, except those labelled `extra` and those with a
  pending `exact` match, proposal to hide them for what their title says, or earlier answer of the model.
- **What the model chooses from.** The 15 exam names and 6 course labels closest to the title by trigrams (`pg_trgm`),
  what an acronym in the title stands for, and the cohorts of those labels for the years it names. What a person refused
  for the group is left out. An answer that isn't a candidate is dropped, and so is one that no longer holds when it is
  written. "None" is an answer too. A chosen exam is suggested with every code of that name, or only with those of the
  course that the title names, as the matchers do. A label without a course of the catalogue is never a candidate: link it
  to its course first.
- **What is sent.** The titles, the campus and language labels, and names and codes of the catalogue and of our course
  labels: no ids, links, tags or anything about members. No personal data may go to the provider, which the privacy policy
  doesn't list ([groups-privacy](docs/groups-privacy.md#titles-sent-to-a-language-model)).
- **Titles that can be a person's name stay here.** A title goes only if the catalogue, or a short list in
  `title-filter.ts`, has every word of it, apart from short acronyms and sections in capitals. So a misspelt word keeps its
  group here too: place those by hand. Titles with "Prof.", an `@`, a link or a phone number stay as well.

Set these in the shell, never in a file of the repository, next to the `DB_*` variables and `ENCRYPTION_KEY` that every
script of the backend needs:

| Variable | Value |
| --- | --- |
| `GROUPS_LLM_MODEL` | the model, such as `claude-opus-5-6` |
| `GROUPS_LLM_API_KEY` | a key of the Anthropic API; `--print-payload` works without it |
| `GROUPS_LLM_EFFORT` | optional: `low`, `medium`, `high`, `xhigh` or `max`; the model's default otherwise |
| `GROUPS_LLM_PROVIDER` | `anthropic`, the default, or `fake`: always the first candidate, for development, only with `--dry-run` |

1. **Read what would be sent**: `bun scripts/group-suggestions/llm.ts --print-payload`. It prints the exact requests and
   calls nobody. Look for titles that name a person. Don't skip this: the filter can't tell a surname that is also a word
   of the catalogue, or one of two or three capitals next to a known word, and only your reading catches those. Do steps
   3 and 4 right after: each run reads the titles again, so for a group added or renamed since your reading there is only
   the filter. If time has passed, read the payload again first.
2. **List those in a file** outside the repository, one a line: a group (`tg:-100123`, `wa:12`) or words of the title. Pass
   it with `--deny <file>` from now on, and check the payload again.
3. **Try it**: `--dry-run --deny <file>` asks the model and prints a report in Markdown, without writing. The report has the
   titles that were sent, and only counts the others, so it can go on GitHub.
4. **Run it** without `--dry-run`. It asks again, so its answers can differ from the trial's.
5. **Review** the suggestions in Admin (`groups.suggestions.list` with `source: "llm"`). They stay when the group is
   renamed, as the matchers' exam suggestions do, and keep it out of the next run until all of them are decided. If they
   no longer fit the title, reject them: the next run asks again, without those candidates.

If a request fails, the other answers are written, the report says so and the script exits with 1: run it again, and it
asks only about the groups still open. The report gives the tokens used. Expect about 1,000 input tokens a group: for 90
groups, about a dollar or less with Claude Opus 5.6 and a few cents with Claude Haiku 5.5, at the prices of December 2026.

`tests/group-llm-suggestions.test.ts` checks the filter, the candidates, the answers and the payload, and
`tests/group-llm-suggestions-postgres.fixture.ts` the whole pass in PostgreSQL, both with a fake model.

### Rollover

Once a year, after `GROUPS_ACADEMIC_YEAR_SWITCH` (1 August by default). It is a review: nothing has to be relabelled.

1. **Check the courses.** The [yearly course update](scripts/polimi-courses/README.md) should be in: a new course has no
   label until somebody creates it.
2. **Run the matchers**: `groups.suggestions.run`, or wait for the night. If there are `label_course` suggestions, decide
   on them first and run the matchers again, since the labels of the groups follow them. For the groups that are left,
   run the [language model pass](#language-model-pass).
3. **Accept the new cohort's labels** (`kinds: ["label"]`). The first one accepted for a course creates its label
   (`….27-28`).
4. **See what is missing** with `groups.labels.missingCohorts`:
   - `unconfirmed`: the labels whose courses are still the matcher's guess. Go back to step 2 for these first, because a
     wrong guess can hide a course from the other two lists.
   - `labels`: the course labels without a visible group for the new cohort. Create the group, or give the label to the
     one that exists under another title. When `courses` is empty no course of the catalogue is linked to the label, so
     check whether it is still taught.
   - `unlabelled`: the courses that take first-year students and have no label. Create the label with
     `groups.labels.create` and start again from step 2, which proposes its course.
5. **Accept `no-reco` for the past cohorts** (`kinds: ["no_reco"], confidence: ["high"]`). Rejecting one is for good.
   `medium` ones are groups with the same title: decide on those one by one, and keep every group that is really a
   different one.
6. **Take `didattica` off last year's freshmen's group.** Nothing proposes to remove a label.

`missingCohorts` takes an `academicYear`, to prepare the next one before the switch date.

### Recommendations

`groups.recommend` has three public queries (`backend:public:read`), for the website's course pages and the bot. They keep
no state: what the caller says of the student is never stored, logged or counted, and a failure logs its SQLSTATE only.
They use the public catalogue, the groups' labels and [exam links](#exam-links), and the [clicks](#click-signals); nothing
from Telegram ([rules](docs/groups-privacy.md)).

A `context` has a `course` (a course label or a Politecnico code) and optionally `campus` (its label), `lang`, `studyYear`
and `cohort`, the first calendar year of the academic year of enrolment.

**`forContext`** returns a course's sections in the order to show them. Each has a `reason` with a code, for clients to
write in their language; an empty section is left out. `limit` applies to each section.

| Reason | What is in it |
| --- | --- |
| `course` | the course's groups that name no academic year |
| `school`, `level` | the groups labelled with exactly the course's school, then its level |
| `everyCourse` | the groups labelled `didattica`, for the whole university, such as the freshmen's |
| `cohort` | the groups of the cohort's year. While the current year has none, the previous year's: `academicYear` says which |
| `examsOfYear` | the exams of one study year, in the catalogue's order, one section a year |
| `electives` | the exams listed only in elective groups. Those open to every course are left out |
| `popular` | the groups of all these with the `popular` badge, most clicked first. Only with the click signals on |

- **Tracks are merged.** `tracks` is null when all of them list the exam, and otherwise says which do. With a campus, or a
  label that is only at one, tracks taught only elsewhere are left out.
- **An exam without a group** stays, with `groups: []` and the course's first group in `courseGroup`.
- **Another course's edition** of an exam (the link's `course_code`) is never shown.
- **Old and new regulation.** A label reads the newest catalogue of the current one; a code reads its own. Labels are matched
  to codes by `common_group_label_courses`: a label without a row there gets no exams.
- **`studyYear`** keeps only that year's exams and the electives open to it.

**`related`** returns the groups next to one, each with its reason. Groups of the same exam (`sameExam`, such as other
sections) come first. The others follow by how specific the relation is, whatever its reason: an exam that a course lists
in the same study year and track (`sameYear`), or a course that lists the exam (`course`, `cohort`). The fewer courses list
the exams, the higher the group. With a context whose course lists the exam, only that course counts, and so it is for a
group that is one course's edition. A group without exams, hidden or unknown gets none.

**`popular`** returns the groups with the most clicks in a context, or labelled `extra` without one, optionally of one
platform. Only groups that earned the badge are listed, never the numbers. It is empty while the click signals are off.

In all three, hidden and `no-reco` groups are left out, and so are duplicates: one group per title on each platform, or
one in all for popular lists. Of two groups with one title `related` keeps the closer, `forContext` the one with the best
score, and popular lists the most clicked. A group has its platform, id, title, labels, badges and `joinUrl`, its
[short link](#short-links). `joinUrl` is null until the group's current invite has been pushed to polinet.cc, also after it
changes, and always while the shortener isn't configured. The invite link itself is never returned.

Exam links count whoever made them, the matcher's [automatic ones](#suggestions) included.

The rules are pure functions in `src/groups/recommend.ts`, over what `src/groups/recommend-store.ts` reads in a fixed number
of statements. `tests/group-recommendations-postgres.fixture.ts` checks them on a made-up catalogue in PostgreSQL.

### Exam catalogue

`polimi_exams` and the tables around it (`src/db/schema/polimi/index.ts`) hold the exams of each Politecnico course,
from the public manifesti: Italian and English names, tracks, study year or elective group, campus, period, CFU and
languages. Two academic years are loaded: 2026/27, and 2024/25 for the last full catalogue of the old `270` courses,
whose names groups made years ago still use. Association promotions read them to target exam groups
(`src/associations/promotion-sources.ts`), and [recommendations](#recommendations) and [search](#exam-names) read them too.

The import is run by hand once a year. Its runbook is
["Yearly exam update"](scripts/polimi-courses/README.md#yearly-exam-update):

- **When:** after Polimi publishes the next year's manifesti, in spring, and after the course list's own yearly update.
  Course pages need the new year by September.
- **Run time:** about 1.5 hours for a year, one page every 5 seconds or so. A cache lets a stopped run continue.
- **Review:** the run prints what to check and the exams added, removed and renamed. It compares with the year's own
  file when it replaces one, or else with the newest earlier year that covers mostly the same courses; a first run may
  have none to compare with. The year's file and the migration that loads it go in one pull request. Only that academic
  year's rows are replaced.
- **Groups:** the next nightly run of the matchers proposes the new exams to the groups that have their names (see
  [Suggestions](#suggestions)).

## Acknowledgements

`web.acknowledgements` is the website's `/ringraziamenti` page: projects (a name, an optional link to a page of the
site or an http(s) address), their sections (a name and an icon from `acknowledgementIcons`) and the people credited in
them, by name, each with an optional tag shown under the name. A project can list people directly and in sections at
the same time. Every list keeps its own order. The website and the dashboard read it with `list`; writes need
`web:content:write` and are audited.
Migration `0061_web_acknowledgement_projects` copied the page's two old lists: the website's role groups became the
sections of "Redesign Sito Web" (each person's note became their tag), and the projects list became one project per
Italian note or English-only note, with people without either note in "Altri progetti". A differing English note is
kept on its contributor's credit. The old tables (`web_acknowledgement_groups`, `web_acknowledgements`) are left in
place until that copy is verified.

Prepare matching dashboard and website releases for the cutover. The backend applies migration `0061` at startup,
and older clients call procedures that the new backend has removed.
Stop accepting acknowledgements writes on the old backend and let in-flight writes finish before starting migration
`0061`. Keep legacy writes disabled until all old backend instances are retired. Once the migration succeeds, use
the new dashboard to restore any project links you want to keep before directing public traffic to the new website.
The migrated links start empty.

## Blog

`web.posts` ([`src/posts`](src/posts)) is the blog's articles: written and reviewed in the dashboard, in Italian and
English, and shown by the website (PoliNetworkOrg/admin#298). [docs/blog.md](docs/blog.md) has the Markdown a body can
contain.

**Who.** Every call needs `admin:access` and one of three permissions, created by hand in PoliNetwork Auth:

| Permission | What it allows |
| --- | --- |
| `web:posts:write` | Create posts. On one's own: edit, ask for a review, set the address and delete, until it is published or scheduled for the first time |
| `web:posts:publish` | On every post: open, publish, schedule, unpublish, send back, set the address once it is published or scheduled. No text |
| `web:posts:manage` | Everything on every post, and the tags. In Auth it must imply the other two |

A post belongs to the account that created it. Another writer's post is `POST_NOT_FOUND`. `admin.get` says in `can` what
the caller can do to it. Scheduling counts as publishing here: from then on a publisher sets the address and a manager
deletes. Cancelling the schedule before its date gives both back to the author.

**Draft and versions.** `web_posts` has the working draft, `web_post_versions` a copy of what was published each time,
never changed afterwards. Saving changes only the draft, so the website keeps the published version until the next
`publish`. The state is not stored: `review` (a review was asked for, whether or not the post is online), `draft`,
`scheduled`, `published`, or `changed` (online, with a draft that isn't published).

- **`revision`** goes up with every change to the draft, and to the address until the first publication. `saveDraft`,
  `requestReview`, `setSlug` and `publish` take the one the caller read, and answer `STALE_REVISION` (a `CONFLICT`) if it
  has changed: nobody writes over somebody else's text, and what was reviewed is what goes online. Saving the same draft
  again always succeeds, so a lost answer can be retried.
- **`publish`** refuses a draft with something missing (`INCOMPLETE`), and names every missing text in `error.data.issues`:
  title, summary and body in both languages, and the cover's alternative text if there is a cover. An English text that is
  the same as the Italian one counts as missing. It names the images without alternative text too, by their line.
- **Dates.** `at` schedules a post that isn't online. No job is needed: a version is online once `published_at` has passed,
  and the public reads check it. `first_published_at` never changes once it has passed. A post that is online
  changes at once and keeps both dates.
- **Author's name.** `publish` reads it from Auth's directory and saves it in the version, so a public read never waits for
  Auth. An account without a name can't have a post published (`AUTHOR_WITHOUT_NAME`).

**Images.** `images.upload` takes a PNG or JPEG up to 10 MiB for a post the caller can edit, 20 an hour for each account.
Its content decides what it is, not its name. The file itself is never stored: only WebP copies up to 1920 pixels wide and
a JPEG for link previews, in the public Blob container, without the metadata (a photo says where it was taken). An
image belongs to one post, and is deleted with it.

- **`image_ids`** has every image that a draft or a version shows, cover included, read from the bodies when the draft is
  saved. `admin.get` finds the draft's `images` by it.
- **Unused ones** go at night, 7 days after the draft stopped showing them, or after the upload if it never did
  (`POST_IMAGES_RETENTION_DAYS`, so that removing one can be undone), with the [switch](#switches)
  `post-images-cleanup` on (off by default). One that any version ever published shows stays, even if the post is offline or
  shows it no more. Each batch holds up the blog's writes while it deletes its rows, so a draft can't start showing an
  image that is going. The files are deleted after the rows: one that can't be is logged with its address
  (`[posts] could not delete an image's file`), and nothing shows it. A process that stops in between leaves the files
  without a log line.

**Addresses.** `/blog/<slug>`, the same in both languages, by the projects' rule. A post without one gets it from its
Italian title when it is published (`suggestedSlug` shows it before). An address that was online stays in `web_post_slugs`,
so no other post ever gets it. While its post is online, `web.posts.get` answers to it with the post, whose `slug` is the
current one: the website redirects. Once the post is deleted it leads nowhere (`post_id` is null). `anteprima` is the
website's.

**What the website reads.** These take `backend:public:read`, or `admin:access` in the dashboard. A post that isn't online
is the same `POST_NOT_FOUND` as one that never existed, and nothing says that one is scheduled. No answer has an account's
subject, an email address or a reviewer's note.

| Procedure | What it gives |
| --- | --- |
| `web.posts.list` | A page of posts without their bodies, by first publication, the newest first. An unknown `tag` gives none |
| `web.posts.get` | One post, by its address or by one it had, with the `id` that never changes |
| `web.posts.index` | Every address with its last change, for the sitemap |
| `web.posts.tags.published` | The tags of the published posts, and how many each has |
| `web.posts.preview` | The draft that a preview link shows |

- **`publishedAt`** is the first publication, **`updatedAt`** the date of what is online.
- **Tags** are those the published version had, with the names they have today. A deleted one disappears.
- **Reading time.** 200 words a minute, without the Markdown, and never less than one. `publish` counts it and the version
  keeps it, so the list reads no body.

`admin.published` gives the dashboard what is online or scheduled, to compare the draft with.

**Preview links.** Whoever can open a post in the dashboard can make a link to its draft (`admin.createPreviewLink`) and
end all of the post's links (`admin.revokePreviewLinks`). A link shows the draft as it is at each visit, without an
account.

- **The token** has 256 random bits and is only in that answer: `web_post_preview_links` has its SHA-256. The audit log
  names the post and the expiry, never the link. Logs, traces and error events never have inputs or query strings, and
  `tests/telemetry-privacy.test.ts` checks it with a token.
- **A link lasts 7 days** (`POST_PREVIEW_LINK_DAYS`) or until its post is deleted. An unknown, expired or revoked one is
  `POST_NOT_FOUND`. The nightly retention job deletes the expired rows.
- **20 for each post** can work at the same time: one more ends the oldest.

`WEBSITE_URL` (default `https://polinetwork.org`) is the origin of these links, of the posts' `urlIt` and `urlEn`,
and of the pages their short links lead to.

**Short links.** Each published post has two, `polinet.cc/b/<code>`, one for each language, since `/blog/<slug>` is the
Italian page and `/en/blog/<slug>` the English one. `src/posts/short-links.ts` keeps them, as
[Short links](#short-links) says for the groups, with the job `blog-short-links` every 5 minutes and
`blog-short-links-full` at 04:52, which deletes nothing when polinet.cc has more than 4 links that this database never
had.

- **Codes** have five characters of the groups' alphabet. Each run gives them to the posts that are online without any, so
  a scheduled post gets its links within 5 minutes of its date, and turning the shortener on covers every post. They never
  change, and `web_post_short_links` keeps those of a deleted post (`post_id` is null) so that no other gets them.
- **Only online posts** are sent. The links of a post taken offline stay as they were, whatever its address becomes, and
  follow it again when it is back. A deleted post loses them, at the next run if the shortener is down.
- **What clients get.** `shortUrlIt` and `shortUrlEn` are null until the shortener has the link, and always while it is
  off (`shortLinksEnabled` in `admin.list` and `admin.get` says so). They stay after a change of address: until the next
  push they lead to the old one, which redirects.

**Audit log.** `saveDraft` is not recorded, since the editor saves every few seconds. Everything else is, without the
texts or the reviewer's note. The target's label is the title.

## Freshman content

`web.freshman` exposes fixed-slot content for the website and authorized admin editors. Migration
`0026_freshman_content` initializes 10 resources, 8 Telegram links and 5 existing/new FAQs, preserving matching
catalog entries. Selected FAQs/categories must be replaced in Freshman before deleting them from the catalog.
Each Telegram slot links a group from `tg_groups` (`updateTelegramCard`): the website gets the group's
[short URL](#links-for-clients), and the group's title unless the editor set a display name. A slot whose group is deleted has no link until an
editor picks another. Migration `0046_freshman_telegram_groups` linked the slots whose link matched a group's invite
link or public tag; the others keep their old link until an editor picks a group.
Cards keep their Italian texts in `title` and `description` and the English ones in `titleEn` and `descriptionEn` (a
Telegram slot only has `titleEn`); an empty English text means the website shows the Italian one. Migration
`0053_website_english_texts` translated the cards still showing 0026's text. The acknowledgements' projects, sections
and tags have `nameEn` and `tagEn` in the same way.
The development seed also initializes the card slots and selections; `--force` clears those selections before
replacing the sample FAQ catalog.

## Association mail delivery

The association portal queues its emails in `web_association_mail`; a cron sweep sends them with `AssociationDelivery`
(`src/associations/delivery`), the only sender. Each sweep first applies the retention: a `dispatching` mail whose lease
expired becomes `unknown`, closed mail is deleted 30 days after it closed, and unknown mail is reduced and expired (see
below). It then claims up to 20 mails, one at a time, each for five minutes, and counts the attempt before sending. Just
before sending it checks the invitation, the representation, suspensions and the recipient again, then marks the mail
`dispatching`. An acceptance within 60 seconds closes it as `delivered`. A definite refusal is tried again after 1, 2,
4… minutes, at most an hour, and the 20th attempt closes it as `undeliverable`. A send whose outcome cannot be known (no
answer, a timeout, a crash after the mark, an acceptance the database could not save) becomes `unknown` and is never
sent again on its own. An answer that arrives within five minutes after a timeout still closes it, unless an operator
settled it first. Claims use `FOR UPDATE SKIP LOCKED` and every write is fenced by the attempt, so several processes
never send a mail twice.

Portal reviewers (`associations:review` with `admin:access`) see, with `associationPortal.delivery.overview`, how many
mails are in each open state, how long the oldest unknown one has waited, and each unknown attempt's id. Once the
provider's message trace for its Message-ID (`<association-{id}@polinetwork.org>`) has settled it,
`associationPortal.delivery.resolve` closes it as delivered or not delivered. A mail confirmed as not delivered can be
sent again (`resend: true`) within seven days. The resend needs permissions read from a fresh access snapshot and gets
one more attempt. After seven days an unknown mail keeps only its id, and it is deleted after 30 days, like closed mail.

Every sweep also exports the queue's state: `pn_job_oldest_age_seconds{queue="association_mail"}` (how
long the oldest due mail has waited) and `pn_delivery_unknown_outcomes` (unknown outcomes no operator has settled),
counts and ages only. The provider call is traced as `association_mail.send` with the transport, never the recipient.
The sweep runs on the process runtime (src/runtime/association-delivery.ts); its log lines go to the process log.

During a rolling update from an image that still had the legacy sender, both run for a few seconds. Both claim only
`pending` and `leased` rows with `SKIP LOCKED` and move `next_attempt` to a five-minute lease, so they don't take the same
row at once. The one window left is the legacy sender's own: it doesn't recheck its lease before calling the provider, so
if its recipient checks took longer than the five-minute lease, the new worker could claim the row and both could send.
The trigger of migration `0075` fences database transitions, not provider calls; it refuses the oldest image's claims of
`dispatching` or `unknown` rows
([docs/operations/delivery-recovery.md](docs/operations/delivery-recovery.md)).
