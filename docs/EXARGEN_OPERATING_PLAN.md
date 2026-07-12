# Exargen operating plan — running 3–4 projects on Lumey

**Audience:** Exargen's internal team. **Deployment:** one backend node, one
Postgres, trusted repos + models, Claude (frontier) as the working model.
**Goal:** 3–4 projects moving smoothly through the kanban with agents — stable,
predictable, and legible to whoever is operating it. This is an *operating*
document: every control named here already exists in the product; there is
nothing to build before adopting it.

---

## 1. Executive summary

Lumey already has more concurrency machinery than 3–4 internal projects need:
an org-wide run cap, per-project caps, a least-loaded-first fair-share
scheduler, per-provider concurrency caps with a circuit breaker, bounded
sub-agent fanout, strict routing, and a live contention panel. The plan is to
**configure it conservatively, run everything through Claude, keep humans on
triage and review, and let the caps — not discipline — prevent chaos.**

Operating stance:
- **Workers are the real throughput ceiling** (4 to start). Caps sit above them
  as guardrails, not as the daily binding constraint.
- **2 concurrent runs per project** is the smoothness sweet spot: enough for
  parallel progress, few enough that a human can actually review the output.
- **Everything routes to FRONTIER (Claude).** No local/self-hosted tier until
  there's real hardware for it (validated: an 8 GB laptop can't drive the agent
  loop on a local model, and small models don't emit structured tool calls
  through Ollama's shim anyway).
- **Humans gate the edges:** what enters TODO (triage) and what leaves
  IN_REVIEW (the done-gate already blocks agents from marking DONE).

## 2. Recommended operating model

**Concurrency (single node).** Four workers execute runs; the org cap (6) is a
guardrail above them; per-project caps (2) guarantee no project monopolizes the
pool. With 3 projects × cap 2 = 6 live-run ceiling against 4 workers, the
fair-share scheduler interleaves least-loaded-first — a project that floods the
board still can't starve the others (this is behaviorally tested).

**Provider.** One shared Claude key is the scarce resource. Cap FRONTIER at 6
concurrent requests: 4 workers + headroom for sub-agents, low enough that a
burst never stampedes the API. The admission queue (100) absorbs spikes; the
circuit breaker (5 failures → 30 s cooldown) sheds load if Anthropic has a bad
moment instead of dragging every run down.

**Sub-agents.** Delegate fanout tightened to 2 concurrent / 8 total per run.
Sub-agents multiply provider pressure quietly (a parent + 2 delegates = 3
in-flight requests from one "run"); 2/8 keeps a single ambitious run from
consuming half the provider budget.

**Governance (who runs agents).** Use what exists:
- **Admin** adds/removes people on a project (Project members). Run
  start/pause/cancel/approve requires *membership in that project* plus task
  edit rights — so project membership **is** the "who may drive agents here"
  control.
- **Super Admin** sees everything regardless: Fleet console, Observability
  (incl. the live contention panel), Gateway, Governance (agent policies,
  receipts, keys), and every project.
- **Per-agent policy** (Governance page): keep the kill-switch handy; default
  token/step budgets stay on.
- **Autonomy:** default tasks to `EXECUTE_WITH_APPROVAL` — outward actions
  (opening a PR) wait for a human OK. Drop to `EXECUTE` only for repetitive,
  low-risk chores; use `DRAFT`/`SUGGEST` for anything exploratory.

## 3. Exact starting settings (Exargen defaults)

Backend `.env` (restart the backend after changing — `tsx watch` does not
reload env):

| Setting | Value | Why |
|---|---|---|
| `LUMEY_RUN_WORKERS` | **4** | Real execution ceiling. Runs are model-I/O-bound; 4 is light for one node. |
| `LUMEY_RUN_LEASE_MS` / `LUMEY_RUN_POLL_MS` | default (60000 / 1000) | No reason to touch. |
| `LUMEY_FRONTIER_MAX_CONCURRENT` | **6** | Workers + sub-agent headroom; protects the shared key. |
| `LUMEY_PROVIDER_MAX_QUEUE` | default (100) | Burst absorption. |
| `LUMEY_PROVIDER_BREAKER_THRESHOLD` / `_COOLDOWN_MS` | default (5 / 30000) | Fail fast when the provider is sick. |
| `LUMEY_DELEGATE_MAX_CONCURRENT` | **2** | One run can't stampede the provider. |
| `LUMEY_DELEGATE_MAX_TOTAL` | **8** | Bounded fanout per run. |
| `LUMEY_MODEL_FALLBACK` | unset (off) | Only one tier is configured; fallback has nowhere to go. |
| `LUMEY_SANDBOX_MODE` | unset (worktree) | Repos + models are trusted. Container mode is for untrusted code. |

In-product (admin UI):

| Setting | Where | Value |
|---|---|---|
| Org max concurrent runs | Organization page | **6** |
| Per-project max concurrent runs | Project → Edit | **2** (every project) |
| Monthly frontier budget | Gateway → route policies (budget) | **set one** — e.g. $50/mo to start; raise deliberately |
| Agent autonomy default | per task | `EXECUTE_WITH_APPROVAL` |
| Best-of-N attempts | run dialog | **1** (N>1 multiplies spend + review load) |

## 4. Kanban workflow policy

**Columns (unchanged):** `BACKLOG → TODO → IN_PROGRESS → IN_REVIEW → DONE`.
The state machine already enforces the edges that matter (no BACKLOG→DONE
skips; agents can never set DONE; Done requires all acceptance criteria
checked and an owner).

**"Ready for agent" =** a task in **TODO** with all of:
1. a description a stranger could act on (the agent is the stranger);
2. **acceptance criteria filled in** — this is the agent's definition of done
   *and* the done-gate's checklist, so an AC-less task wastes a run;
