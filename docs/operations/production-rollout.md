# Production rollout of the scaling release

This is the one document to follow to take the scaling release (#253–#267, last commit `e04a7d1`) to production. It
says what changes, what to set in polinetwork-cd, in which order, how to check each step and how to undo it. The
details live in the linked runbooks.

## 0. Where things stand

- **Merging to `main` deploys.** `.github/workflows/docker.yaml` pushes `ghcr.io/polinetworkorg/backend:latest` on
  every push to `main`. In polinetwork-cd, `clusters/k3s/apps/backend.yaml` is a Flux `ResourceSet` that pins the
  **digest** of `:latest` (provider `backend-image`). The GitHub `package` webhook triggers it, with 6 h polling as
  the fallback. A new image therefore rolls out within minutes, with no pod restart and no polinetwork-cd commit.
  `imagePullPolicy: IfNotPresent` plays no part.
- **This release was published on 2026-12-15 at about 20:31 UTC.** That run built
  `sha256:6edca8b98b23411a64d2a2429a636f3f7c5f898c0578467ad23696571e933e78`. The previous image is
  `sha256:fccc62779d47b08d9679f7e6f3a714b41f9620eeba315b682f843793fec989ff` (`46056d9`), which is the rollback
  target. The builds for the merges in between were cancelled, so no image exists for them. npm `v14.12.0` was
  published at the same time.
- `regulations-collab` runs the same digest. Its Flux Kustomization waits for `backend` to be healthy.

**First, find out which image runs:**

```sh
kubectl -n backend get pods -o custom-columns=NAME:.metadata.name,IMAGE_ID:.status.containerStatuses[0].imageID,READY:.status.containerStatuses[0].ready,RESTARTS:.status.containerStatuses[0].restartCount
kubectl -n backend logs deploy/backend | grep -E '\[DB\]|\[PROCESS\]'
```

- **New image ready:** steps 1–3 below become checks of what already happened. Run the SQL checks in step 1 anyway.
- **New pod restarting, old pod serving:** read the log (section 1). With `maxUnavailable: 0` the old pod keeps
  serving. Fix the cause (usually step 1: build the indexes with the one-off Job), or roll back.
- **Old image:** follow every step in order.

To work without surprise rollouts, pause new digests while this guide is in progress. Annotate the provider with
`kubectl -n flux-system annotate resourcesetinputprovider backend-image fluxcd.controlplane.io/reconcile=disabled`.
polinetwork-cd commits keep applying. Check in the Flux UI that the provider shows as suspended before you rely on
it. Merging to `main` still publishes `:latest`. While the annotation is set, the provider fetches no digest at all:
neither the new one for step 2 of section 4 nor a restored one after an image rollback. Before either, check that
`:latest` points at the digest you want (`docker buildx imagetools inspect ghcr.io/polinetworkorg/backend:latest`),
then remove the annotation (`kubectl -n flux-system annotate resourcesetinputprovider backend-image
fluxcd.controlplane.io/reconcile-`) and confirm the pods roll to that digest (the `IMAGE_ID` column below).

**Image rollback.** If section 3.2 is applied, revert it first: `fccc627` has no `/livez` or `/readyz`, so with the
HTTP probes in place the old pod never becomes ready. Then point `:latest` back at the previous digest, which needs
`write:packages`, and remove the pause annotation if it is set:

```sh
docker buildx imagetools create --tag ghcr.io/polinetworkorg/backend:latest \
  ghcr.io/polinetworkorg/backend@sha256:fccc62779d47b08d9679f7e6f3a714b41f9620eeba315b682f843793fec989ff
kubectl -n flux-system annotate resourcesetinputprovider backend-image --overwrite reconcile.fluxcd.io/requestedAt="$(date +%s)"
```

Then hold merges to `main` until you roll forward again. `kubectl rollout undo` lasts only until the next Flux
reconcile (30 min at most).

## 1. What changes with no configuration change

polinetwork-cd sets none of the new variables today, so the new image runs on its defaults. Compared with
`fccc627`:

| Area | Behaviour now | Where |
|---|---|---|
| Migrations | Still applied by the API at startup (`DB_MIGRATE_ON_START` defaults to `true`). Now under an advisory lock, with `tg_messages_author_timestamp_idx` and `tg_audit_log_target_type_idx` built **online first** (`CREATE INDEX CONCURRENTLY`). Migrations run on their own session: 15 min statement timeout, 5 s lock timeout, up to 4 attempts. Each index build gets a 30 s lock budget, 3 retries and a 3 h bound. These timeouts never reach the API's pool. Four migrations are pending: `0074`–`0077`. | [migrations.md](migrations.md) |
| Schema check | Before it reports ready, the API checks that the database has every migration of its build. If not, startup fails (exit 1). | [migrations.md](migrations.md#what-the-api-does-at-startup) |
| Database down at startup | Startup fails (exit 1, 5 s probe timeouts) and the pod restarts. It no longer serves without a database. During a rollout the old pod keeps serving. After a node or PostgreSQL restart, the backend stays down until PostgreSQL answers. | [README](../../README.md#process-lifecycle) |
| Startup order | Port 3000 opens only after the database step (migrations included), Redis (waits 2 s at most, then keeps retrying in the background), telemetry, the runtime, the IdP and the socket server. The TCP probes pass only after all of these. | `src/server.ts` |
| Uncaught exception | Logged, then the process stops within the stop budget with **exit 70**. Kubernetes restarts it. With one replica, that means a short outage. Before, it was only logged. Unhandled rejections are still only logged. | `UNCAUGHT_EXCEPTION_POLICY` |
| SIGTERM | Readiness is withdrawn, new connections are refused, requests and jobs drain for 15 s, then they are aborted. The process exits within 25 s, or with exit 124 past that. This fits the default 30 s grace period. | [README](../../README.md#process-lifecycle) |
| Retention (04:23 Europe/Rome) | Deletes in batches of 5,000 rows, at most 200 batches per table each night. Each batch has a 30 s statement timeout and a 5 s lock timeout, and skips locked rows. What is left waits for the next night. `cleanMessages` has no timestamp index: every batch scans. | [README](../../README.md#process-lifecycle) |
| Association mail | Still the legacy outbox (`ASSOCIATION_DELIVERY_MODE=legacy`), now with the **compatibility reader**: it never claims a `dispatching` or `unknown` row. `0075` adds the `state` column and a trigger that refuses legacy claims of those rows. No such rows exist until `effect` is enabled. In every mode the retention sets expired dispatches aside as `unknown`. An invalid mode value fails startup. | [delivery-recovery.md](delivery-recovery.md) |
| Group search | Still the live query (`GROUP_SEARCH_MODE=live`), with the same results. `0076` adds statement triggers on `tg_groups`, `wa_groups`, labels and relations. Each trigger appends rows to `common_group_search_invalidations` in the writer's transaction. Nothing clears them while `GROUP_SEARCH_REFRESH=off`. | [README](../../README.md#prepared-search) |
| New endpoints | `GET /livez` (always `200 ok`). `GET /readyz` and its alias `/ready` (`503` while starting, draining, or when `select 1` fails within 1 s). `GET /internal/metrics` (404 while metrics are off or no token is set). `GET /` still answers `hi`. All are in-cluster only: the public route still admits only `/public/...`. | [telemetry.md](telemetry.md#liveness-and-readiness) |
| Telemetry | Off. Even so, calls over 1 s log one `slow_call` line, and unexpected errors log one sanitized `unexpected_error` line. Overhead is about 8 µs per call. | [telemetry.md](telemetry.md) |
| tRPC | Procedures receive `opts.signal`. It aborts on client disconnect and at the drain deadline. | #263 |
| Graph directory reads | Shared and bounded, with a cache per process. Callers get the same error codes. | #261 |
| Dependencies | `effect` 4.2.1 and `@opentelemetry/api` 1.10.0 are added to the image. | `package.json` |
| npm `v14.12.0` | Types only, all additive: `tg.groups.count`, `tg.users.storedCount`, `tg.grants.activeCount`, `web.reports.pendingCount`, `associationPortal.delivery.overview` and `.resolve`. Consumers upgrade when they choose. | #255, #264 |

### Check before the new image starts in production

The startup migration builds two indexes online inside a **60 s TCP startup probe** (30 × 2 s). A kill mid-build
leaves an invalid index. The next start drops it and builds it again, so a build longer than the budget loops
forever while the old pod serves.

1. **Table sizes.** The rehearsal built 3,000,000 rows (936 MB) in 1.5 s on idle hardware.

   ```sql
   SELECT 'tg_messages' AS t, count(*), pg_size_pretty(pg_total_relation_size('tg_messages')) FROM tg_messages
   UNION ALL
   SELECT 'tg_audit_log', count(*), pg_size_pretty(pg_total_relation_size('tg_audit_log')) FROM tg_audit_log;
   ```

2. **Longest transaction.** A concurrent build waits for every transaction holding an older snapshot, in any table,
   and that wait counts against the 30 s lock budget. Sample this over a day, and around 04:23 (retention):

   ```sql
   SELECT pid, application_name, state, now() - xact_start AS open_for, left(query, 60)
   FROM pg_stat_activity WHERE xact_start IS NOT NULL ORDER BY xact_start LIMIT 5;
   ```

3. **No leftovers:** `SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;` must return no row named
   `tg_messages_author_timestamp_idx` or `tg_audit_log_target_type_idx`.
4. **Backup:** confirm the latest restorable backup and its time (application data every 6 h).
5. **Recommended in every case:** build the indexes first with the one-off Job ([3.3](#33-one-off-index-job)). The
   startup then only adopts them (`kept`). Running the whole `db/deploy.js` (no flag) as a Job also works. It applies
   `0074`–`0077` too. The old image ignores the new columns and tables.

## 2. Environment variables added by this release

All of these exist on `main`. The first group is validated in `src/env.ts`: an invalid value fails startup. The
telemetry group is read by `src/telemetry/config.ts`: an invalid value logs `telemetry_config` and turns telemetry
off. Values are strings in Kubernetes: write `"true"`, never `true`.

| Variable | Values (default) | What it does | Secret | Recommended production value |
|---|---|---|---|---|
| `DB_MIGRATE_ON_START` | `true`/`false` (`true`) | `true`: the API applies pending migrations at startup. `false`: it only checks the schema. | no | `true` until step 7, then `false` together with the init container. |
| `ASSOCIATION_DELIVERY_MODE` | `legacy`/`paused`/`effect` (`legacy`) | Which code drains the association mail outbox. Exactly one sender per queue. | no | Step 2: `legacy`. Step 6: `paused`, then `effect`. |
| `SHUTDOWN_READINESS_DELAY_MS` | 0–60000 (`0`) | Time between withdrawing readiness and refusing connections. | no | Step 2: `11000` (readiness period 5 s × threshold 2, plus 1 s). |
| `SHUTDOWN_DRAIN_MS` | 0–300000 (`15000`) | How long a stop waits for requests and jobs before aborting them. | no | Step 2: `15000`. |
| `SHUTDOWN_TIMEOUT_MS` | 1000–330000 (`25000`) | The whole stop. Past it, exit 124. Must be ≥ delay + drain + 10 s, or startup logs a warning. | no | Step 2: `36000`, with `terminationGracePeriodSeconds: 45`. |
| `UNCAUGHT_EXCEPTION_POLICY` | `exit`/`log` (`exit`) | `exit`: stop with code 70 after bounded cleanup. `log`: the old behaviour. | no | Team decision (section 5). Until then, set the default `exit` explicitly. |
| `UNHANDLED_REJECTION_POLICY` | `exit`/`log` (`log`) | The same for unexpected unhandled rejections. Cancellations are only logged. | no | `log` unless the team decides otherwise. |
| `GROUP_SEARCH_MODE` | `live`/`compare`/`prepared` (`live`) | Where eligible group searches read their text. `compare` serves live and counts differences. | no | Step 2: `live`. Step 5: `compare`, then `prepared`. |
| `GROUP_SEARCH_PERCENT` | 0–100 (`0`) | Share of eligible searches served from the prepared text in `prepared` mode. | no | Step 5: `5` → `25` → `100`. |
| `GROUP_SEARCH_REFRESH` | `on`/`off` (`off`) | Whether this process rebuilds the prepared text: it checks every 2 s and rebuilds at most every 5 s. Serving is separate. | no | Step 5: `on`. |
| `TELEMETRY_METRICS` | `on`/`off` (`off`) | Records Prometheus metrics and serves them. | no | Step 4: `on`. |
| `METRICS_PORT` | port (unset) | A second listener serving only `GET /metrics`. Without a token it is unauthenticated: the NetworkPolicy is the guard. | no | Step 4: `9464`. |
| `METRICS_TOKEN` | ≥ 32 chars (unset) | Bearer token for `/internal/metrics` on port 3000. Also checked on `METRICS_PORT` when set. | **yes** | Unset (use `METRICS_PORT`). |
| `TELEMETRY_TRACES` | `off`/`otlp` (`off`) | Exports spans over OTLP/HTTP. Needs an endpoint below. | no | `off` until a collector exists. None runs in the cluster today. |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | URL (unset) | Full `/v1/traces` URL. | no | With traces only. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | URL (unset) | Base URL; `/v1/traces` is appended. | no | With traces only, e.g. `http://otel-collector.monitoring.svc.cluster.local:4318`. |
| `OTEL_EXPORTER_OTLP_HEADERS` | `k=v,…` (unset) | Headers for the collector, e.g. its auth. | **yes** if it carries auth | With traces only. |
| `TELEMETRY_TRACE_SAMPLE_RATIO` | 0–1 (`1`) | Head sampling of new traces. | no | `1`. Lower it if `pn_telemetry_dropped_total{reason="queue_full"}` moves. |
| `TELEMETRY_TRACE_QUEUE` | 16–65536 (`2048`) | Spans waiting for export. More are dropped and counted. | no | Default. |
| `TELEMETRY_SLOW_CALL_MS` | ≥ 1 (`1000`) | Threshold for the `slow_call` log line. | no | Default. |
| `TELEMETRY_RELEASE` | `[A-Za-z0-9._:/-]` (`unknown`) | `release` label on every metric and event. | no | Step 4: the deployed commit's short SHA, e.g. `e04a7d1`. Images carry no version tag (section 5). |
| `TELEMETRY_ENVIRONMENT` | `[a-z0-9-]` (`NODE_ENV`) | Environment on error events and traces. | no | Unset (`production`). |
| `SENTRY_DSN` | URL (unset) | Also sends sanitized unexpected-error events to Sentry. | **yes** (Key Vault) | Unset until the team approves the destination. |

`db/deploy.js` reads only `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASS`, `DB_NAME` and `LOG_LEVEL`. Its timeouts are
flags, not variables. `CHECK_CHANGED_*`, `CONTRACT_CONSUMERS_DIR` and the bench variables are development tools only.

Admin (Admin#248, not merged yet) adds `DASHBOARD_COUNT_TOTALS` and `DASHBOARD_STORED_USERS`, both `"false"` by
default.

## 3. polinetwork-cd changes

These snippets are based on polinetwork-cd `a9e9153`. Each one is a separate commit that can be reverted on its own.
Any change to the pod template rolls the backend: one surge pod, then the old one stops.

### 3.1 Lifecycle and pinned switches (`apps/backend/deployment.yaml`)

```yaml
    spec:
      terminationGracePeriodSeconds: 45 # > SHUTDOWN_TIMEOUT_MS
      containers:
        - name: backend
          env:
            # ...existing variables...
            - name: DB_MIGRATE_ON_START
              value: "true" # "false" only with the init container (3.7)
            - name: ASSOCIATION_DELIVERY_MODE
              value: "legacy"
            - name: GROUP_SEARCH_MODE
              value: "live"
            - name: GROUP_SEARCH_PERCENT
              value: "0"
            - name: GROUP_SEARCH_REFRESH
              value: "off"
            - name: SHUTDOWN_READINESS_DELAY_MS
              value: "11000"
            - name: SHUTDOWN_DRAIN_MS
              value: "15000"
            - name: SHUTDOWN_TIMEOUT_MS
              value: "36000"
            - name: UNCAUGHT_EXCEPTION_POLICY
              value: "exit"
            - name: UNHANDLED_REJECTION_POLICY
              value: "log"
```

tRPC requests may run up to 255 s. Those still running at the drain deadline are aborted. To let them finish, raise
the drain, the timeout and the grace period together.

### 3.2 Probes (same file, and polinetwork-cd's test)

```yaml
          startupProbe:
            httpGet: { path: /livez, port: 3000 }
            periodSeconds: 2
            failureThreshold: 60 # 120 s: /livez answers once startup (migrations included) is done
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

`tests/workload-manifests.test.rb` requires TCP probes on port 3000 for `backend`, so CI fails with these probes.
Move `backend` out of the TCP loop there and check `httpGet` on `/livez`, `/readyz` and `/livez` instead. With one
replica, a failing `/readyz` removes the only endpoint: callers get connection errors instead of 500s while
PostgreSQL is down.

Optional: point the Gatus `Backend` endpoint (`apps/gatus/config/endpoints-internal.yaml`) at `/readyz` with
`[STATUS] == 200` and drop the body condition. See [deployment-proposal.md §7](deployment-proposal.md).

### 3.3 One-off index Job

Apply it with `kubectl apply -f`, and don't commit it: Flux doesn't prune what it doesn't manage. Use the digest
about to be deployed:
`kubectl -n flux-system get resourcesetinputprovider backend-image -o yaml` shows it under `status`.

```yaml
apiVersion: batch/v1
kind: Job
metadata:
  name: backend-indexes-20261215
  namespace: backend
spec:
  backoffLimit: 0
  activeDeadlineSeconds: 14400
  ttlSecondsAfterFinished: 86400
  template:
    metadata:
      labels:
        app: backend-migrate # never "backend": backend-service would route traffic to it
    spec:
      restartPolicy: Never
      containers:
        - name: migrate
          image: ghcr.io/polinetworkorg/backend@sha256:6edca8b98b23411a64d2a2429a636f3f7c5f898c0578467ad23696571e933e78
          command: ["bun", "run", "db/deploy.js", "--indexes-only", "--index-lock-timeout", "5min"]
          env:
            - { name: DB_NAME, value: "polinetwork_backend" }
            - { name: DB_HOST, value: "postgres-service.postgres.svc.cluster.local" }
            - { name: DB_PORT, value: "5432" }
            - name: DB_USER
              valueFrom: { secretKeyRef: { name: azure-kv, key: db-user } }
            - name: DB_PASS
              valueFrom: { secretKeyRef: { name: azure-kv, key: db-pass } }
            - { name: LOG_LEVEL, value: "info" }
          resources:
            requests: { cpu: "20m", memory: "128Mi" }
            limits: { memory: "256Mi" }
```

- Run it at a quiet time, away from 04:23.
- Set `--index-lock-timeout` above the longest transaction you measured. A concurrent build does not block writes
  while it waits.
- `--check` in place of `--indexes-only` is read-only: exit 0 when the database is up to date, 2 when migrations are
  pending.
- Drop `--indexes-only` to run the whole pre-deploy step.
- Check the result: `kubectl -n backend logs job/backend-indexes-20261215` ends with `[DB] Pre-deploy migration
  finished`, and `drizzle.__online_index_builds` shows `built` or `kept`.

### 3.4 Metrics (deployment, NetworkPolicy, Prometheus, Grafana)

`apps/backend/deployment.yaml`:

```yaml
            - name: TELEMETRY_METRICS
              value: "on"
            - name: METRICS_PORT
              value: "9464"
            - name: TELEMETRY_RELEASE
              value: "e04a7d1" # update with each release (section 5)
          ports:
            - containerPort: 3000
            - name: metrics
              containerPort: 9464
```

`apps/backend/network-policy.yaml`: add a second entry under `spec.ingress`. Don't touch the Service or
`public-route.yaml`.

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

`apps/monitoring/prometheus/prometheus.yml`. The `prometheus-k8s` ClusterRole already lists pods, so RBAC needs no
change:

```yaml
rule_files:
  - /etc/prometheus/alert-rules.yml
  - /etc/prometheus/backend-rules.yml

scrape_configs:
  # ...existing jobs...
  - job_name: 'polinetwork-backend' # the rules match this name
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

- **Rules.** Copy [prometheus/backend-rules.yaml](prometheus/backend-rules.yaml) to
  `apps/monitoring/prometheus/backend-rules.yml`, and add it to the `prometheus-server-conf` `configMapGenerator`
  files in `apps/monitoring/kustomization.yaml`. Ship the rules in the same commit as the scrape job, or after it:
  `BackendDown` fires on `absent(up{job="polinetwork-backend"})`. Regenerate the rules with
  `bun src/telemetry/alerts.ts > docs/operations/prometheus/backend-rules.yaml` and copy the result again; don't edit
the copy.
- **Alertmanager.** Route and fallback receiver: [deployment-proposal.md §5](deployment-proposal.md).
- **Grafana.** No dashboards are provisioned. Import [grafana/backend-dashboard.json](grafana/backend-dashboard.json)
  by hand at `monitoring.polinetwork.org`, and keep uid `pn-backend`: the alerts link to `/d/pn-backend`.

Traces need an OpenTelemetry Collector first ([deployment-proposal.md §8](deployment-proposal.md#8-traces-later-optional)).

### 3.5 Group search switches

```yaml
            - name: GROUP_SEARCH_REFRESH
              value: "on"
            - name: GROUP_SEARCH_MODE
              value: "compare" # then "prepared"
            - name: GROUP_SEARCH_PERCENT
              value: "0" # with prepared: "5", "25", "100"
```

### 3.6 Association delivery switch

```yaml
            - name: ASSOCIATION_DELIVERY_MODE
              value: "paused" # one rollout; then "effect" in a second rollout
```

### 3.7 Pre-deploy migration cutover

The init container ([migrations.md Option A](migrations.md#option-a-recommended-now-an-init-container)) and
`DB_MIGRATE_ON_START=false` go in **one commit**:

```yaml
    spec:
      initContainers:
        - name: migrate
          image: ghcr.io/polinetworkorg/backend:latest # Flux's images override pins it to the API's digest
          command: ["bun", "run", "db/deploy.js"]
          env:
            - { name: DB_NAME, value: "polinetwork_backend" }
            - { name: DB_HOST, value: "postgres-service.postgres.svc.cluster.local" }
            - { name: DB_PORT, value: "5432" }
            - name: DB_USER
              valueFrom: { secretKeyRef: { name: azure-kv, key: db-user } }
            - name: DB_PASS
              valueFrom: { secretKeyRef: { name: azure-kv, key: db-pass } }
            - { name: LOG_LEVEL, value: "info" }
          resources:
            requests: { cpu: "20m", memory: "128Mi" }
            limits: { memory: "256Mi" }
      containers:
        - name: backend
          env:
            - name: DB_MIGRATE_ON_START
              value: "false"
```

Don't add it to `regulations-collab`. A Flux-managed Job ([Option B](migrations.md#option-b-several-replicas-or-to-decouple-a-flux-managed-job))
needs a third app directory in the `backend` namespace. polinetwork-cd's test allows exactly `backend` and
`regulations-collab` there, so change that test too.

### 3.8 Sentry (only after the team approves the destination)

1. Store the DSN in Key Vault as `backend-sentry-dsn`.
2. Add it to `apps/backend/external-secret.yaml`:

   ```yaml
       - secretKey: sentry-dsn
         remoteRef:
           key: backend-sentry-dsn
   ```

3. Set the variable on the container:

   ```yaml
               - name: SENTRY_DSN
                 valueFrom: { secretKeyRef: { name: azure-kv, key: sentry-dsn } }
   ```

The image build does not upload source maps yet ([deployment-proposal.md §9](deployment-proposal.md#9-sentry-only-after-approval)).

### 3.9 Admin switches (`apps/admin/deployment.yaml`, after Admin#248 is deployed)

```yaml
            - name: DASHBOARD_COUNT_TOTALS
              value: "true"
            - name: DASHBOARD_STORED_USERS
              value: "false" # "true" only after the product owner accepts "Stored Telegram users"
```

## 4. Rollout order

One step at a time. Don't start a step until the previous step's checks pass. Every switch change is a
polinetwork-cd commit, so it is recorded with its time.

| # | Do | Check before moving on | Rollback |
|---|---|---|---|
| 1 | **Baseline.** Before the new image runs: record pod restarts, CPU and memory (cAdvisor, kube-state-metrics in Grafana), Gatus uptime, the error lines per hour in the backend log, the retention log (`[CRON] START/END(...)` timestamps around 04:23), the association queue shape ([query](delivery-recovery.md#stop-delivery)) and the SQL in section 1. Then run the index Job (3.3). | The Job exits 0. Both indexes are valid (`indisvalid`, `indisready`). Writes to `tg_messages` didn't stall (bot ingestion log). | Drop an index online: `DROP INDEX CONCURRENTLY <name>`. The old image doesn't use it. |
| 2 | **Compatibility release.** The new image, with 3.1 (legacy delivery, live search, startup migration) and then 3.2 (probes and CD test). | New pod `Ready`. The log shows `[DB] Migration completed` with the indexes `kept`, then `[DB] schema compatible` and `[PROCESS] ready`. `/readyz` returns 200. `regulations-collab` rolled to the same digest. No exit 70 or 124 in `kubectl get pods` (`lastState`). Admin, Web and the bot work: a group search, a dashboard page, a bot command. Restarts and memory are at baseline for 24 h. The first night's retention finishes: compare the `END` lines with the baseline. | Revert 3.2 (TCP probes back) first, then the image rollback (section 0): the old image has no `/livez` or `/readyz`. The schema stays: `0074`–`0077` are additive, and the old image ignores them. 3.1 can be reverted on its own. |
| 3 | **Indexes and retention.** Confirm the startup adopted the prebuilt indexes and that the cross-chat history and retention use them. | The latest row per index in `drizzle.__online_index_builds` is `built` or `kept` (`SELECT DISTINCT ON (index_name) index_name, outcome, attempt, finished_at FROM drizzle.__online_index_builds ORDER BY index_name, id DESC`); a retried build leaves an older `failed` row, which is fine. A latest `failed` or `cleaned` means the index did not finish. Admin's user history is no slower. The retention `END` lines report `complete` without `more remain`. | As in step 1. |
| 4 | **Metrics** (3.4). Traces only once a collector exists. | Prometheus target `polinetwork-backend` is up. `pn_build_info` carries the release. The dashboard fills. No alert fires except a real one. From the Prometheus pod in `monitoring`, the backend pod IP answers on port 9464 (the scrape works); from a pod in any other namespace, the same pod IP and port time out. Memory is still under the 512 Mi limit. | `TELEMETRY_METRICS=off`, then remove the scrape job and the rules in the same commit. |
| 5 | **Group search** (3.5). `GROUP_SEARCH_REFRESH=on` first. Then `compare` for one day of real traffic. Then `prepared` at 5 %, 25 % and 100 %, at least a day each. | After `on`: `SELECT common_group_search_ready(1)` is true, and `SELECT count(*) FROM common_group_search_invalidations` stays low. In `compare`, the log never shows `[groups] prepared search differs from the live one`, and `pn_rpc_calls_total{procedure=~"groups.search.search\|tg.groups.search"}` shows eligible searches as `variant="compare"`. Searches with label filters, hidden groups or no words always report `live`, so a `live` share alone proves nothing. In `prepared`: the breaker trips on the first mismatch and logs `[groups] prepared search differs from the live one: serving the live search only`; after that the eligible searches report `compare` instead of `prepared` until the pod restarts. Also check that p95 by `variant` is no worse than `live`, and that the `fallback` share and refresh errors (`[groups]` log) stay flat. | `GROUP_SEARCH_MODE=live` serves the live query immediately. `GROUP_SEARCH_REFRESH=off` stops rebuilds. The schema stays. |
| 6 | **Association e-mail** (3.6). (a) Confirm no pod runs the old image, including surge and collab: `kubectl -n backend get pods -o custom-columns=NAME:.metadata.name,IMAGE_ID:.status.containerStatuses[*].imageID` shows only the intended digest on every pod, the surge and `regulations-collab` pods included. Don't start while a rollback to `fccc627` is still possible. (b) Set `paused`, wait for the rollout to finish, confirm no claims ([delivery-recovery.md](delivery-recovery.md#stop-delivery)). (c) Set `effect`. | `pn_job_oldest_age_seconds{queue="association_mail"}` falls after each drain. `[CRON] Association mail outbox` errors stay quiet. `pn_delivery_unknown_outcomes` stays at 0. Settle every unknown ([delivery-recovery.md](delivery-recovery.md#find-ambiguous-deliveries)); never resend to check. | `paused`, wait for every pod to restart, then `legacy` ([delivery-recovery.md](delivery-recovery.md#roll-back-the-recoverable-worker)). Once `effect` has run, roll back with **this** image in `paused` or `legacy`, never with `fccc627`. Its claims hit the `0075` trigger on `dispatching` and `unknown` rows. |
| 7 | **Migration cutover** (3.7). | The pod passes `Init` in seconds (`kubectl logs <pod> -c migrate` ends with `[DB] Pre-deploy migration finished`). The API logs no `[DB] Migration completed`. A forced restart (`kubectl rollout restart`) passes again. | Remove the init container and set `DB_MIGRATE_ON_START=true` in one commit. The same runner and lock take over. |
| 8 | **Consumers.** Merge and deploy Admin#247 (audit labels) and Admin#248. Then set `DASHBOARD_COUNT_TOTALS=true` (3.9). Set `DASHBOARD_STORED_USERS=true` only after the product owner accepts the wording. Web and the bot may move to `v14.12.0` whenever they like. | Overview shows the same numbers as before, except "Stored Telegram users" by design. The calls to `*.count`, `storedCount`, `activeCount` and `pendingCount` succeed (`pn_rpc_calls_total{caller=<admin client id>}`). | Admin switches back to `"false"`. Revert consumers before server capabilities. |

Stop at once, disable the affected path and keep the evidence on any authorization, visibility, audit or
duplicate-delivery regression. For an alert during the rollout, follow [incident-runbook.md](incident-runbook.md). For
a migration problem, follow [migrations-and-rollback.md](migrations-and-rollback.md).

## 5. Decisions the team must make

| Decision | Why it matters | Blocks |
|---|---|---|
| Sentry destination (EU region or self-hosted), and who owns the project | Events carry the error class, procedure, caller, release and stack frames, never inputs. Personal data still leaves the cluster. | 3.8 |
| "Stored Telegram users" wording | `storedCount` counts rows the list can't decrypt too: one corrupt row gives 3 readable users and 4 stored. | `DASHBOARD_STORED_USERS` |
| Message history tie order | Timestamps have one-second resolution. Ties across the 100-row limit have no agreed secondary order between Admin and the bot. | Relying on exact tied membership |
| Prometheus retention: 14 days today, versus the 30-day objective | The `pn:rpc_*` monthly objective needs 31 days, so raise `--storage.tsdb.retention.time` (check the PVC). Or report from the 3-day windows and accept the gap. | Monthly SLO reporting |
| Alert fallback contact | A `critical` receiver independent of Telegram needs an on-call list and SMTP credentials in Key Vault. | [Contacts](incident-runbook.md#contacts) |
| Web outage page | With one replica, not ready means no endpoint. Web should show an outage page, not an empty result or a false 404. | Web change |
| `UNCAUGHT_EXCEPTION_POLICY` and `UNHANDLED_REJECTION_POLICY` | With `exit`, a stray exception restarts the only pod: seconds of downtime, but no process left in an unknown state. `log` keeps the old behaviour. | 3.1 values |
| Release label | Images are only tagged `:latest`, so `TELEMETRY_RELEASE` must be updated by hand in each polinetwork-cd commit. The alternative is to have the image build pass the SHA. | Dashboards by release |
| Operator view for unknown deliveries | `associationPortal.delivery.overview` and `.resolve` exist, but Admin has no screen for them yet. | Step 6 (`effect`) |
| Two replicas | Cron jobs are per process, so two replicas run each job twice. Their overlap protection is per process. The Graph cache and `member-writes.ts` assume one instance. `regulations-collab` must stay one replica. A singleton or lease is needed first. | Scaling out |

## 6. Not verified

- **Production timings:** online index builds on the real `tg_messages` and `tg_audit_log`, and the longest
  transaction. Also the startup time with migrations, retention batch timings, overview and search p95 on live
  traffic, prepared-search refresh under real churn, and memory with metrics on.
- **Incident drill** ([incident-drill.md](incident-drill.md)): not run. The alerts are unproven.
- **Migration rehearsal on a real encrypted clone:** only synthetic data was used
  ([migrations.md](migrations.md#rehearsal)).
- **On a real cluster:** grace period, probes, `SHUTDOWN_*` values, the init container and the Flux suspend
  annotation.
- **Sentry source maps:** no synthetic throw has been resolved.
- **Consumers:** runtime replays (old client against the new server, Web uploads and long calls, bot sockets and
  retries). Only types and builds were checked (#256).
- **Benchmarks:** the full sweeps on a quiet runner (#257).
