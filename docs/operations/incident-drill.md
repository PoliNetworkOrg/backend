# Incident drill

A release gate for telemetry: before relying on the alerts, prove on an **isolated deployment** that three different
faults are detected, attributed to the right component and recovered from, and that a telemetry outage stays bounded.
Nothing here has been run yet; the results table at the end is filled in by whoever runs it.

Never run the drill against production, the production database, the real IdP, real mailboxes or real Telegram chats.

## Environment

- A separate namespace (e.g. `backend-drill`) with its own PostgreSQL and Redis from the same images, seeded with
  synthetic data (`bun run seed:db` against the drill database only).
- The candidate backend image, `TELEMETRY_RELEASE=<candidate tag>`, `TELEMETRY_METRICS=on`, `METRICS_PORT=9464`,
  `TELEMETRY_TRACES=otlp` pointing at a drill collector, `SENTRY_DSN` unset (or a drill project, if approved).
- A drill Prometheus scraping the drill backend with `prometheus/backend-rules.yaml` loaded, and an Alertmanager whose
  only receiver is a **test receiver** (a webhook sink or a drill chat), never the production channel.
- Synthetic callers: a script with a drill service token calling a read procedure per caller (Admin, Web, bot client
  ids) at a steady rate above the alert minimum (≥ 30 eligible calls an hour; use about 1 a second so the fast pair can
  fire within minutes).
- Clocks: record every timestamp in UTC from one source (the drill operator's terminal: `date -u +%FT%TZ`).

## Before each scenario

1. Confirm baseline: `/readyz` 200, error share 0 on the drill dashboard, synthetic callers succeeding.
2. Note `T0` (fault injected). For each step note the time.

## Scenario 1: blocked database read

Inject: hold an exclusive lock on a table a synthetic read uses, from a separate `psql` session:

```sql
begin; lock table web_faqs in access exclusive mode; -- keep the session open
```

Expect:

- Calls reading that table hang, then fail as `timeout` (once A1's query deadlines land) or stay in flight; other
  procedures keep `ok`. `pn_rpc_call_duration_seconds` for that procedure rises; `slow_call` lines name it with
  request and trace ids; the trace shows the time spent below the procedure span (the SQL span once A3 adds it).
- `/readyz` stays 200 (the `select 1` check takes no table lock): the pod is not restarted for a lock.
- `BackendErrorBudgetBurn` fires to the test receiver if calls fail; otherwise the latency panels show it — note
  which.

Mitigate: find the blocker in `pg_stat_activity` / `pg_locks`, `pg_cancel_backend(pid)` it (end the drill session).
Confirm the synthetic callers recover.

## Scenario 2: stalled Graph call

Inject: point the drill's Graph/mail endpoint at a black hole (a TCP listener that accepts and never answers, or a
NetworkPolicy dropping egress to it), with association delivery in its drill mode and a queued synthetic mail to a
drill mailbox.

Expect:

- Delivery attempts hit the 60 s send limit; with the `effect` worker the row becomes `unknown` and
  `pn_delivery_unknown_outcomes` rises; `BackendDeliveryUnknownOutcomes` reaches the test receiver. tRPC traffic is
  unaffected (error share for callers stays at baseline).
- With the legacy outbox: the `[CRON] Association mail outbox` log and growing attempts show it. No alert fires for
  it: each claim moves the mail's next attempt, so `pn_job_oldest_age_seconds{queue="association_mail"}` (the oldest
  *due* mail) stays low. That gauge grows when nothing claims (paused, or a stuck worker).

Mitigate: `ASSOCIATION_DELIVERY_MODE=paused`, confirm claims stop, restore the endpoint, reconcile the `unknown` row per
[delivery-recovery.md](delivery-recovery.md) — the drill mailbox tells whether it arrived. **No automatic resend.**

## Scenario 3: unreachable exporter

Inject: scale the drill OTLP collector to zero (or point `OTEL_EXPORTER_OTLP_ENDPOINT` at a closed port), keep the
synthetic load running for 15 minutes.

Expect:

- Requests unaffected: same p95 and error share as baseline.
- `pn_telemetry_export_failures_total{pipeline="traces"}` and `pn_telemetry_dropped_total{reason="export_failed"}`
  rise; `pn_telemetry_queue_length` stays at or below `TELEMETRY_TRACE_QUEUE`; RSS flat.
  `BackendTelemetryDropping` reaches the test receiver as a warning.

Mitigate: restore the collector; counters stop rising; traces resume. Optionally `TELEMETRY_TRACES=off` and confirm
the restart is clean.

## Record per scenario

| Field | Value |
|---|---|
| Scenario, candidate tag, date | |
| `T0` fault injected | |
| Detected (first alert at the test receiver, or the panel that showed it) | |
| Component identified (procedure, outcome, trace) — by whom, how | |
| Mitigation applied | |
| Real caller recovery confirmed (synthetic callers, then one manual call per client) | |
| Detection time (`detected − T0`), recovery time (`recovered − T0`) | |
| Telemetry bounded (queue ≤ limit, RSS flat, request p95 unchanged) | |
| What was missing or confusing | |
| Regression test added (file and name) | |

A responsive root route does not close a scenario: the synthetic callers and one real call per client do.

## Results

Not run yet. The drill is an open release gate for enabling the alerts on production.
