# Concurrency, fairness & provider governance

How Lumey stays predictable when **multiple projects and multiple agents compete
at once** — many runs, a bounded worker pool, and more than one model backend.
This is the single reference for the scheduling model, the fairness guarantees,
provider-aware routing, and exactly what is implemented versus deferred.

The target this is designed for: **2 active projects, 4–5 agents each, 8–10
concurrent runs total, 2 model backends at once** — with no project starving
another and graceful degradation when a provider is slow, down, or over budget.

---

## The three layers of admission control

A run goes through three independent gates before it consumes a scarce resource.
Each is additive and **off by default** (unset cap = unlimited), so enabling one
never surprises you with behaviour elsewhere.

| Layer | Question it answers | Where it lives | Config |
|---|---|---|---|
| **Run scheduling** | Which QUEUED run does a free worker claim next? | `runQueue.service.claimNextRun` (SQL) | org + project run caps |
| **Provider governance** | May this model call hit this backend now? | `providerGovernor` (in-process) | provider concurrency + breaker |
| **Multi-agent fanout** | May this run spawn another sub-agent? | `delegate` tool (per-run) | delegate total + concurrency |

---

## 1. Run scheduling — fair-share, deterministic

A background **worker pool** (`LUMEY_RUN_WORKERS`, default 2) drains the durable
queue. Each idle worker calls `claimNextRun`, which atomically picks and leases
one eligible run under `FOR UPDATE SKIP LOCKED` (N workers never collide). The
policy is a **pure function of the current table state** — same rows in, same
choice out:

1. **Caps are hard filters.** A run is ineligible this pass if:
   - its **org** already has `organizations.maxConcurrentRuns` live runs, or
   - its **project** already has `projects.maxConcurrentRuns` live runs.

   "Live" = `RUNNING`, or `QUEUED` under a current lease (already picked, being
   set up). Capped work simply isn't claimed until one of that org/project's
   live runs finishes — it is never dropped, just deferred.

2. **Fair-share ordering.** Among eligible runs, the claim picks from the
   **least-loaded project first** (fewest live runs), breaking ties by
   `priority DESC`, then FIFO (`createdAt ASC`). This is the anti-starvation
   guarantee: a project that floods the queue with 50 runs cannot monopolise the
   pool, because after each of its runs starts, some *other* project becomes the
   least-loaded and wins the next free slot.

### Worked example (the fairness property, verbatim from the tests)

Project **A** enqueues 6 runs; Project **B** enqueues 2. Pool of enough workers:

```
claim 1 → A   (both at 0 live; A's oldest wins the tie)
claim 2 → B   (A now 1 live, B 0 → B is least-loaded)   ← B is NOT stuck behind A's 6
claim 3 → A   (A 1, B 1 → tie, A older)
claim 4 → B   (A 2, B 1 → B least-loaded)
```

Both of B's runs start within the first four claims — never forced to wait behind
all six of A's. Pure FIFO would have run `A,A,A,A` and starved B. This is pinned
by `runQueue.fairness.real.test.ts` against a real Postgres.

### Caps

- **Org cap** — `organizations.maxConcurrentRuns`. The tenant ceiling; bounds the
  whole org across all its projects.
- **Project cap** — `projects.maxConcurrentRuns`. Bounds one project so it can't
  consume the org's entire headroom. Set from the admin UI/API
  (`PATCH /projects/:id`). Null = uncapped (org cap + fair-share still apply).

Both are enforced in the same claim query, so they compose: a run needs BOTH its
org and its project to have headroom.

> **Reserved slots / guaranteed minimums** are **not** implemented. Fair-share
> ordering gives each active project *forward progress*, but not a hard "project
> B always keeps ≥2 slots even when idle" reservation. That's a future phase
> (see the roadmap below). Today: least-loaded-first + per-project caps.

---

## 2. Multi-agent scaling per project

Each run executes in its **own git worktree/sandbox** (`WorktreeSandbox`, or a
locked-down container under `LUMEY_SANDBOX_MODE=container`) — runs never share a
working tree, so 4–5 agents on one project don't stomp on each other's edits.

Within a single run, the lead agent can fan out to **sub-agents** via the
`delegate` tool (hub-and-spoke). This is bounded on every axis so fanout can't
explode:

