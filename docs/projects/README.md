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

`web_project_requests` holds claims (phase 1), new projects and change proposals (phase 3). Every write raises
`revision`; a decision locks the project, then the request (`FOR UPDATE`), the same order as `web.projects.deleteProject`,
which closes the project's open requests (`closed`) in its transaction before the row goes.

A claim needs a message (up to 1000 characters) and a verification: an address or a number to be contacted at, or a
message written to one of the projects' Recapiti (`message`, accepted only while `to` is one of them). The Recapiti
(`supportContacts`, `review.setSupportContacts`) are the projects' own, in `web_project_settings`, apart from the
associations' ones. The verification is returned only to the requester (`request`, `mine`) and to `review.get`; never in
the directory, a project, the queue or the audit log, which keeps the method alone.

The verification is personal data, kept only while someone may need it: it is cleared at once when the request is
withdrawn or closed (its project deleted, or an account merge that answered it), and 30 days after an approval or a
rejection (`PROJECT_VERIFICATION_RETENTION_DAYS`, the nightly retention job in `src/retention.ts`). The request itself,
with its message and outcome, stays.

After an account merge the surviving account keeps one claim per project, and none on a project it manages: the others
close.

Names come from PoliNetwork Auth's directory, cached for a minute. A call waits for it only until its first answer; after
that, an account it doesn't list is "Account senza nome" until the refresh ends, never its raw subject.

Errors carry a stable reason in `error.data.reason` (`PROJECT_PORTAL_REASONS`): `ALREADY_OWNER`, `CLAIM_OPEN`,
`OWNER_LIMIT`, `REQUEST_DECIDED`, `STALE_REVISION`, `NOT_OWNER`, `PROJECT_NOT_FOUND`, `REQUEST_NOT_FOUND`,
`UNLISTED_CONTACT`, `ACCOUNT_NOT_FOUND`, `ACCOUNT_AMBIGUOUS` (several accounts use the address), `ACCOUNT_MERGED` (sign
in again), `DIRECTORY_UNAVAILABLE` (the only `SERVICE_UNAVAILABLE`).

## Tests

`tests/project-portal-router.test.ts` checks the policies, the inputs and the outputs without a database;
`tests/project-portal-postgres.test.ts` takes a claim through its whole cycle in PostgreSQL (`SEED_TEST_DB_PORT`).
