# Backend incident runbook

What to do when a backend alert fires. Every alert in
[`prometheus/backend-rules.yaml`](prometheus/backend-rules.yaml) links to one section below. The alerts, metrics and
log events are described in [telemetry.md](telemetry.md).

An incident is closed only when the **real callers** work again (Admin, Web, the Telegram bot), confirmed on the
dashboard or with the caller itself. A responsive root route (`GET /` answering `hi`, what Gatus checks today) proves
only that the process is up.

## First five minutes

1. **Acknowledge** in the alert channel so nobody else starts the same work. One person leads.
2. **Open the dashboard** (`dashboard_url` in the alert; Grafana › PoliNetwork backend). Read, per caller:
   error share, p95/p99, volume, and the `release` label. A new release in the failing series is the first suspect.
3. **Name the component**: which `procedure` and `outcome` (`error`, `timeout`, `unavailable`) dominate
   `pn_rpc_calls_total`; whether `/readyz` fails and on which check; whether `pn_auth_snapshot_age_seconds`,
   `pn_event_loop_lag_seconds` or `process_resident_memory_bytes` moved.
4. **Find one trace**: the `unexpected_error` and `slow_call` log lines carry `requestId` and `traceId`. Open the trace
   to see whether time went to auth, the database, a provider call, ranking or the audit write.
5. **Mitigate before you diagnose further** (next section). Write down the time the alert fired and the time you
   mitigated.

## Mitigations, from cheapest

