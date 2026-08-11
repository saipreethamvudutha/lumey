# Scale & isolation roadmap

The concurrency/governance layer and the sandbox both ship with capabilities
that are **production-grade for a single-node deployment with vetted repos and
models**, and both openly name what they don't do yet
([CONCURRENCY.md](../modules/CONCURRENCY.md) · [SANDBOX.md](../security/SANDBOX.md)).
This document turns that "future work" from a bullet list into a **plan** — so a
buyer or security reviewer can see that each gap is understood, designed, and
scoped, not merely deferred.

Nothing here is implemented yet. Each item states its **trigger** (the condition
that should make us build it) so we don't build distributed-systems machinery
before a deployment actually needs it. Effort is a rough order of magnitude for a
senior engineer, assuming the existing patterns are reused.

## At a glance

| # | Item | Area | Effort | Needs infra? | Trigger |
|---|---|---|---|---|---|
| 1 | Reserved per-project slots | Scale | **S–M** (~2–4 d) | No | A tenant needs a *guaranteed* floor, not just fairness |
| 2 | Weighted fair-share | Scale | **S–M** (~2–4 d) | No | Projects need priority tiers (e.g. prod > experiments) |
| 3 | Live Docker-daemon validation | Isolation | **S** (~1–2 d) | CI Docker (already present) | Before selling container mode as verified |
| 4 | Cluster-wide provider limiter | Scale | **L** (~1–2 wk) | Postgres (have) or Redis | Running >1 backend replica in prod |
| 5 | Adaptive provider limits | Scale | **M–L** (~1 wk) | No (uses existing metrics) | Providers with variable/opaque capacity |
| 6 | Per-destination egress allowlist | Isolation | **L** (~1–2 wk) | Egress proxy / firewall | Untrusted code that needs *some* egress |
| 7 | Stronger runtime isolation (microVM/gVisor) | Isolation | **L–XL** (deploy-specific) | gVisor/Kata/Firecracker host | Multi-tenant untrusted code at scale |

**Recommended sequence:** 3 → 1 → 2 → 4 → 5 for scale-out readiness; 3 → 6 → 7
for the untrusted-execution track. Item 3 is cheap and unblocks the security
story, so it leads both.

---

## Scale & fairness

The scheduler today (see [CONCURRENCY.md](../modules/CONCURRENCY.md)) enforces
org + per-project run caps in the claim SQL and orders **least-loaded-project
first** — deterministic anti-starvation. The provider governor
(`providerGovernor.ts`) caps in-flight requests per provider kind **in-process**.

### 1. Reserved per-project slots (guaranteed minimums)

- **Why it matters.** Fair-share gives every active project *forward progress*,
  but not a *contract*. A tenant paying for guaranteed throughput wants "Project
  A always has ≥N slots," even when the org is at its cap and other projects are
  flooding the queue.
- **Current state.** `Project.maxConcurrentRuns` is a *ceiling*; there is no
  *floor*. Claim ordering is `least-loaded-project, priority DESC, createdAt ASC`
  (`runQueue.service.ts`).
