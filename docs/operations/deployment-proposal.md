# Deployment proposal for polinetwork-cd

Changes the backend's telemetry needs in [polinetwork-cd](https://github.com/PoliNetworkOrg/polinetwork-cd), described
here for review; nothing in that repository is changed by this backend PR. Reviewed against polinetwork-cd
`a9e91531`: `apps/backend/deployment.yaml` (one replica, `maxSurge: 1`, `maxUnavailable: 0`, 256 MiB request /
512 MiB limit, TCP startup, readiness and liveness probes on 3000), `apps/backend/network-policy.yaml`, and
`apps/monitoring` (Prometheus with static scrape configs and 14-day retention, Alertmanager with a Telegram receiver,
Grafana at `monitoring.polinetwork.org`, no Prometheus operator).

Apply in this order; each step is independently reversible.

## 1. Backend environment (`apps/backend/deployment.yaml`)

```yaml
            - name: TELEMETRY_RELEASE # the image tag that is deployed
              value: "v0.19.0"
            - name: TELEMETRY_METRICS
              value: "on"
            - name: METRICS_PORT
              value: "9464"
            # Traces and Sentry stay off until a collector exists and the Sentry destination is approved:
            # - name: TELEMETRY_TRACES
            #   value: "otlp"
            # - name: OTEL_EXPORTER_OTLP_ENDPOINT
            #   value: "http://otel-collector.monitoring.svc.cluster.local:4318"
            # - name: SENTRY_DSN
            #   valueFrom: { secretKeyRef: { name: azure-kv, key: backend-sentry-dsn } }
          ports:
            - containerPort: 3000
            - name: metrics
              containerPort: 9464
```

`METRICS_PORT` keeps metrics off the API port, so the NetworkPolicy can admit Prometheus to 9464 only. (Alternative:
`METRICS_TOKEN` from the key vault and scraping `/internal/metrics` on 3000 with `authorization.credentials_file`; the
separate port is simpler.)

## 2. Probes (same file)

Replace the TCP probes, which pass as soon as the socket listens even when nothing works:

```yaml
          startupProbe:
            httpGet: { path: /livez, port: 3000 }
            periodSeconds: 2
            failureThreshold: 60
          readinessProbe:
            httpGet: { path: /readyz, port: 3000 }
            periodSeconds: 5
            timeoutSeconds: 2
            failureThreshold: 2
          livenessProbe:
            httpGet: { path: /livez, port: 3000 }
            periodSeconds: 10
            timeoutSeconds: 2
            failureThreshold: 6
```

`/readyz` fails while starting, from the first moment of shutdown, and while PostgreSQL does not answer `select 1`
within 1 s. Liveness never checks dependencies. With one replica a failing readiness probe leaves no endpoint, which is
why only the database is a readiness dependency.

`terminationGracePeriodSeconds`: above `SHUTDOWN_TIMEOUT_MS` (default 25 s; README.md, "Process lifecycle"). The
backend withdraws readiness at SIGTERM, waits `SHUTDOWN_READINESS_DELAY_MS`, drains for `SHUTDOWN_DRAIN_MS` (the
longest tRPC request may run 255 s), then flushes telemetry for at most 2.5 s. `/ready` answers the same as `/readyz`.

## 3. NetworkPolicy (`apps/backend/network-policy.yaml`)

Add a rule admitting only Prometheus to the metrics port:

```yaml
    - from:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: monitoring
          podSelector:
            matchLabels:
              app: prometheus-server
      ports:
        - port: 9464
          protocol: TCP
```

