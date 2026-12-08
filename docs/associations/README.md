# Association registry API and release

`associationPortal.*` is a user-only `backend:admin` API. Any authenticated user can apply, usually with a Google account: representatives rarely have a PoliNetwork APS account. Approvers (operators) need `admin:access` and `associations:review`, which the Direttivo holds in PoliNetwork Auth.

## Access: the approved representation

PoliNetwork Auth cannot scope access to a single association, so it gives representatives nothing: the approved representation in an association's record is the only thing that lets a representative act on it, and only on it. Access starts as soon as an approver approves the representation and ends when it is revoked, the representative leaves, or the association is archived (suspending blocks writes but keeps the representation). Only approvers are recognized through Auth, by `admin:access` and `associations:review` together. The backend sends nothing to Auth.

- **Every representative is approved**, collaborators included. A responsible proposes collaborators (invite or membership request); nothing opens until an approver approves. At most 10 representatives per association, active and awaiting approval together; a role change for an active representative adds no one.
- **Request limits**: an account opens at most 20 access and representative requests a day across associations, counted under a per-account advisory lock so concurrent requests can't pass the limit together.
- **Account merges** (`applyAssociationMerge`, in `applyAccountMerge`): representations, requests, applications, command keys, linked contacts, ongoing handovers, promotion and event authors and notification lists, and queued notifications move to the surviving account. A representation held by both keeps the stronger role and stays inactive if either account had been removed, so a merge never undoes a revocation.
- **Audit**: every portal mutation is recorded, the association as target; commands keep the decision fields, never profiles, free text or invitation tokens.

The registry separates association identity, active membership, review requests and the approved public profile. Registration and access approval do not publish content. Content approval atomically changes the published profile. Invitations are single-use, expire after 14 days and store only token hashes in registry state; accepting binds the actual account but requires operator approval. Notes and other applicants' evidence are filtered from scoped responses. Explicit withdrawal revokes invitation tokens.

