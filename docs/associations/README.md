# Association registry API and release

`associationPortal.*` is a user-only `backend:admin` API. Any authenticated user can apply, usually with a Google account: representatives rarely have a PoliNetwork APS account. Approvers (operators) need `admin:access` and `associations:review`, which the Direttivo holds in PoliNetwork Auth.

## Access: the approved representation

PoliNetwork Auth cannot scope access to a single association, so it gives representatives nothing: the approved representation in an association's record is the only thing that lets a representative act on it, and only on it. Access starts as soon as an approver approves the representation and ends when it is revoked, the representative leaves, or the association is archived (suspending blocks writes but keeps the representation). Only approvers are recognized through Auth, by `admin:access` and `associations:review` together. The backend sends nothing to Auth.

- **Every representative is approved**, collaborators included. A responsible proposes collaborators (invite or membership request); nothing opens until an approver approves. At most 10 representatives per association, active and awaiting approval together; a role change for an active representative adds no one.
- **Request limits**: an account opens at most 20 access and representative requests a day across associations, counted under a per-account advisory lock so concurrent requests can't pass the limit together.
- **Account merges** (`applyAssociationMerge`, in `applyAccountMerge`): representations, requests, applications and command keys move to the surviving account. A representation held by both keeps the stronger role and stays inactive if either account had been removed, so a merge never undoes a revocation.
- **Audit**: every portal mutation is recorded, the association as target; commands keep the decision fields, never profiles, free text or invitation tokens.

The registry separates association identity, active membership, review requests and the approved public profile. Registration and access approval do not publish content. Content approval atomically changes the published profile. Invitations are single-use, expire after 14 days and store only token hashes in registry state; accepting binds the actual account but requires operator approval. Notes and other applicants' evidence are filtered from scoped responses. Explicit withdrawal revokes invitation tokens.

Migration `0061_association_portal.sql` (after main's 0060) backfills existing public associations with distinct UUIDs and preserves numeric catalog IDs, profiles and publication; the portal validates legacy URLs on read with the same parser as profile edits and omits invalid values. All imported entries start without representatives. JSON state (stored as jsonb objects, see `jsonObject`) and its mail outbox are updated within PostgreSQL transactions; row locks serialize decisions, revisions detect stale edits, and per-account command keys support retries. Duplicate registrations can be redirected atomically to access requests on an existing association. No destructive record deletion is exposed.

`web.associations.getAllAssociations` retains the existing public response and adds `extraLinks` for repeated platform links (including Twitch). It reads only published registry snapshots, never private working profiles, notes, membership or evidence. Legacy mutation procedures now return `PRECONDITION_FAILED`; callers must use the reviewed registry.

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

For integration, provide a disposable PostgreSQL server with user/password `seed_test` and `SEED_TEST_DB_PORT`, then run `bun run test tests/associations-postgres.test.ts`. The fixture creates and drops only its own random test database and checks backfill, stable IDs, concurrent create/review, persistence, publication and non-destructive unpublish.

`tests/associations-preview.fixture.ts` is a local browser harness, not an application entrypoint: it trusts synthetic test identities and must never be deployed. Real login, email delivery and Blob upload require a staging smoke test with configured external services.