3. an assignee + driver (accountable human);
4. autonomy mode consciously chosen (default `EXECUTE_WITH_APPROVAL`).

If it doesn't meet that bar, it stays in BACKLOG. Triage (human, daily) is
what moves BACKLOG → TODO.

**How humans and agents share the board:**
- Humans own **BACKLOG and TODO** (triage, specification) and **IN_REVIEW →
  DONE** (review, the done-gate). Agents own the middle.
- Start agent runs from TODO; the run drives IN_PROGRESS and parks at
  AWAITING_REVIEW → the task's human reviews the handoff packet, PR, and
  receipt.
- **The Attention lane / HITL inbox is the human's queue** — clarifications,
  approvals, and reviews land there, priority-ordered. Working the inbox to
  zero daily is the single highest-leverage operator habit: a parked run holds
  no worker slot, but it holds a *project* slot in people's heads.
- **Chaos prevention is structural, not behavioral:** the per-project cap (2)
  means clicking "run" on ten tasks just queues eight — the board shows honest
  queue state, the scheduler interleaves fairly, nothing melts. Don't manage
  WIP by asking people to be careful; the caps do it.

## 5. Model routing policy

**Now (correct for today):** everything → **FRONTIER (Claude)**. No route
policies needed — the default (agent-policy / sovereign-first with only
frontier configured) already lands there. Do set a **monthly budget** on a
catch-all policy so spend has a ceiling; over-budget requests fail loudly
rather than silently billing.

**Not now:**
- **LOCAL** — validated dead-end on current hardware (8 GB can't hold a
  tool-calling-capable model; Qwen-coder via Ollama's /v1 shim returns tool
  calls as text). Revisit only with a real GPU box — that becomes
  **SELF_HOSTED** (vLLM), not LOCAL.
- **Strict routing** — it exists and is tested, but with one configured tier
  there is nothing to strictly pin against. Turn it on when a second backend
  appears (e.g. "Project X must stay on the self-hosted box").
- **Fallback** — leave off; there's no second tier to fall to.

## 6. Rollout plan: 3 → 4 projects

**Phase 1 — 3 projects (weeks 1–2):** settings above (workers 4, org 6,
project 2). Run daily triage + inbox-to-zero. Watch the Observability page's
**Live contention** panel and KPI row.

**Phase 2 — 4th project:** add the project, set its cap to 2, raise **org cap
6 → 8** and **workers 4 → 5**. Provider cap 6 → 8 *only if* the saturation
signal below says so. Everything else unchanged.

**Green signals (safe to raise concurrency):**
- Queue wait p95 **< ~60 s** over a week (Observability KPI);
- Live contention panel rarely shows a project **at cap** with work queued;
- provider row not **saturated**, breaker never opens;
- run success rate stable (≥ ~80–90% excluding cancels);
- HITL inbox actually reaching zero daily (humans keeping up — the real
  constraint at this scale is **review bandwidth, not compute**).

**Red signals (back off — halve project caps or drop workers by 1):**
- queued counts growing while projects sit at cap for hours;
- provider **saturated** badge persisting, breaker opening, or 429s in the
  gateway request log;
- success rate sliding (agents thrashing on underspecified tasks — fix triage,
  not concurrency);
- host under memory/CPU pressure;
- humans > 1 day behind on AWAITING_REVIEW (more agent throughput makes this
  *worse*, not better).

## 7. What we do NOT need to build yet

All of this exists as designed-and-scoped future work
([roadmap](planning/SCALE_AND_ISOLATION_ROADMAP.md)) and none of it is needed
for 3–4 trusted internal projects on one node:

- **Cluster-wide provider limiter** — single replica; the in-process governor
  is exactly correct here.
- **Reserved per-project slots / weighted fair-share** — equal caps + fair
  share is enough when all four projects are yours.
- **Adaptive provider limits** — static cap 6 is fine at this volume.
- **Container sandbox / egress allowlist / microVM** — trusted repos + models;
  worktree isolation is the designed boundary for this trust level.
- **Multi-node deployment, Redis, message buses** — nothing at this scale
  wants it.
- **SELF_HOSTED tier** — no GPU hardware; revisit when there is some.

**Honest single-node risks accepted:** a backend restart fails runs that were
mid-execution (parked/queued runs survive and resume — tested); Postgres is a
single point of failure (ordinary backups suffice); provider spend is bounded
only if the budget policy is actually set (so set it, §3).

## 8. Daily operator checklist (~5 minutes)

1. **Observability → Live contention:** any project **at cap** with a queue?
   (Expected occasionally; investigate if persistent all day.) Provider row
   **saturated** or circuit not `closed`? → back-off signals (§6).
2. **HITL / Attention inbox → zero:** answer clarifications, decide approvals,
   review AWAITING_REVIEW handoffs. This is the throughput lever. On the board
   itself, the **"Needs you"** filter chip (and the amber *Needs input / Needs
   review* card badges) collapses the board to exactly the runs parked on a
   person — the fastest way to clear the queue without leaving the board.
3. **Fleet:** any run RUNNING implausibly long, or FAILED overnight? Read its
   trace/receipt; cancel zombies.
4. **Gateway:** spend vs budget on pace? Any `error` outcomes or fallback
   edges in the request log?
5. **Board hygiene:** the **"Agent-ready"** chip shows what's dispatch-able now;
   a **Needs AC** badge flags a card sitting in Ready that an agent can't take
   (no acceptance criteria) — fix those first. Anything DONE-able stuck in
   IN_REVIEW?
6. Weekly, not daily: success-rate trend (30d), token/cost trend, and whether
   the green signals (§6) justify the next concurrency step.
