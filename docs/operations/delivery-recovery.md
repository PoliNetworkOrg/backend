# Association delivery recovery

How to stop, inspect and recover association e-mail delivery (invitations, confirmations, event notices) without ever
sending the same mail twice. The worker is `AssociationDelivery`
([`src/associations/delivery`](../../src/associations/delivery)), drained every minute by `cron()` on the process
runtime. It is the only sender: there is no switch to choose another one.

The rule that overrides everything below: **an e-mail whose outcome is unknown is never resent automatically, and
never resent to "check".** A manual resend needs confirmed non-delivery, fresh authorization and an audited decision.

## How the worker behaves

- Each drain first runs the retention: it deletes rows closed more than 30 days ago, reduces an `unknown` row to its id
  seven days after its dispatch and deletes it after 30, and sets a `dispatching` row whose lease expired aside as
  `unknown`. Then it claims at most 20 rows, one at a time, with `FOR UPDATE SKIP LOCKED`. A claim marks the row
  `leased` with a new attempt id, increments `attempts` and moves `next_attempt` five minutes ahead (the lease), and
  commits **before** the provider call: a crash after the claim counts as an attempt.
- Just before the send it checks the recipient again and marks the row `dispatching` (committed). A send has 60 s.
  Acceptance closes the row (`delivered`) and scrubs actions, sealed links, event data and recipients. A definite
  refusal goes back to `pending` with a backoff; after 20 attempts the row closes as `undeliverable`. Anything else (a
  timeout, a lost answer, a crash after the marker) sets the row aside as `unknown`, never to be sent again on its own.
- Every write is fenced by the row's id, attempt id, attempt count and state, so a process whose claim was taken over
  changes nothing.
- A confirmation delivered in the last day spares the responsible another one about the same applicant.

Each drain exports `pn_job_oldest_age_seconds{queue="association_mail"}` and `pn_delivery_unknown_outcomes`.

**Rolling update from an image with the legacy sender.** The compatibility image (`sha256:6edca8b…`) and older ones
drain the same queue with the legacy outbox. While both run (seconds during a rollout), they cannot send a row twice:
both claim only `pending` and `leased` rows with `SKIP LOCKED` and move `next_attempt` to a five-minute lease, so a row
one of them holds is not due for the other; the compatibility image never claims `dispatching` or `unknown` rows, and the
trigger of migration `0075` refuses the oldest image's claims and closes of them. What remains is the legacy sender's own
window, unchanged: a pod killed after the provider accepted a mail and before the row closed leaves a lease that expires
and is retried.

## Stop delivery

There is no pause switch. Only once every pod runs this image (no legacy sender left, rollout finished): to hold the
queue during an incident, park the rows waiting for a claim at a sentinel due time. Claims in flight (`leased` with an
unexpired lease) are left alone, so they close as usual; `dispatching` and `unknown` rows are never claimed anyway.
The sentinel marks exactly what the operator held, so the resume releases those rows and nothing else.

```sql
-- Hold every waiting mail. Run it again a minute later to catch an in-flight claim that was retried.
update web_association_mail set next_attempt = timestamptz '2999-01-01 00:00:00+00'
where sent_at is null
  and (state = 'pending' or (state = 'leased' and next_attempt <= now()));
```

Don't run it while a legacy sender may still run (during the rolling update, or on the `6edca8b` rollback image): its
claim leaves the row `pending` and it doesn't check the lease before calling the provider, so moving `next_attempt`
under it can lead to a second send. On `6edca8b`, set `ASSOCIATION_DELIVERY_MODE=paused` instead.

Then confirm that no claims happen: `attempts` and `next_attempt` stop changing for queued rows. To stop everything at
once, scale the backend to zero (an outage). Never edit `state`, `attempts`, `attempt_id` or `sent_at` by hand.

```sql
-- Queue shape: counts and age, no content.
select state, count(*) as rows, max(attempts) as max_attempts, min(next_attempt) as earliest_due
from web_association_mail where sent_at is null group by state;
```

## Find ambiguous deliveries

Rows of unknown outcome are in state `unknown` and counted by `pn_delivery_unknown_outcomes` (alert
`BackendDeliveryUnknownOutcomes`); `associationPortal.delivery.overview` lists them.

For each one, decide from evidence, not from the queue:

1. Look up the send in the provider (Exchange message trace for the sender mailbox, by time window and recipient
   domain), using the row's id and attempt time from the operator view; do not copy recipients into tickets or chats.
2. **Delivered**: close the row as delivered (operator action, audited).
3. **Confirmed not delivered**: re-authorize (the invitation is still valid, membership and representation unchanged,
   recipient not suspended or merged), then resend through the operator action, which records the decision.
4. **Cannot tell**: leave it `unknown` until its fixed expiry; tell the association responsible through the usual
   support contact if the mail mattered.

## Resume

1. Fix the cause (provider credentials, throttling, the bug).
2. Reconcile every ambiguous row first.
3. Release the held rows, and only those: `update web_association_mail set next_attempt = now() where sent_at is null
   and next_attempt = timestamptz '2999-01-01 00:00:00+00';` Watch `pn_job_oldest_age_seconds{queue="association_mail"}` fall and the
   `[CRON] association mail` log lines stay free of errors for two drains.

## Roll back

Prefer rolling forward. If a rollback is needed, use the compatibility image `sha256:6edca8b…`: it skips
`dispatching` and `unknown` rows and keeps their retention, and `ASSOCIATION_DELIVERY_MODE=paused` stops its sends.
Never roll back to `sha256:fccc627…` (before the delivery states): it never sends a mail twice, but its claims of
`dispatching` and `unknown` rows fail on the `0075` trigger, and since those rows are due first, its drain sends nothing
while any of them exists; it also runs none of their retention. The state column stays in place either way.