`app: prometheus-server` is the Prometheus pod's label in `deployment-prometheus.yaml` at the reviewed commit. Port 9464 is not exposed by the Service or
any IngressRoute; `public-route.yaml` stays unchanged (`/livez`, `/readyz` and `/internal/metrics` are also refused by
the backend's public ingress guard).

## 4. Prometheus (`apps/monitoring/prometheus/prometheus.yml`)

```yaml
  - job_name: 'polinetwork-backend'
    kubernetes_sd_configs:
      - role: pod
        namespaces: { names: [backend] }
    relabel_configs:
      - source_labels: [__meta_kubernetes_pod_label_app, __meta_kubernetes_pod_container_port_name]
        regex: backend;metrics
        action: keep
      - source_labels: [__meta_kubernetes_pod_name]
        target_label: pod
```

Pod discovery (not the Service) so both pods are scraped during a rollout. The `prometheus-k8s-rbac.yaml` role needs
`get/list/watch` on pods in `backend`.

Rules: copy [`prometheus/backend-rules.yaml`](prometheus/backend-rules.yaml) to
`apps/monitoring/prometheus/backend-rules.yml`, add it to the `prometheus-server-conf` configMapGenerator and to
`rule_files`. Severities follow the cluster's convention (`critical`, `warning`). Regenerate it from the backend (`bun src/telemetry/alerts.ts`) rather than editing the copy.

Retention: the 30-day objective needs 30 days of the `pn:rpc_*` recording rules. Either raise
`--storage.tsdb.retention.time` to 31d (check the PVC size; the backend adds on the order of a few thousand series) or
report the monthly objective from the 3-day windows and accept the gap.

## 5. Alertmanager (`apps/monitoring/alertmanager/alertmanager.yml`)

- Group backend alerts into one incident per alert and caller:

  ```yaml
  routes:
    - matchers: [ 'service = "polinetwork-backend"' ]
      receiver: telegram
      group_by: [alertname, service, caller]
      routes:
        - matchers: [ 'severity = "critical"' ]
          receiver: backend-critical
          repeat_interval: 1h
  ```

- **Fallback contact path independent of the Telegram bot** (and of Telegram): a `backend-critical` receiver that
  sends both to the existing Telegram receiver and by e-mail (`email_configs`, SMTP through the organisation's
  mail relay) to an on-call list. Release gate: the team names the list and provides SMTP credentials in the key vault.
- The `telegram.tmpl` message should include `runbook_url`, `dashboard_url`, `owner` and `mitigation` annotations,
  which every backend alert carries.

## 6. Grafana

Import [`grafana/backend-dashboard.json`](grafana/backend-dashboard.json) (uid `pn-backend`, matching the alerts'
`dashboard_url`). Per caller: p50/p95/p99, volume, error share, response bytes; by procedure and release; readiness,
event-loop lag, RSS, CPU, auth snapshot age, audit write failures and dropped telemetry.

## 7. Gatus (`apps/gatus/config/endpoints-internal.yaml`)

The Backend endpoint checks `GET /` for `hi`, which proves only that the process listens. Change it to
`/readyz` with `[STATUS] == 200`, and add a synthetic **permitted read with no side effects** per caller once a
dedicated probe client exists in the IdP (a service client with a read-only scope), e.g. a public group search for a
fixed term. Release gate: register that client; keep its secret in the key vault.

## 8. Traces (later, optional)

An OpenTelemetry Collector (`otel/opentelemetry-collector`, OTLP/HTTP on 4318) in `monitoring`, exporting to a trace
store with a **seven-day retention ceiling** (Grafana Tempo with `compactor.compaction.block_retention: 168h` fits the
existing Grafana). Admit only the backend to 4318. Then set `TELEMETRY_TRACES=otlp`. Start with
`TELEMETRY_TRACE_SAMPLE_RATIO=1` (traffic is low) and lower it if `pn_telemetry_dropped_total{reason="queue_full"}`
moves.

## 9. Sentry (only after approval)

Sentry receives class, code, procedure, caller (client id), release, trace id and stack frames; never messages, inputs,
headers or user data (`docs/operations/telemetry.md`). Release gates: the team approves the destination (EU data
region or self-hosted), the DSN goes to the key vault, the release pipeline runs `sentry-cli sourcemaps inject dist`
and `sentry-cli sourcemaps upload --release <tag> dist` after `bun run build`, and a synthetic throw in a drill
deployment resolves to the TypeScript source.

## Rollback

Each step reverts on its own: unset the variables (telemetry off), restore the TCP probes, remove the policy rule, the
scrape job and the rule file. The backend never depends on Prometheus, the collector or Sentry to serve requests.
