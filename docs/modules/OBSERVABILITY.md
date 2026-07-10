# Observability — metrics, traces, and the runtime KPIs

> PR3 of the enterprise plan: make Lumey operable when dozens of agent runs
> are active. Three complementary surfaces, all fed by the same wire points:
> **Prometheus metrics** (`GET /metrics`) for Grafana-land, **OTLP traces**
> for a spans backend, and the in-product **Observability page** (+ the
> summary API that feeds dashboard KPIs).

## Metrics (`/metrics`, Prometheus text format)

Open by default (the private-network scrape norm); set `LUMEY_METRICS_TOKEN`
(≥16 chars) to require a Bearer token when internet-facing. Process/Node
defaults are included under the `lumey_` prefix.

| Series | Kind | Labels |
|---|---|---|
| `lumey_run_transitions_total` | counter | `to` (state entered) |
| `lumey_run_duration_seconds` | histogram | `status` (terminal) |
| `lumey_run_queue_wait_seconds` | histogram | — (created → first RUNNING) |
| `lumey_model_requests_total` | counter | `provider_kind`, `outcome` |
| `lumey_model_request_duration_seconds` | histogram | `provider_kind` |
| `lumey_model_tokens_total` | counter | `provider_kind`, `direction` |
| `lumey_tool_calls_total` | counter | `tool` (fixed registry), `outcome` |
| `lumey_sandbox_commands_total` | counter | `outcome` |
| `lumey_hitl_wait_seconds` | histogram | `kind` (approval/clarification) |
| `lumey_prs_opened_total` / `lumey_receipts_issued_total` | counters | — |
| `lumey_gateway_route_decisions_total` | counter | `source` (route-policy/agent-policy/default/fallback) |
| `lumey_gateway_fallbacks_total` | counter | `reason` (unreachable/budget-exceeded/unconfigured) |
| `lumey_budget_blocks_total` | counter | — (requests refused by a budget ceiling) |
| `lumey_provider_inflight_requests` | gauge | `provider_kind` (live model requests to a provider — saturation) |
| `lumey_provider_circuit_open` | gauge | `provider_kind` (1 = breaker open, failing fast) |
| `lumey_provider_admission_blocks_total` | counter | `provider_kind` (requests refused by the provider concurrency/breaker gate) |

**Cardinality discipline** (enforced in `observability/metrics.ts`, pinned by
a test): label values are closed enums — never ids, titles, prompts, emails,
or repo URLs. Those belong on spans. All wire points go through `record*`
helpers so the discipline has one home; recorders are defensive (observability
never throws into the platform).

## Traces (OTLP)

Off by default. Set the standard `OTEL_EXPORTER_OTLP_ENDPOINT` (+ optional
`OTEL_SERVICE_NAME`, default `lumey-backend`) and spans export over OTLP/HTTP
to Jaeger / Tempo / Grafana Cloud / Honeycomb. No auto-instrumentation — the
tree is curated at the plan's eight points:

```
run.start (root — wraps the whole execution, so one trace = one run)
 ├─ gateway.route         (which tier/model and WHY — decision as attributes)
 ├─ run.loop.turn        (per model turn: context assembly + completion)
 │   └─ model.request    (provider kind + model as attributes)
 ├─ tool.call             (tool name)
 │   └─ sandbox.command   (binary name only — args can carry content)
 ├─ approval.requested / clarification.requested  (the parks — HITL asks)
 ├─ github.pr.open
 └─ receipt.issue
run.claim (worker claim handoff, separate root)

Terminal outcomes (run.succeeded / run.failed) are deliberately METRIC
events, not spans — `lumey_run_transitions_total{to=…}` counts them and the
`run.start` span carries the final status; an outcome isn't an operation
with a duration.
```

IDs (runId, taskId, worker) ride as span **attributes** — exactly the values
banned from metric labels. `observability/context.ts` provides `runLogger()`
child loggers that stamp `runId` (+ `traceId` when tracing) into pino lines
for cross-correlation.

## The summary API + Observability page

`GET /api/v1/observability/summary?days=1..90` computes, from the durable
rows and under the same visibility scoping as the Fleet (org boundary +
membership):

- run counts (total / active / succeeded / failed / cancelled) and
  **success rate** = succeeded ÷ (succeeded + failed) — cancelled excluded, a
  human stop is not a quality signal; `null` before anything finishes
- **median / p95 duration** and **median / p95 queue wait** (nearest-rank,
  in-process; the seam to swap for SQL `percentile_cont` at scale)
- token volume (in / out / total), pending HITL backlog, per-model health
  (runs, failures, median duration, tokens — top 8)

The **Observability** page (`/observability`, Workspace nav) renders the KPI
row, a 14-day run-volume line, the HITL-backlog callout, and the model-health
table with a 7/14/30-day window switcher. These are the same numbers the
exact-replica dashboard's KPI row consumes.

## Live contention snapshot (`/observability/concurrency`)

`GET /api/v1/observability/concurrency` answers the "what's competing *right
now*" questions the historical summary can't — the live fairness/pressure
picture, scoped to the caller's fleet:

- **per project** — `active` (RUNNING + leased), `queued`, the project's
  `maxConcurrentRuns`, and `atCap` (is this project fenced this instant?);
- **org rollup** — `active` / `queued` / `maxConcurrentRuns` / `atOrgCap`;
- **per provider** — `inflight`, configured limit, `circuitOpen`, and queue
  depth — i.e. which backend is saturated or failing fast.

This is the API behind the operator questions in
[CONCURRENCY.md](CONCURRENCY.md) ("how many runs are active/queued per project?
which provider is saturated? is a run blocked by a cap, a budget, or an
unhealthy provider?"). The provider gauges above (`lumey_provider_*`) are the
same signal on the Prometheus side for alerting.

## Verified

A live reference-adapter run flowed through the instrumented lifecycle and the
scrape showed `lumey_run_transitions_total{to="RUNNING"|"AWAITING_REVIEW"}`,
`lumey_run_queue_wait_seconds_count`, and `lumey_receipts_issued_total`
incrementing; the page rendered real KPIs in both themes.

**Alerting**: example Prometheus rules ship in
[`docs/observability/prometheus-alerts.yml`](../observability/prometheus-alerts.yml)
— run-failure rate, queue-wait p95, per-tier model errors, fallback spikes,
budget blocks, and HITL wait — thresholds annotated for tuning. Cost by
provider landed with PR6 (`ModelRequestLog` + `LUMEY_MODEL_PRICING`); the
in-product Gateway/Observability/Home dashboards are the primary panes, and
every metric here is standard PromQL for Grafana.