Migration `0061_association_portal.sql` (after main's 0060) backfills existing public associations with distinct UUIDs and preserves numeric catalog IDs, profiles and publication; the portal validates legacy URLs on read with the same parser as profile edits and omits invalid values. All imported entries start without representatives. JSON state (stored as jsonb objects, see `jsonObject`) and its mail outbox are updated within PostgreSQL transactions; row locks serialize decisions, revisions detect stale edits, and per-account command keys support retries. Duplicate registrations can be redirected atomically to access requests on an existing association. No destructive record deletion is exposed.

`web.associations.getAllAssociations` retains the existing public response and adds `extraLinks` for repeated platform links (including Twitch). It reads only published registry snapshots, never private working profiles, notes, membership or evidence. Legacy mutation procedures now return `PRECONDITION_FAILED`; callers must use the reviewed registry.

## Portal extras (programmes, contacts, promotions, home, events, handover, credits)

### Data model

What changes together with membership and review stays in the registry's JSON aggregate; what grows per association, is queried across associations, or needs database-enforced invariants has its own table with a foreign key to `web_association_registry.id`.

| Data | Where | Why |
| --- | --- | --- |
| Programmes, campuses, cross-programme flag, public contacts | `profile` in the aggregate | Part of the public profile: reviewed and published with it |
| Non-public contacts, collaboration flag, handover | Aggregate (`contacts`, `collaboration`, `handover`) | Saved at once but must change atomically with membership (revocation flags contacts, closes a handover) |
| Programme and campus catalogue | `web_association_catalogue` (0062) | Shared by all associations, managed by operators; programme keys are the group-label paths |
| Promotion requests | `web_association_promotion` + append-only `web_association_promotion_transition` (0063) | Many per association, an operator queue across associations by status and date |
| Calendar events | `web_association_event` + append-only `web_association_event_transition` (0064) | Same, plus the public calendar query |
| Credits | Append-only `web_association_credit_entry` + `web_association_credit_config` (0065) | A ledger, never a JSON field: unique indexes forbid a second debit per request, a second reversal per debit and a second grant per period |
| Retry keys for the tables above | `web_association_command_key` (0063) | Per-account command keys outside the aggregate, purged after 30 days by the cron worker |

Older records gain the new aggregate fields through the 0062/0064 backfills and `normalizeRecord` on every read. The registry is stored as jsonb objects since #186 (`jsonObject`), so no repair migration is needed.

### Concurrency

Writes to promotion requests, events and the ledger take a shared lock on the association's registry row (a revocation waits for them, and they recheck membership under it), then an exclusive lock on the request. Credit postings additionally take a per-association advisory lock, so two approvals cannot spend the same balance. Revisions reject stale edits; per-account command keys are rechecked after locking, so a concurrent retry returns the first result instead of applying twice.

### Flows

- **Programmes, campuses, contacts.** `save` validates catalogue entries (retired ones may stay where already listed). `contacts` saves non-public contacts at once and puts public ones into the working profile; history records labels and visibility, never names or phones. `directory` filters contacts per viewer: public for everyone, `associations` for representatives of active associations, all for the association's own representatives and operators.
- **Promotion requests** (`associationPortal.promotions.*`). `draft → submitted → changes_requested → approved → scheduled → published`, exits `rejected` and `withdrawn`. Channels follow RRI art. 4.7. Only the responsible submits. Operators comment (optionally internal), request changes, approve, reject, schedule and mark published with a link; publishing stays manual. Every transition queues the `association-promotion` email. Before sending a promotion or event notification, the worker checks that the association isn't archived and that the recipient still has an active representation, then reads their email from the Auth accounts directory (the one representative names come from). A directory outage leaves the notification eligible for retry.
- **Home** (`associationPortal.home`). Pending actions computed from current state; operator counters for profiles, access, promotions, events and handovers.
- **Events** (`associationPortal.events.*`). `draft → submitted → (changes_requested) → approved`, exits `rejected` and `withdrawn`; public only once approved. `web.associations.getUpcomingEvents` returns approved events not yet over, only for published associations. A promotion request can reference its association's own event.
- **Handover.** `handoverStart`, `handoverConfirm`, `handoverComplete` (optionally leaving), `handoverCancel`; closed automatically when the outgoing responsible leaves, is removed or is revoked. It never changes representations by itself: the successor is a representative approved by the Direttivo as usual, and only then can the handover complete. Leaving at the end is the same as `leave`: it ends the outgoing responsible's representation and withdraws their pending requests. Only the outgoing responsible, while they still represent the association, continues it; an operator can cancel it.
- **Credits** (`associationPortal.credits.*`). Off by default. Rules seeded from RRI art. 4.7 (amounts in hundredths). Approval debits, rejection or withdrawal after approval reverses. Operators grant, adjust and run the semester grant.

### Release notes and deploy order

Stacked on #186. Nothing needs to change in PoliNetwork Auth: deploy #186, then this backend, then admin#210 and admin#183.

1. Back up the database. Stop old backend instances, as for #186.
2. Deploy this backend: it runs migrations 0062–0065 on start, after #186's 0061. 0062 seeds programmes from the group labels (review their humanised names in Associazioni › Corsi e sedi) and the six campuses; 0065 seeds the credit rules **turned off**.
3. Deploy the admin. It parses older responses with defaults, but its new screens need this backend.
4. Deploy the website at any point: it works with the current backend (no filters, no events) and with this one.
5. After release: check one association's public page, the catalogue names, and the email outbox with a promotion request in staging.

`associations:credits:manage` exists in PoliNetwork Auth and the Direttivo holds it. With `admin:access`, it permits credit configuration, semester operations and adjustments. Catalogue, promotion and event reviews use `associations:review` with `admin:access`. Representatives act through their approved representation alone, with no Auth role. The bonus in RRI art. 4.7 is assigned manually pending a source for enrolment counts. Each association can receive one credit per semester restricted to eligible associated courses with fewer than 1,000 combined bachelor’s and master’s enrolments or fewer than 1,000 single-cycle enrolments. Single-level courses are assessed manually.

## Deployment

Migrate/deploy backend, then deploy admin (PoliNetworkOrg/admin#210). Nothing needs to change in PoliNetwork Auth: `associations:review` already exists and the Direttivo holds it. The old admin editor cannot write during the interval. The web PR can precede either because it supports responses without `extraLinks`. Use the normal migration procedure and database backup; these changes do not deploy or migrate production automatically. The migration normalises legacy values to the registry contract (only http(s) links and logos, valid emails). Stop all old backend instances before migrating: writes they make to `web_associations` afterwards are not seen by the registry. Representative names and emails come from the IdP directory, cached for one minute with a fallback to the bare subject. Revoking or leaving cancels that account's pending requests. Rolling back just the application requires care: legacy public rows retain the last approved content even after a registry unpublish, so old readers could expose hidden entries. Restore the coordinated version, not an old reader in isolation.

Keep `ESIGN_DASHBOARD_URL` at `https://admin.polinetwork.org` (shared existing dashboard setting), configure the existing mail transport and Azure Blob storage. The existing cron worker drains the durable outbox every minute; failed messages retry with capped backoff and a stable Message-ID. Sent invite URL bodies are scrubbed. Delivery is at least once: a row is leased briefly, sent outside any transaction, closed as undeliverable (text scrubbed) after 20 attempts, and purged 30 days after delivery. Invites are addressed to the supplied email; approval still targets the account that explicitly accepted.

The admin's `docs/associations/README.md` describes the operator and representative workflow.

## Release checks

1. Verify sign-in with two clean external (Google) accounts and a Direttivo account in staging.
2. Run the upgrade from the current backend schema against a disposable copy. Verify existing associations and their numeric IDs, then restore the pre-upgrade backup to rehearse rollback.
3. Exercise an application or invite, approval and revocation: the representative can act on their association right after approval, and on no other. Check mail and logo upload in staging before exposing the website link.
4. Release the extras after the base. Credit rules, grants and adjustments require the separate `associations:credits:manage` permission. Course-size bonus automation waits for a verified enrollment source.

## Verification

Run `bun run check`, `bun run typecheck`, `bun run test`, `bun run build`. Unit/router tests cover scopes, account isolation, registration versus publication, invitation acceptance, revocation, last-responsible handling, duplicate redirection, revisions and idempotency.

For integration, provide a disposable PostgreSQL server with user/password `seed_test` and `SEED_TEST_DB_PORT`, then run `bun run test tests/associations-postgres.test.ts`. The fixture creates and drops only its own random test database and checks backfill, stable IDs, concurrent create/review, persistence, publication, non-destructive unpublish, jsonb objects and invitation lookup, the catalogue seed and registry backfill, contact visibility, promotion idempotency and concurrent decisions, event publication with append-only transitions, and concurrent debits with an append-only ledger. `tests/seed-db.test.ts` also needs a `seed_review_test` database on the same server.

`tests/associations-preview.fixture.ts` is a local browser harness, not an application entrypoint: it trusts synthetic test identities and must never be deployed. Real login, email delivery and Blob upload require a staging smoke test with configured external services.