- **Depth-1** — sub-agents get no `delegate` tool. No recursion, ever.
- **No finalize tools** — only the lead opens a PR / requests review.
- **Total cap** — `LUMEY_DELEGATE_MAX_TOTAL` (default 16) cumulative sub-agents
  per run. Past it, `delegate` returns a refusal *as data* — the lead keeps
  working and does the rest itself; it never crashes.
- **Concurrency cap** — `LUMEY_DELEGATE_MAX_CONCURRENT` (default 3) simultaneous
  sub-agents; a batched burst waits for a slot instead of launching an unbounded
  number of loops at once.
- **Budget** — each sub-agent runs on a small step/token budget from the agent's
  policy (`subAgentMaxSteps` / `subAgentMaxTokens`).

---

## 3. Provider-aware routing & isolation

Different projects can prefer different backends, and two sources can be live at
once (e.g. a self-hosted vLLM box for Project A, a frontier API for Project B).

Routing is resolved per run by `resolveRoute` (`routingPolicy.ts`). An org
declares **route policies**; the first enabled policy whose `matchRules` all
match wins. Rules (all optional, AND-ed):

- `projectId` · `agentId` · `taskType` · `priority` · `labels` (matches on ANY
  overlap; risk/privacy tiers ride here by convention, e.g. `risk:high`).