- **Design sketch.** Add `Project.reservedRuns Int?`. In the claim query, split
  org headroom into a *reserved pool* (sum of each project's `reservedRuns`) and
  a *shared pool*. A project below its reservation may always claim from the
  reserved pool; the shared pool keeps today's least-loaded-first rule. This is a
  WHERE/ORDER-BY extension over the existing `live_by_project` CTE — no new
  moving parts.
- **Infra / deps.** None. Additive migration + claim-query change.
- **Risk.** Medium — the claim SQL is the fairness heart and is behaviourally
  tested; a mis-set reservation could over-subscribe the org cap (guard:
  `Σ reservedRuns ≤ org cap`, validated on write).
- **Effort.** S–M (~2–4 d incl. real-DB tests for "reserved project still
  advances under a flood" + "reservations never exceed org cap").
- **Trigger.** First tenant/SLA that needs a guarantee rather than fairness.

### 2. Weighted fair-share

- **Why it matters.** Today all projects are equal under least-loaded-first. An
  operator may want prod projects to win contention over throwaway experiments.
- **Current state.** No per-project weight; equal treatment by design.
- **Design sketch.** Add `Project.shareWeight Int @default(1)`. Change the claim
  ordering key from raw `live count` to **`live / shareWeight`** (normalized
  load), so a weight-3 project is allowed 3× the live runs before it's
  considered "as loaded" as a weight-1 peer. Purely an ORDER-BY change.
- **Infra / deps.** None. Composes cleanly with item 1 (reserved = hard floor;
  weight = soft bias).
- **Risk.** Low–medium — ordering only; caps still bind.
- **Effort.** S–M (~2–4 d with fairness tests across weights).
- **Trigger.** Mixed-criticality projects sharing one org's capacity.

### 4. Cluster-wide provider limiter

- **Why it matters.** The governor is **per-replica** (documented honestly in
  [ARCHITECTURE_STATUS.md](../ARCHITECTURE_STATUS.md)). Run two backends and a
  provider's effective concurrency is `limit × replicas` — a self-hosted vLLM box
  or a rate-limited frontier key can still be overrun. This is *the* blocker for
  scale-**out** (vs scale-up).
- **Current state.** `ProviderGovernor` holds counts in a per-process `Map`
  (`providerGovernor.ts`). Correct on one node.
- **Design sketch.** A shared semaphore keyed by `(orgId, providerKind)`,
  reusing the **lease pattern already proven** by the run queue
  (`FOR UPDATE SKIP LOCKED` + heartbeat + reclaim):
  - Postgres option: a `provider_slots` table (one row per held slot, with
    `leaseExpiresAt`); acquire = insert-if-under-limit in a transaction, release
    = delete, reclaim = boot/GC sweep of expired leases. No new infrastructure.
  - Redis option: `INCR`/`DECR` with a TTL'd token set — lower latency, adds a
    Redis dependency.
  The in-process governor stays as an L1 cache in front of the shared L2 to keep
  the hot path fast; the shared store is the source of truth.
- **Infra / deps.** Postgres (already required) *or* Redis (new). Prefer Postgres
  first to avoid a new dependency.
- **Risk.** High — it's on every model request's hot path and must be crash-safe
  (a replica dying must not leak slots forever → lease expiry) and deadlock-free.
- **Effort.** L (~1–2 wk incl. cross-process real-DB tests: N replicas never
  exceed the shared limit; a dead replica's slots reclaim).
- **Trigger.** The day a deployment runs more than one backend replica in prod.

### 5. Adaptive provider limits

- **Why it matters.** Caps are static config. A provider's real capacity varies
  (frontier rate limits shift; a shared GPU box slows under load). A fixed cap is
  either too conservative (wasted throughput) or too aggressive (429s/timeouts).
- **Current state.** `governorConfigFromEnv` reads a fixed `maxConcurrent`.
- **Design sketch.** An **AIMD** controller (additive-increase /
  multiplicative-decrease, like TCP congestion control): on a window of clean
  successes, raise the effective limit by 1; on a timeout / 429 / breaker trip,
  halve it — bounded by a configured floor/ceiling. Feedback comes from the
  metrics the governor *already* records
  (`lumey_model_request_duration_seconds`, admission blocks, circuit state).
- **Infra / deps.** None — reuses existing observability.
- **Risk.** Medium — a bad control loop oscillates; needs damping + hysteresis
  and a hard ceiling so it never exceeds a provider's contract.
- **Effort.** M–L (~1 wk incl. a simulated-load test harness).
- **Trigger.** Providers whose capacity is variable or not known up front; pairs
  naturally with item 4 (adapt the *shared* limit).

---

## Untrusted-execution isolation

The default `WorktreeSandbox` is the right boundary for **trusted** execution
(vetted repo + model). `LUMEY_SANDBOX_MODE=container` runs each command in a
locked-down throwaway container (dropped caps, `--network none`, memory/pid caps,
read-only rootfs), **fail-closed** if the runtime is absent
([SANDBOX.md](../security/SANDBOX.md)). Its command construction, config parsing,
and fail-closed probe are unit-tested; the gaps below harden the *untrusted* path.

### 3. Live Docker-daemon validation in CI — ✅ DONE (2026-08-11)

> Closed by the `sandbox-isolation` job in `ci.yml` (Hardening Programme
> Phase 4). All four contract points below are asserted against a live daemon
> on every PR: egress blocked, no backend env in the container (planted canary),
> writes outside the workspace refused, normal commands correct. The scripts
> were rewritten first — `isolation-check.ts` exited 0 regardless of outcome and
> probed a hardcoded developer path that does not exist on a runner, so wiring
> it in unchanged would have produced a green check that tested nothing.


- **Why it matters.** Container mode's *arguments* are unit-tested, but "the
  isolation actually holds against a real daemon" is validated per-deployment,
  not in CI. Before selling container mode as **verified**, CI should prove it.
- **Current state.** `containerSandbox.test.ts` tests `buildDockerRunArgs` +
  fail-closed probe with a fake sandbox; no real `docker run`.
- **Design sketch.** A `*.docker.test.ts` suite (gated on a `docker version`
  probe, like the real-DB suite is gated on Postgres) that, against a live
  daemon, asserts the contract end-to-end: (a) `--network none` → an in-container
  `curl`/socket connect **fails**; (b) `printenv` shows **no** backend secret
  (DATABASE_URL, GitHub token, API keys); (c) the read-only rootfs **rejects** a
  write outside the workspace; (d) a normal command returns correct stdout/exit.
  CI already provisions Docker for the real-DB job, so the runner is free.
- **Infra / deps.** Docker in CI (already present) + a tiny base image.
- **Risk.** Low — additive test suite; no product change.
- **Effort.** S (~1–2 d).
- **Trigger.** Now-ish — it's the cheapest item and it's the one a security
  reviewer asks for first.

### 6. Per-destination egress allowlist

- **Why it matters.** Network policy is all-or-nothing today: `--network none`
  (safest) or a full network. Some untrusted runs legitimately need *some* egress
  (fetch a package index, call one API) without opening the whole internet — the
  classic exfiltration risk.
- **Current state.** `LUMEY_SANDBOX_NETWORK` is `none` / `bridge` / a named
  network. No per-destination rule.
- **Design sketch.** Real enforcement can't be a Docker flag; it needs a
  **network layer**. Two credible patterns:
  - **Egress proxy sidecar** — run the container on an internal-only network
    whose only route out is an allowlisting forward proxy (e.g. a tiny
    Squid/Envoy with a domain allowlist); set `HTTP(S)_PROXY` in the container.
    Anything not on the list is refused at the proxy.
  - **Firewall/DNS policy** — a per-run network namespace with iptables rules or
    a DNS allowlist. More host-coupled; less portable.
  Config becomes `LUMEY_SANDBOX_EGRESS_ALLOW=api.anthropic.com,registry.npmjs.org`.
- **Infra / deps.** An egress-proxy image + an internal docker network per run.
- **Risk.** High — a misconfigured proxy either blocks legit traffic or (worse)
  leaks; must fail-closed (deny by default).
- **Effort.** L (~1–2 wk incl. tests that an off-list host is refused and an
  on-list host succeeds).
- **Trigger.** Untrusted runs that need selective egress (vs the current
  all-or-nothing).

### 7. Stronger runtime isolation (microVM / gVisor / Kata)

- **Why it matters.** A hardened container shares the host kernel. For **fully
  multi-tenant untrusted code at scale**, a kernel-isolation boundary
  (gVisor's user-space kernel, or a Firecracker/Kata microVM) closes
  container-escape / kernel-exploit classes a container can't.
- **Current state.** Container mode uses the Docker CLI. SANDBOX.md already notes
  a stronger runtime is "a drop-in via the same seam, but not yet first-class."
- **Design sketch.** The `Sandbox` seam already abstracts exec, so the change is
  mostly **operational**: run the container with `--runtime=runsc` (gVisor) or on
  a Kata/Firecracker runtime, plus a probe + fail-closed check that the hardened
  runtime is actually active (never silently fall back to `runc`). Small code
  delta; the weight is provisioning + validating the runtime per environment.
- **Infra / deps.** A host with gVisor/Kata/Firecracker installed (cloud-provider
  or self-managed). Environment-specific.
- **Risk.** Medium in code, high operationally (runtime compatibility, perf
  overhead, per-cloud provisioning).
- **Effort.** L–XL, and largely deployment-specific rather than a repo change.
- **Trigger.** A threat model that assumes hostile code + a shared host at scale.

---

## What this does *not* change about today

Everything currently claimed as production-grade stays so — see
[ARCHITECTURE_STATUS.md](../ARCHITECTURE_STATUS.md) for the honest per-subsystem
maturity map. This roadmap is the **scale-out and untrusted-multi-tenant**
frontier; a single-node deployment with vetted repos/models needs none of it to
run safely and fairly today.
