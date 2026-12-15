# Association delivery recovery

How to stop, inspect and recover association e-mail delivery (invitations, confirmations, event notices) without ever
sending the same mail twice. The worker is the association mail outbox
([`src/associations/mail-outbox.ts`](../../src/associations/mail-outbox.ts)), drained every minute by `cron()`.

The rule that overrides everything below: **an e-mail whose outcome is unknown is never resent automatically, and
never resent to "check".** A manual resend needs confirmed non-delivery, fresh authorization and an audited decision.

## How the current outbox behaves

- Each drain first runs the retention, in every mode: it deletes rows closed more than 30 days ago, sets a
  `dispatching` row whose lease expired aside as `unknown`, reduces an `unknown` row to its id seven days after its
  dispatch and deletes it after 30. Then it claims at most 20 rows, one at a time, with
  `FOR UPDATE SKIP LOCKED`. A claim increments `attempts` and moves `next_attempt` five minutes ahead (the lease), and
  commits **before** the provider call: a crash after the claim counts as an attempt.
- A send has 60 s. Success closes the row (`sent_at`) and scrubs actions, sealed links, event data and recipients.
- After 20 attempts the row closes as undeliverable, scrubbed the same way.
- A confirmation delivered in the last day spares the responsible another one about the same applicant.

With the current code a crash or timeout **after** the provider accepted a mail and **before** the row closed is
retried when the lease expires: that is the duplicate-send window A2 closes with the `dispatching` / `unknown` states.

## Switch

`ASSOCIATION_DELIVERY_MODE` (read at startup; any other value fails startup):

| Value | Meaning |
|---|---|
| `legacy` | The current outbox (the default). It never claims a `dispatching` or `unknown` row. |
| `paused` | No claims, no sends. Rows stay queued; the retention above still runs. Use it to stop delivery during an incident. |
| `effect` | The recoverable worker, `AssociationDelivery` (`src/associations/delivery`) on the process runtime: claims fenced by id, attempt, state and lease; a dispatch marker persisted before the send; ambiguous outcomes held as `unknown`. The legacy outbox does not run. |

Every mode exports `pn_job_oldest_age_seconds{queue="association_mail"}` and `pn_delivery_unknown_outcomes` each
minute.

Exactly one implementation claims a queue at a time. Never run two senders side by side to compare them.

## Stop delivery

1. Set `ASSOCIATION_DELIVERY_MODE=paused` in polinetwork-cd and roll out. Without the switch (legacy build), scale the
   backend's cron out of the picture only by rolling back to a build that has it; do not edit rows to "park" them.
2. Wait for the rollout to finish, including the surge pod: during a rollout two pods can run the cron.
3. Confirm no claims happen: `attempts` and `next_attempt` stop changing for queued rows.

```sql
-- Queue shape: counts and age, no content.
select count(*) filter (where sent_at is null)                     as queued,
       count(*) filter (where sent_at is null and attempts > 0)    as retried,
       min(next_attempt) filter (where sent_at is null)            as earliest_due,
       max(attempts) filter (where sent_at is null)                as max_attempts
from web_association_mail;
```

## Find ambiguous deliveries

With the legacy outbox, a row is ambiguous when its lease expired after a claim (`attempts > 0`, `sent_at is null`,
`next_attempt` passed) and the process died or timed out during the send. With the `effect` worker these rows are in
state `unknown` and counted by `pn_delivery_unknown_outcomes` (alert `BackendDeliveryUnknownOutcomes`).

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
3. Set the previous mode back and roll out. Watch `pn_job_oldest_age_seconds{queue="association_mail"}` fall and the
   `[CRON] Association mail outbox` error log stay quiet for two drains.

## Roll back the recoverable worker

Pause claims everywhere (`paused`), drain old processes including the rollout overlap, verify zero claimers, then
return to the compatible reader (`legacy` on a build that excludes `dispatching` and `unknown` rows). Quarantined rows
are never claimed again; they stay for the operator until their fixed expiry, which `paused` and `legacy` still apply
(a `dispatching` row whose lease expired becomes `unknown`). The additive state column stays in place.
