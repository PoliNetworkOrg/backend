# Production rollout of the scaling release

The scaling release (#253–#268) goes live with the existing production environment: there is **no variable to add**.
Its behaviour is fixed in the code; the only new settings are optional deployment configuration (section 2).

**How it reaches production.** Merging to `main` builds `ghcr.io/polinetworkorg/backend:latest`, and also
`:sha-<commit>` for the same image. In polinetwork-cd, the Flux `ResourceSet` in `clusters/k3s/apps/backend.yaml`
follows the **digest** of `:latest` (webhook, 6 h polling as fallback), so a new image rolls out within minutes: one
surge pod starts, then the old one stops (`maxUnavailable: 0`). `regulations-collab` runs the same digest and waits for
`backend` to be healthy. The rollback target is the scaling release before this change,
`sha256:6edca8b98b23411a64d2a2429a636f3f7c5f898c0578467ad23696571e933e78` (`e04a7d1`), never the older `fccc627`
(section 5).

## 1. What happens when the image deploys

On the first start of the new pod, before port 3000 opens:

1. **Migrations `0074`–`0077`**, under an advisory lock, on a session of their own. Before the batch, two indexes are
   built **online** (`CREATE INDEX CONCURRENTLY`, writes go on): `tg_messages_author_timestamp_idx` and
   `tg_audit_log_target_type_idx`. The batch then adds the association mail delivery states (`0075`) and the prepared
   group search tables and triggers (`0076`). All four are additive: the old pod keeps working on the new schema.
2. **Schema check**: a pod whose database lacks a migration of its build never opens the port; the old pod keeps
   serving.
3. Redis (2 s at most), telemetry, the runtime, the IdP client, the socket server, then the port and the cron jobs.

**The startup probe must allow for the index builds.** Today it is a TCP probe, 30 × 2 s = 60 s. A start killed
mid-build leaves an invalid index; the next start drops it and builds it again, so a build longer than the budget loops
while the old pod serves. [polinetwork-cd#49](https://github.com/PoliNetworkOrg/polinetwork-cd/pull/49) raises the startup probe's budget to an
hour; merge it before this image deploys.
The rehearsal built 3,000,000 rows (936 MB) in 1.5 s, but a concurrent build also waits for every older transaction in
the database (section 3). To take the builds out of the start entirely, run the index Job of section 3 first.

Then, with no configuration:

| Area | Behaviour |
|---|---|
| Association mail | The delivery-state worker (`AssociationDelivery`) is the only sender: a dispatch marker before each send, and an ambiguous outcome is set aside as `unknown` for an operator instead of being sent again. During the few seconds both pods run, the old pod's legacy sender and the new worker never claim the same row ([delivery-recovery.md](delivery-recovery.md)). |
| Group search | Every server process runs the refresher, which builds the prepared text (one at a time across processes, about 0.1 s per 2,000 groups) and rebuilds it after writes. Eligible searches (public, with words, no label filters) read it; a fixed 1 % sample serves the live result and compares. The first difference stops that process from reading the prepared text until it restarts. Before the text is ready, searches use the live query. |
| Stop | At SIGTERM: readiness withdrawn, no new connections, 15 s to drain requests and jobs, then aborted; exit within 25 s, inside the default 30 s grace period. |
| Errors | An uncaught exception stops the process (exit 70) and Kubernetes restarts it. Unhandled rejections are logged. |
| Database down at startup | Startup fails (exit 1) and the pod restarts; it no longer serves without a database. |
| Telemetry | Metrics are recorded but not served; no traces, no Sentry. Calls over 1 s log a `slow_call` line, unexpected errors an `unexpected_error` line. The `release` label is the image's commit. |
| Retention (04:23 Europe/Rome) | Deletes in batches of 5,000 rows, at most 200 per table a night, skipping locked rows; clears the verification of project requests decided over 30 days ago the same way. |
| Endpoints | `GET /livez`, `GET /readyz` (alias `/ready`) and `GET /internal/metrics` (404 without `METRICS_TOKEN`), in-cluster only. `GET /` still answers `hi`. |

If polinetwork-cd still sets a variable from the earlier version of this guide (`DB_MIGRATE_ON_START`,
`ASSOCIATION_DELIVERY_MODE`, `GROUP_SEARCH_*`, `SHUTDOWN_*`, `*_POLICY`, `TELEMETRY_*`), it is ignored and the start logs
`[PROCESS] ignoring settings of earlier releases` with the names. Remove them when convenient.

## 2. Optional configuration

| Variable | Secret | What it does |
|---|---|---|
| `SENTRY_DSN` | yes (Key Vault) | Sends sanitized unexpected-error events to Sentry. Only after the team approves the destination. |
| `METRICS_PORT` | no | A second listener serving only `GET /metrics`, e.g. `"9464"`, for a Prometheus scrape admitted by the NetworkPolicy to that port alone. |
| `METRICS_TOKEN` | yes | ≥ 32 characters: the bearer token for `/internal/metrics` on port 3000 (and on `METRICS_PORT` if both are set). |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | no | An OpenTelemetry collector's base URL: setting it exports traces. None runs in the cluster today. `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` (full URL) and `OTEL_EXPORTER_OTLP_HEADERS` (`k=v,…`, secret if it carries auth) complete it. |

**Sentry**: [polinetwork-cd#50](https://github.com/PoliNetworkOrg/polinetwork-cd/pull/50) wires `SENTRY_DSN` from an
optional ExternalSecret `backend-sentry` (Key Vault secret `backend-sentry-dsn`) that gates nothing, so it is safe to
merge before the secret exists. Don't add the DSN to the `azure-kv` ExternalSecret: a missing key there stops every
backend secret from syncing. To turn it on, add the DSN to Key Vault, wait for `kubectl -n backend get externalsecret
backend-sentry` to show `SecretSynced`, then `kubectl -n backend rollout restart deploy/backend` once.

**Metrics scrape**, one polinetwork-cd commit, with `METRICS_TOKEN` unset (if it is set, the metrics port requires it
too and the scrape needs `authorization: { credentials_file: ... }` with that token): `METRICS_PORT: "9464"` and a
container port named `metrics` on 9464; an
ingress rule in `apps/backend/network-policy.yaml` admitting `app: prometheus-server` from the `monitoring` namespace to
9464; a scrape job named `polinetwork-backend` in `apps/monitoring/prometheus/prometheus.yml` (`kubernetes_sd_configs`
role `pod` in namespace `backend`, keeping `app=backend` with port name `metrics`); and the rules
[prometheus/backend-rules.yaml](prometheus/backend-rules.yaml) (regenerate with `bun src/telemetry/alerts.ts`) in the
same commit or after it, since `BackendDown` fires on a missing target. Import
[grafana/backend-dashboard.json](grafana/backend-dashboard.json) by hand, keeping uid `pn-backend`.
[deployment-proposal.md](deployment-proposal.md) has the snippets.

## 3. Before the image deploys

1. **Table sizes** and **the longest transaction** (a concurrent build waits for it, against a 30 s lock budget,
   retried 3 times). Sample the second over a day and around 04:23:

   ```sql
   SELECT 'tg_messages' AS t, count(*), pg_size_pretty(pg_total_relation_size('tg_messages')) FROM tg_messages
   UNION ALL
   SELECT 'tg_audit_log', count(*), pg_size_pretty(pg_total_relation_size('tg_audit_log')) FROM tg_audit_log;

   SELECT pid, application_name, state, now() - xact_start AS open_for, left(query, 60)
   FROM pg_stat_activity WHERE xact_start IS NOT NULL ORDER BY xact_start LIMIT 5;
   ```

2. **No leftovers**: `SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;` lists neither index.
3. **Backup**: confirm the latest restorable backup and its time.
4. **The startup probe PR** ([polinetwork-cd#49](https://github.com/PoliNetworkOrg/polinetwork-cd/pull/49)) is merged.
5. **Optional, recommended for a large `tg_messages`**: build the indexes first with a one-off Job of the new image
   (`kubectl apply -f`, not committed; take the digest from `kubectl -n flux-system get resourcesetinputprovider
   backend-image -o yaml`). The start then only adopts them (`kept`). The Job helps only if it finishes before the
   new image starts: Flux deploys a new `:latest` within minutes, so pause the provider first
   (`kubectl -n flux-system annotate resourcesetinputprovider backend-image fluxcd.controlplane.io/reconcile=disabled`,
   take the digest with `docker buildx imagetools inspect ghcr.io/polinetworkorg/backend:latest`) and remove the
   annotation (`fluxcd.controlplane.io/reconcile-`) once the Job exits 0. If the API starts first, it builds the
   indexes itself and the Job reports `kept`.

   ```yaml
   apiVersion: batch/v1
   kind: Job
   metadata: { name: backend-indexes, namespace: backend }
   spec:
     backoffLimit: 0
     activeDeadlineSeconds: 14400
     ttlSecondsAfterFinished: 86400
     template:
       metadata:
         labels: { app: backend-migrate } # never "backend": the Service would route traffic to it
       spec:
         restartPolicy: Never
         containers:
           - name: migrate
             image: ghcr.io/polinetworkorg/backend@sha256:<new digest>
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

   Run it at a quiet time, away from 04:23, with `--index-lock-timeout` above the longest transaction. Its log ends
   with `[DB] Pre-deploy migration finished`.

## 4. Check that it worked

```sh
kubectl -n backend get pods -o custom-columns=NAME:.metadata.name,IMAGE_ID:.status.containerStatuses[0].imageID,READY:.status.containerStatuses[0].ready,RESTARTS:.status.containerStatuses[0].restartCount
kubectl -n backend logs deploy/backend | grep -E '\[DB\]|\[PROCESS\]|\[CRON\] scheduled|\[groups\]'
```

- The log shows `[DB] Migration completed` (with both indexes `built` or `kept`), `[DB] schema compatible`,
  `[PROCESS] ready`, and `[CRON] scheduled` listing `group-search-refresh`. No `[PROCESS] exiting` and no exit code 70
  or 124 in the pods' `lastState`. `regulations-collab` rolled to the same digest.
- The indexes are valid: the latest row per index is `built` or `kept` (an older `failed` row from a retried build is
  fine).

  ```sql
  SELECT DISTINCT ON (index_name) index_name, outcome, attempt, finished_at
  FROM drizzle.__online_index_builds ORDER BY index_name, id DESC;
  ```

- The prepared group search is ready and keeps up: `SELECT common_group_search_ready(1);` is true within seconds, and
  `SELECT count(*) FROM common_group_search_invalidations;` stays low. The log never shows `[groups] prepared search
  differs from the live one`.
- Association mail flows: queued rows do not pile up, and `unknown` stays at 0 (settle any per
  [delivery-recovery.md](delivery-recovery.md); never resend to check).

  ```sql
  SELECT state, count(*), min(next_attempt) FROM web_association_mail WHERE sent_at IS NULL GROUP BY state;
  ```

- Admin, Web and the bot work: a group search, a dashboard page, a bot command. Restarts and memory stay at their
  usual level for a day, and the first night's retention ends (`[CRON] end`).

## 5. Roll back

Prefer rolling forward with a fix. To go back, point `:latest` at the scaling release before this change, `6edca8b`
(needs `write:packages`), and let Flux reconcile:

```sh
docker buildx imagetools create --tag ghcr.io/polinetworkorg/backend:latest \
  ghcr.io/polinetworkorg/backend@sha256:6edca8b98b23411a64d2a2429a636f3f7c5f898c0578467ad23696571e933e78
kubectl -n flux-system annotate resourcesetinputprovider backend-image --overwrite reconcile.fluxcd.io/requestedAt="$(date +%s)"
```

Then hold merges to `main` until you roll forward: the next merge publishes a new `:latest`. `kubectl rollout undo`
lasts only until the next Flux reconcile. `6edca8b` has the same migrations, serves `/livez` and `/readyz` (so HTTP
probes, if applied, still pass), runs the legacy sender, which skips `dispatching` and `unknown` rows, and keeps their
retention (the sweep to `unknown` and the 30-day expiry). Without configuration it serves the live group search and
doesn't refresh; the invalidations it leaves are cleared by the next newer image.

**Never roll back to `fccc627`** (`46056d9`) once this image has run: it doesn't know the delivery states, the `0075`
trigger refuses its claims of `dispatching` and `unknown` rows (so its drain stops at the first one and sends no
association mail), it runs none of their retention, and it has no `/livez` or `/readyz`.
