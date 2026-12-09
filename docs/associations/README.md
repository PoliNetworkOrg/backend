# Association registry API and release

`associationPortal.*` is a user-only `backend:admin` API. Any authenticated user can apply, usually with a Google account: representatives rarely have a PoliNetwork APS account. Approvers (operators) need `admin:access` and `associations:review`, which the Direttivo holds in PoliNetwork Auth.

## Access: the approved representation

PoliNetwork Auth cannot scope access to a single association, so it gives representatives nothing: the approved representation in an association's record is the only thing that lets a representative act on it, and only on it. Access starts as soon as an approver approves the representation and ends when it is revoked, the representative leaves, or the association is archived (suspending blocks writes but keeps the representation). Only approvers are recognized through Auth, by `admin:access` and `associations:review` together. The backend sends nothing to Auth.

- **Every representative is approved**, collaborators included. A responsible proposes collaborators (invite or membership request); nothing opens until an approver approves. At most 10 representatives per association, active and awaiting approval together; a role change for an active representative adds no one.
- **Request limits**: an account opens at most 20 access and representative requests a day across associations, counted under a per-account advisory lock so concurrent requests can't pass the limit together. Approver proposals and redirects are staff actions and use a separate exemption. Any address can receive at most one invitation per rolling day, even if a proposal is withdrawn.
- **Account merges** (`applyAssociationMerge`, in `applyAccountMerge`): representations, requests, applications and command keys move to the surviving account. Two active representations keep the stronger role. If either account had been removed, the merged record stays inactive and pending proposals involving that ended representation are closed. Other duplicate open requests for the surviving account are closed.
- **Audit**: every portal mutation is recorded, the association as target; commands keep the decision fields, never profiles, free text or invitation tokens.

The registry separates association identity, active membership, review requests and the approved public profile. Registration and access approval do not publish content. Directory and lookup show active, published associations. For an unpublished association, an approver can still invite an applicant or redirect their registration. Access requests default to collaborator if the association has a responsible, otherwise to responsible. An approver can select a role when approving an access request. Content approval atomically changes the published profile. Invitations are single-use, expire after 14 days and store only token hashes in registry state; accepting binds the actual account but requires operator approval. Notes and other applicants' evidence are filtered from scoped responses. Explicit withdrawal revokes invitation tokens. Losing sponsorship closes pending proposals made as a representative. Archiving ends all representations and closes pending representation requests even if the association is later reactivated.

Migration `0062_association_portal.sql` (after `0061_web_acknowledgement_projects`) backfills existing public associations with distinct UUIDs and preserves numeric catalog IDs, profiles and publication; the portal validates legacy URLs on read with the same parser as profile edits and omits invalid values. All imported entries start without representatives. JSON state (stored as jsonb objects, see `jsonObject`) and its mail outbox are updated within PostgreSQL transactions; row locks serialize decisions, revisions detect stale edits, and per-account command keys support exact retries and conflict if reused with different content. Duplicate registrations can be redirected atomically to access requests on an existing association. No destructive record deletion is exposed.

`web.associations.getAllAssociations` retains the existing public response and adds `extraLinks` for repeated platform links (including Twitch). It reads only published registry snapshots, never private working profiles, notes, membership or evidence. Legacy mutation procedures now return `PRECONDITION_FAILED`; callers must use the reviewed registry.

## Calendar events

`associationEvents` lets an association's representatives propose events and PoliNetwork approve them for the website's calendar (migration `0063_association_events`: `web_association_event` and its history, `web_association_event_transition`, which a trigger keeps append-only).

- **Who:** any representative of an active association drafts and edits drafts; a responsible sends the event to PoliNetwork, withdraws it, cancels and deletes it; an approver (`admin:access` + `associations:review`) asks for changes, approves, rejects, cancels and deletes. Representatives of a suspended association can still read its events.
- **Statuses:** draft → submitted → changes requested, approved or rejected; approved → cancelled. A responsible editing an approved event sends it back to submitted, and it leaves the website until it is approved again. An event that waited in the queue past its start can still be approved until it is over. Deleting hides the event everywhere but keeps the row and its history (`deleted_at`), where a `deleted` entry names who deleted it and why.
- **Co-organizers:** other registered, active associations chosen by the owner. Their representatives see the event read-only; an approver who also represents a co-organizer still acts as PoliNetwork. The website lists only those with a published profile.
- **Website:** `web.associations.getUpcomingEvents` returns approved and cancelled events of published associations that are not over yet (an event without an end counts as over a day after it starts), with `status`. Venues are free text; `campus` stays `null` for websites that still read it.
- **Email:** only PoliNetwork's decisions (changes, approval, rejection, cancellation, deletion) and its public comments, never what representatives did themselves. They go through the same outbox to the author and the last submitter while they still represent the association, with the standard layout and a header per outcome (`association-event-*`).
- **Retries:** the admin picks the event ID, so a retried creation finds the event it made; one that carries other content, or comes after the event was deleted, conflicts instead. Commands carry the event's revision, so a retried command conflicts instead of applying twice. Account merges move the author and the submitter; the notification address stays the one stored at creation or submission until the next submission.
- **Posters:** `associationEvents.uploadPoster` takes a PNG or JPEG up to 5 MiB and 16 megapixels, re-encoded like logos and counted in the same upload limit (the quota is taken before decoding, so a burst of bad files cannot keep the decoder busy).
- **Audit:** `command` keeps the action, the event, its association and the status before and after, never titles, descriptions or notes, which stay in the event's history.

