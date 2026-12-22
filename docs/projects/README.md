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
| IT Lead | `admin:access` and `projects:review` | `review.*` and `owners.*`: the policy names `projects:review`, the router adds `admin:access`. |

`projects:review` is created by hand in PoliNetwork Auth and given to the IT Lead role only. `web:content:write` keeps
the direct edits in Web › Projects (`web.projects.*`: category, order, slug, delete) and decides no request.

Ownership starts when the row is written (an approved claim, or the IT Lead's `owners.add`) and ends when it is deleted
(`leave`, `owners.remove`, or the project's deletion). A project has at most 10 owners, counted under the project's row
lock. The last owner may leave.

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

## Errors

Errors carry a stable reason in `error.data.reason` (`PROJECT_PORTAL_REASONS`): `ALREADY_OWNER`, `CLAIM_OPEN`,
`OWNER_LIMIT`, `REQUEST_DECIDED`, `STALE_REVISION`, `NOT_OWNER`, `PROJECT_NOT_FOUND`, `REQUEST_NOT_FOUND`,
`UNLISTED_CONTACT`, `ACCOUNT_NOT_FOUND`, `DUPLICATE_SLUG`, `INVALID_LOGO_TYPE`, `LOGO_TOO_LARGE`, `LOGO_NOT_UPLOADED`,
`REQUEST_SUBMITTED`, `VERIFICATION_REQUIRED`, `MESSAGE_REQUIRED`, `DESCRIPTION_REQUIRED`, `NO_CHANGES`,
`OPEN_REQUEST_LIMIT`, `ACCOUNT_AMBIGUOUS` (several accounts use the address), `ACCOUNT_MERGED` (sign in again),
`DIRECTORY_UNAVAILABLE` (the only `SERVICE_UNAVAILABLE`).

## Tests

`tests/project-portal-router.test.ts` checks the policies, the inputs and the outputs without a database;
`tests/project-portal-postgres.test.ts` takes a claim through its whole cycle in PostgreSQL (`SEED_TEST_DB_PORT`), and
`tests/project-proposals-postgres.test.ts` new projects and change proposals, with logos in memory.
