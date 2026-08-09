# What to build next — argued from evidence

[`FEATURE-BACKLOG.md`](FEATURE-BACKLOG.md) was written *before* the platform
existed and reasoned from intent. Most of it shipped. This document is the
opposite: written *after* watching real agent runs on real repos, and every item
here is argued from something we observed rather than something we assumed.

It is deliberately separate from the
[hardening programme](HARDENING-PROGRAMME.md). That is about making what exists
trustworthy. This is about what the product should become once it is.

> **Read the two together in order.** Shipping features onto an unmeasured
> runtime is how you get a product that demos well and cannot be sold twice.

---

## The evidence base

Five observations from putting an agent through real work. Each one implies a
theme below.

| # | What we saw | What it implies |
|---|---|---|
| 1 | **~29,000 input tokens to fix a one-line off-by-one.** Every run re-discovers the repo from zero: `list_dir`, `read_file`, `read_file`… | The agent has no durable model of the codebase. This is the single largest cost lever in the product. |
| 2 | **A human rejected work and nothing learned.** The grader caught `Error` where `RangeError` was specified; the correction died with the run. | The most valuable loop in an agentic product — human judgement → better next run — is not closed. |
| 3 | **Five undocumented discoveries were needed before one agent could run**: the agent wasn't a project member, dispatch needs acceptance criteria, a repo path must be configured, a model must be wired, container mode must be on. | First-run experience will lose most evaluators inside ten minutes. |
| 4 | **Best-of-N exists in the API and nowhere in the UI** (`attempts: 1..3`, independent worktrees, side-by-side by construction). | Built capability with no surface is invisible value. |
| 5 | **We had to build an eval harness to answer "is the agent any good?"** — and no buyer can answer it either. | The thing enterprises actually need to buy an agent platform is *proof*, and we now have the machinery to sell it. |

---

## The themes, by leverage

| # | Theme | Core bet | Effort | Sequence |
|---|---|---|---|---|
| A | **Codebase index** | Cost/latency per task drops sharply | L | After hardening Phase 1 (caching) — they compound |
| B | **Close the learning loop** | Review outcomes make the next run better | M | After A (needs somewhere to put knowledge) |
| C | **Agent quality as a product surface** | *Proof* is the enterprise differentiator | M | Any time — the machinery exists |
| D | **First-run experience** | Evaluators reach a working agent unaided | S–M | Before any external demo |
| E | **Human decision surfaces** | Approvals become substantive, not ceremonial | M | With C |
| F | **Scale the unit of work** | Agents take on work bigger than one task | L | Last — needs A–C to be safe |

---

## A · Codebase index — stop re-reading the repo every run

**Problem.** 29k input tokens went into a one-line fix, almost all of it
re-discovery. On a real repository that number grows with the codebase, not with
the task — which is exactly backwards. Cost scales with the wrong variable.

**Build.** A persistent, incrementally-updated index per project: file tree with
summaries, symbol → location map, dependency edges, and a "how this repo is laid
out" brief. Injected as context, refreshed on push rather than rebuilt per run.
`ContextEngine` is already the right seam — this becomes a source it draws from.

**Why it matters commercially.** It changes the unit economics. Cost per task
becomes roughly flat in repo size instead of linear, which is the difference
between "works on a toy" and "works on our monolith" — the first question any
serious buyer asks.

**Measured by:** tokens and cost per completed task on the Phase-0 eval baseline.
Compounds with prompt caching (hardening Phase 1): cache the stable index,
re-send only the task.

---

## B · Close the learning loop — review outcomes must teach

**Problem.** Today a run's knowledge dies with the run. A human rejects a PR, or
edits the agent's code before merging, and the next run makes the same mistake.
`agentMemory.service.ts` exists, but nothing feeds it from the one signal that is
unambiguously valuable: *what a human actually accepted*.

**Build.**
- **Rejection capture** — when a human rejects or requests changes, the reason
  becomes a durable project-scoped learning, not just a transcript line.
- **Diff-of-correction** — when a human edits agent code before merging, the
  delta between "what the agent wrote" and "what shipped" is the highest-signal
  training data in the system. Capture it.
- **Recall at dispatch** — surface relevant past corrections in the system
  prompt, scoped to the project and the kind of work.

**Why it matters.** This is the loop that makes an agent platform improve with
use rather than stay flat. It is also the thing a competitor cannot copy from a
screenshot — it accrues in *your* deployment, from *your* team's judgement.