## Uploaded images

Event posters and association logos must be images uploaded through the portal (`uploadPoster`, `uploadLogo`), stored in the configured Azure Blob container, so that an image PoliNetwork approved cannot change afterwards behind an outside URL. A logo already in the record, such as one imported from the old website, stays allowed until it is replaced.

## Deployment

Migrate/deploy backend, then deploy admin (PoliNetworkOrg/admin#210). For the calendar events: backend#201, then admin#226, then the website (web#226), whose `/eventi` page needs the events endpoint. Nothing needs to change in PoliNetwork Auth: `associations:review` already exists and the Direttivo holds it. The old admin editor cannot write during the interval. The web PR can precede either because it supports responses without `extraLinks`. Use the normal migration procedure and database backup; these changes do not deploy or migrate production automatically. The migration normalises legacy values to the registry contract (only http(s) links and logos, valid emails). Stop all old backend instances before migrating: writes they make to `web_associations` afterwards are not seen by the registry. Representative names and emails come from the IdP directory, with one shared refresh per process, a one-minute cache and a fallback to the bare subject. Revoking or leaving cancels that account's pending representation requests. Unpublishing deletes the compatibility row atomically. Republishing restores the same numeric ID. A database restore still restores the visibility at the time of the backup.

Keep `ESIGN_DASHBOARD_URL` at `https://admin.polinetwork.org` (shared existing dashboard setting), configure the existing mail transport and Azure Blob storage. The existing cron worker drains the durable outbox every minute; failed messages retry with capped backoff and a stable Message-ID. Pending invitation links are encrypted with an outbox-specific key derived from `ENCRYPTION_KEY`. Withdrawn and expired invitations are skipped when the worker claims them. Retries can produce duplicate emails. Claims count against a 20-attempt cap, after which messages can be marked `Undeliverable` and retries stop. Sends run outside the transaction, and stale workers cannot finalize a newer claim. Finished rows are scrubbed and purged after 30 days. Invites go to the supplied email. Approval targets the account that explicitly accepted, and its notifications go to the accepting address when known. Logo uploads use Redis for the shared rate limit and are decoded and re-encoded as static PNG or JPEG.

The admin's `docs/associations/README.md` describes the operator and representative workflow.

## Release checks

1. Verify sign-in with two clean external (Google) accounts and a Direttivo account in staging.
2. Run the upgrade from the current backend schema against a disposable copy. Verify existing associations and their numeric IDs, then restore the pre-upgrade backup to rehearse rollback.
3. Exercise an application or invite, approval and revocation: the representative can act on their association right after approval, and on no other. Check mail and logo upload in staging before exposing the website link.
4. Release the calendar events after the base: propose an event as a collaborator, submit it as the responsible, approve it, check it on the website, then cancel and delete it. Check the email for each decision.

## Verification

Run `bun run check`, `bun run typecheck`, `bun run test`, `bun run build`. Unit/router tests cover scopes, account isolation, registration versus publication, invitation acceptance, revocation, last-responsible handling, duplicate redirection, revisions and idempotency.

For integration, provide a disposable PostgreSQL server with user/password `seed_test` and `SEED_TEST_DB_PORT`, then run `bun run test tests/associations-postgres.test.ts`. The fixture creates and drops only its own random test database and checks backfill, stable IDs, concurrent create/review, persistence, publication and non-destructive unpublish.

`tests/associations-preview.fixture.ts` is a local browser harness, not an application entrypoint: it trusts synthetic test identities and must never be deployed. Real login, email delivery and Blob upload require a staging smoke test with configured external services.