| Situation | Action | Undo |
|---|---|---|
| New release correlates with the errors | Roll the Deployment back to the previous image tag | Redeploy the new tag after the fix |
| Group search returns wrong results | A process stops reading the prepared text by itself at the first difference its 1 % comparison sample finds. Otherwise roll back the image | Roll forward after the fix |
| An Admin feature behind a switch fails | Set Admin's switch to the safe value (totals off) | Restore the value |
| A backend feature behind a switch misbehaves | [Turn the switch off](#turn-a-backend-switch-off): it works within seconds, without a deploy | Turn it on again in Admin after the fix |
| A worker repeats failing provider calls | Hold the association mail queue ([delivery-recovery.md](delivery-recovery.md#stop-delivery)). Never resend to "test" | Release the queue after reconciliation |
| Database saturated or locked | Find the blocking session (`pg_stat_activity`, `pg_locks`); cancel the offending query (`pg_cancel_backend`) before terminating it | — |
| A migration is the cause | Follow [migrations-and-rollback.md](migrations-and-rollback.md): roll the application back first, leave additive schema in place | — |
| Telemetry itself misbehaves | Unset `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` and `SENTRY_DSN`; remove the scrape (`METRICS_PORT`) last. Requests never depend on telemetry | Set them again once the collector is healthy |

Every configuration change goes through polinetwork-cd (a commit), so the change and its time are recorded. Switches
are the exception: the audit log records them.

## Turn a backend switch off

The switches are listed in [`src/switches/registry.ts`](../../src/switches/registry.ts) and explained in the
[README](../../README.md#switches).

**In Admin** (a Master Admin): open Switches, turn it off and write why. Every process follows within 5 seconds, and
the audit log keeps who, when and why. A deleting job that is already running stops before its next batch.

**If Admin is down or refuses the change** (it refuses everyone until Auth has the permission `switches:manage`,
[auth#123](https://github.com/PoliNetworkOrg/auth/issues/123)), someone with access to the production database runs this, with the switch's name and their own
name and reason. It works whether or not the switch was ever changed:

```sql
INSERT INTO common_switches (name, "on", reason, changed_by, changed_at)
VALUES ('tg-dashboard-actions', false, 'Incident: what happened, and who ran this', 'database', now())
ON CONFLICT (name) DO UPDATE SET
  "on" = excluded."on", reason = excluded.reason, changed_by = excluded.changed_by, changed_at = excluded.changed_at;
```

Keep `changed_by` set: Admin shows it as who decided. The audit log doesn't record this change, so note the time in the
incident record.

**During a deploy or after a rollback**, a release from before the switch existed doesn't read it: it follows its old
environment variable. Wait until no pod of that release serves, or set the variable in polinetwork-cd too, then check
the feature itself.

## Contacts

- Alerts go to the cluster Alertmanager's Telegram receiver (`apps/monitoring/alertmanager` in polinetwork-cd).
- **Fallback path independent of the Telegram bot and of Telegram**: a second Alertmanager receiver for `critical`
  alerts (e-mail to an on-call list) is proposed in [deployment-proposal.md](deployment-proposal.md). Until the team
  names that list and the receiver is deployed, this is an open release gate: the on-call person must keep the
  dashboard at <https://monitoring.polinetwork.org> as the source of truth when Telegram is down.
- Owner of every alert: backend on-call. Escalate to the maintainer of the affected area (People, associations,
  regulations, e-sign) once the component is known.

## Error budget burn

`BackendErrorBudgetBurn` (critical): over both windows of a pair, unexpected errors, timeouts and unavailable
dependencies exceed 14.4× (1 h and 5 min) or 6× (6 h and 30 min) the 0.1% budget of eligible calls for one caller.
`BackendErrorBudgetSlowBurn` (warning) is the same at 3× and 1× over longer windows.

- Denials, cancellations and invalid input are not counted: the alert is about the service failing, not about callers
  being refused. A sudden rise in `outcome="denied"` is a separate question (token, scope, permission snapshot).
- Group by `procedure` and `outcome`. `error` with `errorClass` from the `unexpected_error` log names the failure;
  `ReturnedError` with code `INTERNAL_SERVER_ERROR` is a handler that caught an exception (often the database).
- `timeout` and `unavailable` usually mean a dependency: check `/readyz`, the database, the IdP, Graph.
- Mitigate per the table above, then confirm the error share returns to baseline for the affected caller.

## Backend down

`BackendDown` (critical): Prometheus cannot scrape the backend for 2 minutes. Check the pod (`kubectl -n backend get
pods`, events, last termination reason: OOMKilled at the 512 MiB limit, failed startup migration, crash loop). If the
last deploy introduced it, roll back. With one replica and `maxUnavailable: 0`, a failed new pod leaves the old one
serving; a down alert therefore usually means the old pod died too.

## Not ready

`BackendNotReady` (critical): the process is up and not draining, but `/readyz` has failed for 5 minutes.
`GET /readyz` (in-cluster) lists the failing check. `db` failing means PostgreSQL is unreachable or too slow to answer
`select 1` within 1 s: restarting the backend will not help; look at the database. With a single replica a failing
readiness check removes the only endpoint, which is why only the database is a readiness dependency.

## Auth snapshot stale

`BackendAuthSnapshotStale` (warning after 45 min) and `BackendAuthSnapshotExpired` (critical after 60 min): the access
snapshot from the IdP has not synced. Past one hour every permission check denies (the plan's rule: no snapshot, or one
older than one hour, denies). Check the IdP (`auth` namespace), the backend's `[IDP]` log lines and the client
credentials. A temporary IdP outage is covered by the last good snapshot until the cutoff; do not extend the cutoff.

## Audit write failures

`BackendAuditWriteFailures` (critical): audit events failed to write after their calls succeeded (the call's change is
committed; the `[AUDIT] cannot record the event` log line names the procedure). Usually the database. The events are
not retried: record the time window in the incident notes so the gap in `common_audit_events` is explained.

## Telemetry dropping

`BackendTelemetryDropping` (warning): spans or error events were dropped (`pn_telemetry_dropped_total` by `pipeline`
and `reason`: `queue_full`, `export_failed`, `shutdown`) or a metric hit its label-set cap
(`pn_telemetry_series_overflow_total`). Requests are unaffected. Check the OTLP collector or Sentry. If the queue is full under normal load, the backend
can't export fast enough: fix the collector's capacity, or unset the OTLP endpoints until it is restored (sampling in
the collector only trims storage, after the backend has already serialized and sent the spans); investigate an overflowing metric (a label with
too many values is a bug).

## Event loop lag

`BackendEventLoopLag` (warning): the event loop was blocked for more than 500 ms at p99 for 10 minutes. Every request
waits behind it. Look for the procedures in `slow_call` logs during the window and for long synchronous work
(large JSON, decryption of many rows, PDF or LaTeX work in-process). CPU throttling shows here too.

## Memory

`BackendMemoryNearLimit` (warning): resident memory above 85% of the 512 MiB limit for 10 minutes. Compare with the
previous release; check for large result sets or uploads. The kernel kills the pod at the limit (`OOMKilled`).

## Delivery unknown

`BackendDeliveryUnknownOutcomes` (critical; `pn_delivery_unknown_outcomes`, read by the association mail job every
minute):
association e-mails whose provider outcome is unknown. **Do not resend.** Follow
[delivery-recovery.md](delivery-recovery.md).

## Job age

`BackendJobAgeGrowing` (warning): the oldest pending job of a queue (`people_commands`, `people_mail`,
`group_short_links`, `blog_short_links`, and `association_mail` once the delivery worker exports it) is older than 30 minutes and still growing. Check the worker's logs and the provider; if every claim fails, pause claims and
open an incident rather than letting attempts run out.

`group_short_links`: links of groups that polinet.cc has not taken yet; until it does, their `polinet.cc/g/<code>` URLs
lead to an old invite. The `[groups] short links` log lines say why. `unavailable` passes by itself once the shortener is
back; `rejected` with 401 or 403 means that the token in `POLINETCC_API_TOKEN` was revoked or is of another namespace.
Nothing is lost: the next run pushes everything pending.

`blog_short_links`: the same for the blog's articles, with `[posts] short links` and `POLINETCC_BLOG_TOKEN`. Meanwhile a
new article has no `polinet.cc/b/<code>` URLs, one whose address changed redirects from the old one, and those of a
deleted one lead to a page that says it isn't there.

An error of the nightly run, "polinet.cc has many links that this database never had", means that the database lost
groups or articles, for example because it was restored from an old backup. Nothing was deleted. Restore the missing rows
of `common_group_join_links` or `web_post_short_links` first. Only if the links are really nobody's, delete them on polinet.cc.
Before deleting one of the blog, add its code to `web_post_short_links` with its language and `post_id` null: without a row
the code is free, and an address already shared could later lead to another article.

Restore missing articles, their versions and their rows of `web_post_short_links` in one transaction: an article that is
back online without its rows gets two new codes at the next run, and then its old rows no longer fit. If that happened,
set `post_id` to null on the new rows first: the next run takes the new links off polinet.cc. A deleted article leaves its
rows there with `post_id` null: where a code still exists, set its `post_id` to the article, and add only the missing rows.

## After the incident

Within two working days, write a short record: detection time (alert fired), time to mitigation, time to recovery
confirmed with a real caller, root cause, what made it hard to find, and **one regression test** that reproduces the
failure (a fault test, a privacy test, or an alert threshold case in `tests/telemetry-alerts.test.ts`). Add a runbook
step if one was missing.
