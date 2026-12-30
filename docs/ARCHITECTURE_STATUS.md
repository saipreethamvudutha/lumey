# Architecture status — what's production-grade vs early-stage

Lumey is an **early-stage control plane for agentic software delivery**. Plenty
of it is solid and load-bearing; some of it is deliberately single-node or
first-cut. This page is the honest map so an operator (or an evaluator) knows
exactly what they're standing on before they lean. It is the counterweight to
the per-module docs, which describe how each piece *works* — this one rates how
far each piece can be *trusted*.

## Maturity legend

| Tier | Meaning |
|---|---|
| 🟢 **Production-grade** | Durable, tested (incl. real-DB/behavioral), safe to run under load on a single node. |
| 🟡 **Functional, single-node** | Works and is tested, but state or coordination lives **in one process** — correct on one replica, not yet cluster-wide. |
| 🟠 **Early-stage** | Works for the happy path; edges, scale, or hardening are known-incomplete. |
| ⚪ **Not built** | Named here so it isn't mistaken for present. Deferred until a real need. |

## The one caveat that colours everything

**Lumey today is a single control-plane process (plus Postgres).** The database
layer is genuinely multi-replica-safe — the run queue claims with
`FOR UPDATE SKIP LOCKED`, and org/project concurrency caps are enforced from
DB counts, so they hold across processes. But the **in-memory** coordinators —
the provider concurrency limiter + circuit breaker, and the worker pool — are
**per-process**. Run two replicas and each keeps its *own* provider limiter, so
a provider's effective concurrency is `limit × replicas`. Treat the current
build as **scale-up (one bigger node), not scale-out**, until the cluster-wide
limiter lands (see ⚪ below).

## Subsystem status

| Subsystem | Status | Honest notes |
|---|---|---|
| **Durable run queue** ([DURABLE-QUEUE](modules/DURABLE-QUEUE.md)) | 🟢 | Lease-based claim, `SKIP LOCKED`, boot recovery, crash-loop dead-lettering. Cross-process safe. Real-DB tested. |
| **Project/org fairness** ([CONCURRENCY](modules/CONCURRENCY.md)) | 🟢 | Caps + least-loaded-first ordering enforced in the claim SQL from DB state → correct across replicas. Behavioral real-DB tests. |
| **Provider governance** (limiter, admission, circuit breaker) | 🟡 | Concurrency cap, backpressure, and breaker are **in-process**. Correct on one node; per-replica, not cluster-wide. Unit-tested incl. breaker + stream-slot release. |
| **Model routing** ([MODEL-ROUTING](modules/MODEL-ROUTING.md)) | 🟢 | Sovereign-first tiers, match rules (project/agent/taskType/priority/labels), strict mode. Fallback is opt-in (`LUMEY_MODEL_FALLBACK`), not default. |
| **HITL resume** ([RUN-RESUME](modules/RUN-RESUME.md)) | 🟢 | PAUSED, clarification, and approval parks all survive restart with conversation + worktree (committed *and* uncommitted). One residual bound: multi-tool-call approval parks. |
| **Governance & receipts** ([GOVERNANCE](modules/GOVERNANCE.md)) | 🟢 | Tamper-evident receipts, rotatable signing keyring, policy versioning, attestation ledger. |
| **Sandbox — worktree (trusted)** ([SANDBOX](security/SANDBOX.md)) | 🟢 | Path containment, shell-free bounded exec, minimal env. The right boundary for vetted repos + models. |
| **Sandbox — container (untrusted)** | 🟠 | Opt-in `LUMEY_SANDBOX_MODE=container`, fail-closed. Docker-CLI based; command construction unit-tested, but a gVisor/Kata/microVM runtime and per-destination egress policy are not yet first-class. |
| **Observability** ([OBSERVABILITY](modules/OBSERVABILITY.md)) | 🟡 | Prometheus + OTLP + in-product KPIs + live concurrency snapshot. Summary percentiles are in-process nearest-rank (seam to swap for SQL `percentile_cont` at scale). |
| **Missions and teams** ([guide](AGENTS_GUIDE.md)) | 🟡 | A state machine in Postgres decides order, merges, tests, budgets and completion; tested with restarts, conflicts and exhausted budgets on a real database. Results depend on the model: small local models often end as Blocked on goals that span several files. |
| **Take over, hand back, line comments** ([guide](AGENTS_GUIDE.md#take-over-and-hand-back)) | 🟡 | Tested with real git worktrees and a real database. For missions, not for a single agent on a card. The browser editor is a plain text box. |
| **Alerts by email and Slack** ([ALERTS](modules/ALERTS.md)) | 🟠 | Tested against a mail server and a Slack made for the tests, not yet against Slack itself. |
| **Skills learned from corrections** | 🟠 | A draft is as good as the model that writes it, and nothing counts before a person approves it. |
| **Budgets and rate limits** ([limits](modules/MODEL-ROUTING.md#limits-and-usage)) | 🟢 | Counted in Postgres, correct across servers; tested under concurrent requests. Dollar budgets need a price for each hosted model. |
| **MCP client and server** ([guide](MCP.md)) | 🟡 | Official SDK, tested against real servers and a real client. Sign-in by header only, no OAuth. An address is checked before connecting, so a hostile DNS server could still change it in between. |
| **One-computer install** (`npm run setup`) | 🟠 | Tested on Windows 11 with Podman, and on Linux (Docker) in CI on every pull request. A weekly CI run is set up for macOS (own PostgreSQL), but it has not passed yet, so macOS counts as untested. |
| **Multi-agent delegation** | 🟠 | Hub-and-spoke `delegate`, depth-1, bounded fanout (concurrency + total caps). Deeper trees / cross-run agent graphs are not built. |
| **Cluster-wide provider limiter** | ⚪ | The fix for the single-node caveat above (shared limiter in Postgres/Redis). |
| **Reserved slots / weighted fair-share** | ⚪ | Today fairness is least-loaded-first (equal weight). Guaranteed per-project minimums / priority weights are deferred. |

The ⚪ scale + isolation items above (cluster-wide limiter, reserved slots /
weighted fair-share, and the sandbox hardening steps) are designed, scoped, and
effort-estimated with build triggers in the
Scale & isolation roadmap.

## How to read this

- Building on a 🟢 subsystem: fine, it's load-bearing.
- Building on a 🟡: fine on one node; if you're planning multi-replica, read the
  caveat first and treat the in-process limits as per-replica.
- Depending on a 🟠 for untrusted/adversarial input or scale: pair it with an
  infrastructure control (e.g. a microVM runtime under container mode) and
  validate for your threat model.
- Seeing a ⚪ referenced elsewhere as if it exists: that's a doc bug — file it.

Each row's linked module doc has the mechanism and its own tested-vs-future
notes; this page only rates confidence.
