# Progetti portal API

`web.projectPortal.*` lets the people who run a community project manage it from the admin dashboard
(PoliNetworkOrg/admin#80). It is a user-only `backend:admin` API: any signed-in account can call it, Google accounts
included, without a permission. The contract is [`src/projects/contract.ts`](../../src/projects/contract.ts), which the
admin keeps a copy of; the logic is [`src/projects/service.ts`](../../src/projects/service.ts).

## Who can do what

| Level | Who | Check |
| --- | --- | --- |
| Signed in | Any account | `policy({ user: { scope: "backend:admin" } })` |
| Owner | A row in `web_project_owners` | The service, on every call (`NOT_OWNER`). Auth knows nothing of it. |
| IT Lead | `admin:access` and `projects:review` | `review.*` and `owners.*`: the policy names `projects:review`, the router adds `admin:access`. `invites.*` admits any signed-in account and the service lets the IT Lead act as an owner would. |

`projects:review` is created by hand in PoliNetwork Auth and given to the IT Lead role only. `web:content:write` keeps
the direct edits in Web › Projects (`web.projects.*`: category, order, slug, delete) and decides no request.

Ownership starts when the row is written (an approved claim or new project, the IT Lead's `owners.add`, or an accepted
invitation) and ends when it is deleted (`leave`, `owners.remove`, or the project's deletion). A project has at most 10
owners, its open invitations included, counted under the project's row lock: a claim, `owners.add`, an approval and a
new invitation are refused with `OWNER_LIMIT` once owners and open invitations make 10. The last owner may leave.

## Requests

`web_project_requests` holds claims, new projects and change proposals. Every write raises `revision`; a decision locks
the project, then the request (`FOR UPDATE`), the same order as `web.projects.deleteProject`, which closes the project's
open requests (`closed`) in its transaction before the row goes.

A claim needs a message (up to 1000 characters) and a verification: an address or a number to be contacted at, or a
message written to one of the projects' Recapiti (`message`, accepted only while `to` is one of them). The Recapiti
(`supportContacts`, `review.setSupportContacts`) are the projects' own, in `web_project_settings`, apart from the
associations' ones. The verification is returned only to the requester (`request`, `mine`) and to `review.get`; never in
the directory, a project, the queue or the audit log, which keeps the method alone.

The verification is personal data, kept only while someone may need it: it is cleared at once when the request is
withdrawn or closed (its project deleted, an account merge that answered it, or a duplicate: the claim it becomes keeps
it), and 30 days after an approval or a rejection (`PROJECT_VERIFICATION_RETENTION_DAYS`, the nightly retention job in
`src/retention.ts`). The request itself, with its message and outcome, stays.

The IT Lead reads only what was sent to them: `review.list` and `review.get` leave out drafts and every request without
`submittedAt`, such as a draft discarded before it was sent. A change that goes back to a draft (withdrawn or rejected)
loses its `submittedAt`, so what its owners write next is theirs alone until they send it again.

After an account merge the surviving account keeps one claim per project, and none on a project it manages: the others
close.

Names come from PoliNetwork Auth's directory, cached for a minute. A call waits for it only until its first answer;
after that, an account it doesn't list is "Account senza nome" until the refresh ends, never its raw subject.

## New projects and change proposals

What a request proposes is `ProjectContent`: title, descriptions, link, logo and resources, never the category or the
order, which only Web › Projects sets. Only a new project may suggest a slug.

- `saveCreation({ id, content, message, verification?, revision? })` saves a new project as a draft under the id the
  browser generated. The same call again changes nothing and answers as the first did; a different one needs the draft's
  revision. A draft may lack the message, the verification and either description; `submit` refuses it without them
  (`MESSAGE_REQUIRED`, `VERIFICATION_REQUIRED`, `DESCRIPTION_REQUIRED`). An account has at most 10 new projects open
  (`OPEN_REQUEST_LIMIT`).
- `saveChange({ projectId, content, startedFrom?, revision? })`: any owner creates or updates the project's single open
  proposal (`NOT_OWNER` for anyone else), which every owner reads with `request` and `get(...).openChange`. The partial
  unique index keeps one open per project; saves lock the project. Whoever sent it and left the project reads it again,
  with `request` and `mine`, only once it is decided.
- A change draft keeps in `base` the published content it was prepared against, also once withdrawn or sent back, and
  never returns it. The fields it leaves as they were there follow the direct edits made in Web › Projects since, when
  its owners read it (`request`) and when it is sent; one edited on both sides keeps the proposal, and the review shows
  it as a difference from the website. The resources are one field. A field saved as the website shows it proposes
  nothing any more. The whitespace around a text is never a change. A draft without a base proposes every difference.
- `startedFrom` is the published content the editor started from: `published` in `request` for a draft (and in what
  `saveChange` returns), the project as read otherwise. It says which fields the owner edited: one equal to it is
  untouched and follows the website, any other is proposed, also one put back to what it was before a direct edit.
  Without it, the backend compares with the draft's own `base`, or for a first save with the website as it is then.
- `submit({ id, revision })` sends a draft. A change stores the published content then in `base` and becomes the
  sender's; one that changes nothing is refused (`NO_CHANGES`), and so is one that would leave the project without
  one of its descriptions (`DESCRIPTION_REQUIRED`). Only a draft is edited or sent (`REQUEST_SUBMITTED`).
- `withdraw({ id, revision })`: a claim or a new project is withdrawn; a change waiting for the IT Lead goes back to a
  draft, and a draft change is discarded (withdrawn).
- `uploadLogo(FormData { requestId, file, revision? })`: PNG or JPEG judged by its bytes, not its declared type (an SVG
  or a spoofed type is `INVALID_LOGO_TYPE`), at most 1 MiB (`LOGO_TOO_LARGE`), decoded and re-encoded as the
  associations' logos are, and saved in the draft at once (its revision goes up). With a `revision`, one that is no
  longer the draft's is `STALE_REVISION`, before anything is stored. Uploads share the associations' rolling window per
  account. A content's logo is none, the request's own upload, or for a change the project's current logo
  (`LOGO_NOT_UPLOADED` otherwise), so a request can only ever name, and lose, its own image.
- `review.approve({ id, revision, slug? })`: a new project goes online in News, after the last News project, with the
  slug given, the one suggested or one generated from the title (`DUPLICATE_SLUG` when taken), its resources, and its
  requester as owner (`source: "creation"`). A change applies only the fields that differ from `base` (title,
  descriptions, link, logo, and the resources as a whole), so a direct edit made in Web › Projects since it was sent
  stays for the fields the proposal didn't change; the category, the slug and the order never change.
- `review.reject` closes a new project (`rejected`) and sends a change back to a draft with the reason.
- `review.markDuplicate({ id, revision, projectId })` closes a new project (`closed`, `duplicateOf`) and opens a claim
  on the existing project with the same message and verification, where the request was in the queue (none when the
  requester already owns it or is already waiting on it).

Logos are deleted from blob storage once no project and no request names them: a draft's logo replaced by another, and
the logo of a request closed without approval (withdrawn, rejected, a duplicate, or closed with its deleted project),
whose content then names none. A project's published logo is never deleted here.

## Invitations

An owner invites someone else to manage the project by email (PoliNetworkOrg/backend#251), as a representative invites
another to an association. `web_project_invites` keeps each invitation: the address, the SHA-256 of its token
(`token_hash`; the token itself is only in the email), who invited, when it expires, who accepted it and when, the claim
an acceptance opened (`request_id`) and when it was revoked. Deleting the project deletes its invitations.

- `invites.create({ projectId, email })`: any owner of the project, or the IT Lead (`NOT_OWNER` for anyone else).
  Valid for 14 days and once. Refused for an owner's own address (`ALREADY_OWNER`, by the addresses Auth's directory
  knows for the owners), for an address with an open invitation to the project (`INVITE_OPEN`; an expired one is
  deleted and gives way), for an address invited to the project in the last day, even if since revoked, and once the
  account sent 20 invitations in a day across projects (`INVITE_LIMIT`, tRPC `TOO_MANY_REQUESTS`), so that revoking
  and inviting again sends no stream of emails; and when owners and open invitations already make 10 (`OWNER_LIMIT`).
  Returns the invitation as `invites.list` does.
- `invites.list({ projectId })`: the project's open invitations, oldest first, with their full address and who sent
  them, for its owners and the IT Lead (the admin's project page and the IT Lead's Owner card).
- `invites.revoke({ id })`: any owner of the project or the IT Lead revokes an open invitation (`INVITE_NOT_FOUND` once
  it is accepted, revoked or expired). An invitation stays valid if its sender leaves the project. When the IT Lead
  removes an owner, the project's open invitations that owner sent, and those sent to their address, are revoked.
  The address is both the one last known and the one read fresh from Auth's directory, so that an account that has just
  changed address keeps no invitation, to the old one or to the new; without a readable directory it is the one last
  known, and the removal goes through anyway. The project's other open invitations stay, for whoever they were sent to,
  and keep the removed account (`removed_owners`, which follows account merges): with one of them it opens a claim for
  the IT Lead, as any account the invitation wasn't sent to. An invitation sent after the removal works as usual.
- Whoever becomes an owner another way (`owners.add`, a claim approved) has the open invitations to their address on
  that project revoked in the same transaction, before the owner limit is counted: they take the place that was held for
  them.
- `invitation({ token })` (signed in): what the landing page shows of an open invitation: the project (id, title, slug,
  logo), who invited (name), the address masked (`u•••@example.org`), when it expires, whether the viewer's account is
  the only one Auth's directory finds for the invited address (`addressMatches`, what `invites.accept` would find; from
  the address last known while the directory cannot be read), whether the viewer was removed from the owners since it was
  sent (`removedOwner`, and `addressMatches` is then false) and whether the viewer already owns the project (`mine`).
  Never the token or the full address. `INVITE_NOT_FOUND` for an unknown, accepted, revoked or expired token,
  except that an owner of the project still reads one no longer open, with `mine`: they have nothing left to accept.
- `invites.accept({ token, verification?, message? })` (signed in), once:
  - by the account that uses the invited address (the only one Auth's directory, read fresh, finds for it), the viewer
    becomes an owner at once (`source: "invite"`, `addedBy` the sender), vouched for by whoever invited, with no
    verification; a claim of theirs waiting on the project is approved with it;
  - by any other account, or by an owner removed since it was sent, the viewer doesn't become an owner: a `submitted`
    claim opens for the IT Lead. `verification` is then required (`VERIFICATION_REQUIRED`, `UNLISTED_CONTACT` as for
    `claim`), and `message` is kept, or a sentence saying it came from an invitation. The IT Lead's `review.get` shows
    the invited address, who invited and whether the requester was removed from the owners since (`invite`, with
    `removedOwner`). The invitation is used: its place among the owners is freed, and the claim is approved within the
    limit like any other.
  While the directory cannot be read nobody accepts (`SERVICE_UNAVAILABLE`), and the invitation stays open. The same
  account accepting again gets the same answer and records nothing; any other account finds nothing
  (`INVITE_NOT_FOUND`). An owner gets `ALREADY_OWNER`, an account with a claim waiting on the project `CLAIM_OPEN`,
  and the invitation stays open for either.

The invitation's email goes through the outbox (see [Emails](#emails)) to the invited address, with the link
`<dashboard>/projects/invite?token=<token>`. The audit log records each call by the invitation and its project's title
(`web.project.invite`), never the address, the token, the claim's message or its verification (only the method); an
acceptance also records the owner it added (`web.projectPortal.owners.add`), the claim it opened
(`web.projectPortal.claim`) or the claim it approved (`web.projectPortal.review.approve`).

## Home

`home` (signed in) is what the admin's Home shows an account: separate from anything about associations, and computed
from the requests afresh on every call.

- `projects`: the projects the viewer owns, all online, by title, each with its open proposal (`change`: `draft`,
  `submitted`, or `rejected`, a draft the IT Lead sent back, which keeps its `decisionReason` until it is sent again).
- `items`: `{ kind, projectId, requestId, requestKind, title, at, urgency }`, by urgency (`action`, `todo`, `info`),
  then newest first.

| Kind | When | Urgency | `at` |
| --- | --- | --- | --- |
| `change.rejected` | A proposal for one of the viewer's projects, sent back | `action` | decided |
| `creation.draft` | The viewer's new project, not sent | `todo` | last saved |
| `change.draft` | A proposal for one of the viewer's projects, not sent | `todo` | last saved |
| `request.submitted` | The viewer's claim or new project, waiting | `info` | sent |
| `change.submitted` | A proposal for one of the viewer's projects, waiting | `info` | sent |
| `request.rejected` | The viewer's claim or new project, rejected in the last 30 days | `info` | decided |
| `invite.pending` | An open invitation to the viewer's address (Auth's directory), for a project they don't own | `action` | sent |

A claim or a new project appears only on its requester's Home; a proposal on every owner's, since they share it, and on
nobody's once they leave. A rejected claim is left out while the account owns the project (an owner who leaves within
the 30 days sees it again), once the account claims it again, however that later claim ends (rejected, it is the one
shown; one an account merge closed doesn't count), and once the project is deleted. Approved, withdrawn and closed
requests leave no item (an approved one is among `projects`). `counters` (submitted claims, new projects and changes) is
for the IT Lead (`admin:access` with `projects:review`) only, null for everyone else.

An `invite.pending` item has the project and its title, no `requestId`: the link to accept is only in the email. New
kinds may ship before the admin knows them; the admin keeps an unknown kind with a generic sentence. A new kind is added
to `PROJECT_HOME_ITEM_KINDS` and given its urgency in `HOME_URGENCY` (`src/projects/service.ts`).

## Emails

An invitation emails the invited address (see [Invitations](#invitations)). A decision emails, in Italian, whoever it
concerns: the requester of a claim, a new project or a change when the IT Lead
approves or rejects it (`review.approve`, `review.reject`), the requester of a new project marked as a duplicate
(`review.markDuplicate`), and a claimant whose waiting claim `owners.add` approves. A change's decision also goes to
the project's other owners, each only while they still own it, and a rejected change's to its requester on the same
condition: it went back to a draft that only the owners read and correct. The account that decided gets none, so the IT
Lead is never emailed about their own queue (the navigation's counter shows it). Each email links to the project, a
rejected change's to its requests (`?tab=requests`), and a rejected claim's or new project's to the requester's own
(`/dashboard/projects?view=requests`); the reason is read there, never in the email.

The emails are queued in `web_project_mail` in the transaction of the decision or invitation: one that fails queues
nothing, and a saved one always has its emails. The `project-mail` cron job (`src/cron.ts`) sends them every minute with
`drainProjectMail` (`src/projects/mail-outbox.ts`), with the associations' delivery policy
(`src/associations/delivery/policy.ts`) but not their delivery states: at most 20 a run, each claim a counted attempt
under a 5-minute lease, a minute's backoff doubling up to an hour after a failure, 20 attempts, and closed rows deleted
30 days after they close.

No account's address is stored, and no address is logged. A decision's email names an account (`to.sub`); its address is
read from PoliNetwork Auth's directory once per run that has something to send. An account without an address cancels
its email. A directory that cannot be read fails the attempt, and so does an account it doesn't list: the email is
retried, by then for the account it was merged into, if it was. A closed row keeps ids only (the email, the request or
invitation, the account and how it ended: `Delivered`, `Canceled`, `Undeliverable`), and a failed send logs the email's
id, never the provider's error, which may quote the address. The template is `ProjectUpdateEmail`
(`src/emails/templates/project-update.tsx`) with the Progetti headers; Message-ID `<project-<id>@polinetwork.org>`.

An email the provider accepted is not sent again when only recording it fails: the outbox tries to record it three
times, then logs the email's id. It is sent twice only if it is still unrecorded when the lease expires, or if the
provider answered after the 60-second timeout.

An invitation's email (`kind: "invite"`) names the invited address (`to.email`) instead of an account, and the outbox
drops it when the email closes. Its link carries the token, so its action is sealed while it waits
(`src/projects/mail-secret.ts`: AES-256-GCM bound to the email's id under the HKDF subkey `project-outbox`, as the
associations' outbox does) and opened only to send it. It is sent only while the invitation is open: accepted,
revoked or expired first, it is canceled. Header `project-invite` ("Invito come owner").

## Errors

Errors carry a stable reason in `error.data.reason` (`PROJECT_PORTAL_REASONS`): `ALREADY_OWNER`, `CLAIM_OPEN`,
`OWNER_LIMIT`, `REQUEST_DECIDED`, `STALE_REVISION`, `NOT_OWNER`, `PROJECT_NOT_FOUND`, `REQUEST_NOT_FOUND`,
`UNLISTED_CONTACT`, `ACCOUNT_NOT_FOUND`, `DUPLICATE_SLUG`, `INVALID_LOGO_TYPE`, `LOGO_TOO_LARGE`, `LOGO_NOT_UPLOADED`,
`REQUEST_SUBMITTED`, `VERIFICATION_REQUIRED`, `MESSAGE_REQUIRED`, `DESCRIPTION_REQUIRED`, `NO_CHANGES`,
`OPEN_REQUEST_LIMIT`, `ACCOUNT_AMBIGUOUS` (several accounts use the address), `ACCOUNT_MERGED` (sign in again),
`DIRECTORY_UNAVAILABLE` (the only `SERVICE_UNAVAILABLE`), `INVITE_NOT_FOUND`, `INVITE_OPEN`, `INVITE_LIMIT` (the only
`TOO_MANY_REQUESTS`).

## Tests

`tests/project-portal-router.test.ts` checks the policies, the inputs and the outputs without a database;
`tests/project-portal-postgres.test.ts` takes a claim through its whole cycle in PostgreSQL (`SEED_TEST_DB_PORT`),
`tests/project-proposals-postgres.test.ts` new projects and change proposals, with logos in memory,
`tests/project-home-postgres.test.ts` the Home (each request state's item, an empty Home, counters only for the IT
Lead, never another account's request), and `tests/project-mail-postgres.test.ts` the emails: queued with each decision
and only then, retried after a provider error, canceled, expired, and never an address in the outbox, the audit log or
the logs. `tests/project-mail.test.ts` checks the recipients, the template and the provider call without a database.
`tests/project-invites-postgres.test.ts` takes invitations through PostgreSQL: accepted by the invited address (an
owner at once) and by another account (a claim), expired, revoked, reused, over the owner limit and the daily limits,
by a non-owner, after the sender left, by an owner removed since, their emails sent or canceled, and never an invited
address or a token in the outbox, the audit log or the logs.