**Honesty gate.** Hardening Phase 5 says: measure it, and if cross-run memory
doesn't move a real number, retire the claim rather than carry it. Same rule
applies here.

---

## C · Agent quality as a product surface

**Problem.** No buyer can currently answer "is this agent good enough to let
near our codebase?" — and neither could we, until we built the eval harness. The
honest maturity map earns trust; it doesn't yet *demonstrate* competence.

**Build.** Promote the eval from a script to a product capability:
- customers define acceptance cases against **their** repos, in the UI
- runs on a schedule and per model/policy change
- a **scorecard over time**: pass rate, cost per completed task, failure-mode mix
- gate on it — *"don't raise this agent's autonomy until it passes the suite"*

**Why this is the differentiator.** Every vendor claims their agent is good.
Almost none ship the instrument that would prove it, because the instrument can
also embarrass them. Shipping it — with the honesty conventions already in this
codebase, like `unpriced` never reading as `$0` — turns a maturity map into a
competitive weapon. It also makes autonomy escalation *evidence-based*, which is
precisely what a security review wants to hear.

**Sequence note.** Depends on nothing beyond what exists. Highest
differentiation-per-effort item here.

---

## D · First-run experience

**Problem.** Getting one agent to do one piece of work required five discoveries
that appear in no onboarding path. An evaluator hits an empty board, a hidden
"Run with agent" button, and no explanation of *why* it's hidden.

**Build.**
- **Setup checklist** on first login: model configured → agent provisioned →
  project has a repo → sandbox mode chosen. Each with a one-click fix.
- **Explain the gate, don't just hide the button.** The eligibility rule already
  produces a human-readable reason (*"Add at least one acceptance criterion…"*) —
  show it where the button would be.
- **A seeded demo project** that is genuinely runnable end to end with the
  reference adapter and zero configuration.
- **Model connectivity check in the setup flow** — `probeProvider` already
  exists; a wrong key should be caught in setup, not in a failed run.

**Why.** Time-to-first-successful-run is the metric that decides whether an
evaluation continues. Ours is currently measured in hours and inside knowledge.

---

## E · Human decision surfaces

**Problem.** Approving an outward action today means reading a model-written PR
body. That is a decision made on *narrative* rather than *substance* — and the
narrative is written by the party being reviewed.

**Build.**
- **Real diff review** in the approval gate — the change itself, not a summary
  of it. (Impact preview exists; this is making it the primary object.)
- **Best-of-N comparison** — surface the `attempts` capability that already
  exists: N independent attempts side by side with their self-grades, human
  picks. Latent value, needs only a UI.
- **Cost preview before dispatch** — "this task has historically cost ~$X" from
  eval + historical data. Answers the question a budget-holder asks first.
- **Failure-mode analytics** — *why* runs fail (step ceiling vs confidently
  wrong vs blocked), because those need different responses and today they look
  identical on the Fleet page.

---

## F · Scale the unit of work

**Problem.** An agent gets one task and one repo. Real work is bigger than that.

**Build (later, deliberately).**
- **Task decomposition** — an agent proposes a breakdown into subtasks and works
  them, with the human approving the *plan* rather than each step.
- **Multi-repo / monorepo awareness** — one project, several repos, or one repo
  with several packages.
- **Scheduled backlog work** — `agentScheduler.service.ts` exists; the product
  story of "the agent worked the backlog overnight, here's the morning
  briefing" is half-built and never told. The chief-of-staff digest is the
  natural surface.

**Why last.** Each multiplies the blast radius of a bad run. They should follow
A–C, not precede them.

---

## What we should explicitly *not* build next

- **More model providers.** The seam works; adding a fourth proves nothing that
  a differential test wouldn't prove cheaper.
- **Deeper multi-agent trees.** Depth-1 delegation is not yet load-bearing;
  going deeper multiplies failure modes we can't currently observe.
- **Horizontal scale.** [Deferred with a trigger](HARDENING-PROGRAMME.md#phase-6).
  Building distributed-systems machinery for load we don't have is how a small
  team stops shipping.
- **A rewrite.** The value is the schema, the governance spine, the seams and the
  tests — none language-bound, all discarded by a rewrite.

---

## The one-line strategy

> **Make each run cheaper (A), make the next run smarter (B), and make the whole
> thing provable (C).** D and E remove the friction that stops anyone seeing it.
> F is what you sell once the first three are true.
