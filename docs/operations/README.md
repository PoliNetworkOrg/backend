# Operations

Running the backend in production: what it reports, how to respond when something breaks, and how to change it
safely.

| Document | When to read it |
|---|---|
| [production-rollout.md](production-rollout.md) | Deploying the scaling release: what happens by itself, the optional configuration, checks and rollback. |
| [telemetry.md](telemetry.md) | Configuration, metrics, outcomes, traces, error events, readiness, privacy rules, overhead. |
| [incident-runbook.md](incident-runbook.md) | An alert fired. One section per alert, mitigations, contacts, the incident record. |
| [incident-drill.md](incident-drill.md) | Before relying on the alerts: the isolated-deployment drill (release gate, not run yet). |
| [delivery-recovery.md](delivery-recovery.md) | Association e-mail delivery is stuck or ambiguous. Never resend automatically. |
| [migrations-and-rollback.md](migrations-and-rollback.md) | Shipping a schema change or backing out a release. |
| [deployment-proposal.md](deployment-proposal.md) | The polinetwork-cd changes telemetry needs (probes, scrape, policy, alerts, receivers). |
| [prometheus/backend-rules.yaml](prometheus/backend-rules.yaml) | Generated recording and alerting rules (`bun src/telemetry/alerts.ts`). |
| [grafana/backend-dashboard.json](grafana/backend-dashboard.json) | The dashboard the alerts link to (uid `pn-backend`). |