A policy lists `orderedTargets` (`LOCAL` / `SELF_HOSTED` / `FRONTIER`, each with
an optional model override), tried in order. No policy matches → the pre-existing
default (agent's preferred model, else sovereign-first).

### Strict routing (no silent fallback)

By default, if a policy's chosen tier is unreachable or over budget, routing can
fall through to another configured tier. For a project that must **never** leave
its declared provider (compliance, data boundary), set `fallbackRules.strict:
true` on the policy:

- Falling through the policy's **own** `orderedTargets` is still allowed — the
  operator declared them, so it's explicit.
- But the run will **not** silently drop to default routing or a different
  provider. If none of the declared targets is usable, the run **fails loudly**
  (`RouteStrictError`) instead of quietly switching backends.

The existing health-probe fallback (`LUMEY_MODEL_FALLBACK`) and the frontier
budget→sovereign fallback remain available — they are **configurable, not
mandatory**, and strict mode opts a policy out of them.

### Two projects, two backends — worked config

```jsonc
// Project A → self-hosted only, strict (never touches a frontier API)
POST /api/v1/gateway/route-policies
{
  "name": "project-a-selfhosted",
  "matchRules": { "projectId": "<A>" },
  "orderedTargets": [{ "kind": "SELF_HOSTED" }],
  "fallbackRules": { "strict": true }
}

// Project B → frontier preferred, may fall back to local if the API is down
POST /api/v1/gateway/route-policies
{
  "name": "project-b-frontier",
  "matchRules": { "projectId": "<B>" },
  "orderedTargets": [{ "kind": "FRONTIER" }, { "kind": "LOCAL" }],
  "fallbackRules": { "onUnreachable": "next-target" }
}
```

Both backends are configured once (env `LUMEY_SELFHOSTED_*` / `LUMEY_FRONTIER_*`,
or per-org via the Gateway UI). Every route decision is recorded with its explain
trail in the flight recorder (`ModelRequestLog`).

### Next-gen models

The model seam is **OpenAI-compatible** and vendor-neutral (`ModelClient` names
no vendor). Adding a new self-hosted or API model is **config, not code**: point a
tier's URL + model id at it. A genuinely non-compatible API would need a small
adapter behind the same `ModelClient` interface — the runtime above never
changes. No adapter layer is pre-built (avoiding speculative generality); the
seam is where one slots in.

---

## 4. Provider governance — capacity, backpressure, circuit breaker

The run queue caps *runs*, but many runs can target the *same* provider. The
**provider governor** (`providerGovernor.ts`) sits in front of every model call,
keyed by provider **kind**:

- **Concurrency limit** — at most `maxConcurrent` in-flight requests per kind.
  Above it, a call **waits** for a slot (smoothing a burst instead of stampeding
  the backend).
- **Backpressure / admission control** — the wait queue is bounded
  (`LUMEY_PROVIDER_MAX_QUEUE`). Full → the call is refused **immediately** with
  `ProviderOverloadedError` rather than piling up unbounded latency.
- **Circuit breaker** — after `LUMEY_PROVIDER_BREAKER_THRESHOLD` consecutive
  failures the circuit **opens**: calls fail fast with `ProviderUnavailableError`
  for `LUMEY_PROVIDER_BREAKER_COOLDOWN_MS`, giving a sick backend room to
  recover. Then it half-opens (one trial); success closes it, failure re-opens.

A refused/broken admission surfaces to the loop like any model error — the run
records it and ends/pauses, rather than dragging the whole fleet down. That's the
graceful-degradation contract.

The limits and the breaker are kept per server, so one unreachable server does
not block another organization's. An Ollama server gets a limit even when none is
set: `OLLAMA_NUM_PARALLEL`, or 1. A cancelled run leaves the queue at once.

**Config:** `LUMEY_<KIND>_MAX_CONCURRENT` (per kind) or
`LUMEY_PROVIDER_MAX_CONCURRENT` (global). A per-org value set from the Gateway UI
(`model_provider_configs.maxConcurrentRequests`) overlays onto the per-kind key.

> **Scope:** the governor is **in-process, per replica** — it protects each
> backend from *this* process's fan-out, which is where the stampede originates.
> A cluster-wide shared limiter (token bucket in Postgres/Redis) is a future
> phase. With the default single-replica deployment, per-replica === global.

---

## 5. Observability

Operators answer the live-contention questions two ways:

**API** — `GET /api/v1/observability/concurrency` returns a snapshot scoped to
what the caller may see:
- per project: `active`, `queued`, `maxConcurrentRuns`, `atProjectCap`
- org rollup: `active`, `queued`, cap, `atOrgCap`
- providers: `inflight`, `queued`, `maxConcurrent`, `circuit`, `saturated`

**Prometheus** (`/metrics`) — provider kind is a closed enum, so it's a safe
label; project id is unbounded and is intentionally NOT a metric label (it's in
the API snapshot instead):
- `lumey_provider_inflight_requests{provider_kind}`
- `lumey_provider_admission_blocks_total{provider_kind,reason}` — `at_capacity` | `circuit_open`
- `lumey_provider_circuit_open{provider_kind}` — 1 open / 0 closed
- plus the existing `lumey_run_*`, `lumey_gateway_route_decisions_total`,
  `lumey_gateway_fallbacks_total`, `lumey_budget_blocks_total`.

---

## 6. Admin controls

| Control | Surface |
|---|---|
| Per-project run cap | `PATCH /api/v1/projects/:id` → `maxConcurrentRuns` |
| Org run cap | `PATCH /api/v1/organizations/:id` → `maxConcurrentRuns` |
| Provider concurrency cap | `PUT /api/v1/gateway/providers/:kind` → `maxConcurrentRequests` |
| Requests and tokens a minute, for a project, team, person or agent | `PUT /api/v1/gateway/limits`, see [limits](MODEL-ROUTING.md#limits-and-usage) |
| Strict / no-fallback routing | route policy `fallbackRules.strict` |
| Fallback (opt-in) | `fallbackRules.onUnreachable`, `LUMEY_MODEL_FALLBACK` |

---

## Implemented vs. future

**Implemented (this phase):**
- Per-org + per-project run caps, enforced in the claim query.
- Deterministic least-loaded-first fair-share ordering (anti-starvation).
- Per-provider concurrency limit, bounded admission queue, circuit breaker.
- Strict routing mode; existing fallbacks preserved as configurable.
- Per-run delegate fanout caps (total + concurrency).
- Concurrency snapshot API + provider-pressure Prometheus metrics.
- Behavioural tests against real Postgres (fairness, caps, throughput,
  snapshot) + unit tests (governor, strict routing, delegate bounds).

**Future phases (explicitly not done yet):**
- **Reserved slots / guaranteed per-project minimums** — today fair-share gives
  forward progress, not a hard reservation.
- **Cluster-wide provider limiter** — the governor is per-replica; a shared
  token bucket would coordinate across replicas.
- **Weighted fair-share** — all projects are equal under least-loaded-first;
  no per-project weight/priority tier yet.
- **Per-destination network egress allowlist** for the container sandbox.
- **Adaptive provider limits** — caps are static config, not auto-tuned from
  observed latency/error rate.

Each of these is designed, scoped, and effort-estimated (with the condition that
should *trigger* its build) in the
Scale & isolation roadmap — planned
work, not an open-ended wish list.
