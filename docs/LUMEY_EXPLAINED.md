<div align="center">

# ✦ Lumey, Explained ✦

### *The enterprise platform where AI agents and humans deliver software together*

**Lumey by Exargen**

`sovereign-first` · `human-in-the-loop` · `runtime-enforced trust` · `self-hostable`

![runtime](https://img.shields.io/badge/agent%20runtime-in--house-6366f1?style=flat-square)
![models](https://img.shields.io/badge/models-local%20%C2%B7%20self--hosted%20%C2%B7%20frontier-10b981?style=flat-square)
![data](https://img.shields.io/badge/data%20model-55%20tables-38bdf8?style=flat-square)
![tests](https://img.shields.io/badge/backend%20tests-~1%2C534%20green-22c55e?style=flat-square)
![stack](https://img.shields.io/badge/stack-TS%20%C2%B7%20Express%20%C2%B7%20Prisma%20%C2%B7%20React-f59e0b?style=flat-square)

</div>

> A complete, plain-English-yet-technical tour of what we built: how it works, why
> it's shaped the way it is, and where every piece lives. Read top to bottom for the
> full picture, or jump to a section. **Every diagram below renders live on GitHub.**

**Version of record:** this document describes the platform as of the trust-program
completion (autonomy → intake, plus live streaming) and the post-ship security
audit. Backend test suite: ~1,534 green.

---

## Table of contents

1. [What Lumey is (in one minute)](#1-what-lumey-is-in-one-minute)
2. [The core idea: one board, humans and agents together](#2-the-core-idea-one-board-humans-and-agents-together)
3. [System architecture at a glance](#3-system-architecture-at-a-glance)
4. [The technology stack](#4-the-technology-stack)
5. [The data model (the nouns of the system)](#5-the-data-model-the-nouns-of-the-system)
6. [The life of an agent run (the heart of the platform)](#6-the-life-of-an-agent-run-the-heart-of-the-platform)
7. [Inside the agent runtime](#7-inside-the-agent-runtime)
8. [The trust & governance spine](#8-the-trust--governance-spine)
9. [The twelve product capabilities](#9-the-twelve-product-capabilities)
10. [Multi-tenancy, identity, and security](#10-multi-tenancy-identity-and-security)
11. [The AI gateway and model routing](#11-the-ai-gateway-and-model-routing)
12. [Observability and governance receipts](#12-observability-and-governance-receipts)
13. [Deployment and operations](#13-deployment-and-operations)
14. [Testing philosophy](#14-testing-philosophy)
15. [Where everything lives (file map)](#15-where-everything-lives-file-map)
16. [Glossary](#16-glossary)

---

## 1. What Lumey is (in one minute)

**Lumey is an enterprise platform where AI agents and humans deliver software together on a shared work board.**

Think of a Jira/Linear-style project board — projects, tasks, a kanban, sprints,
reviews. Now make some of the "team members" AI agents that can actually pick up a
task, clone a repo, write and test code, open a pull request, and hand the work
back for review. Humans stay in control the whole time: they decide *how much* an
agent may do on any given task, they get pulled in exactly when a decision is
needed, and every action an agent takes is recorded and reversible.

The whole thing is built to be **sovereign and self-hostable**: it runs against
local or self-hosted models (Ollama, vLLM, any OpenAI-compatible endpoint) first,
and can *optionally* route to a frontier provider (Claude, etc.) when a deployment
chooses to. No agent framework lock-in — the agent loop, tools, sandbox, and
context engine are all in-house.

The product name is **Lumey by Exargen**.

---

## 2. The core idea: one board, humans and agents together

Most "AI coding" products bolt an assistant onto the side of a workflow. Lumey
inverts that: **agents are first-class teammates on the same board humans use.**

That single decision drives the entire design:

- A task can be **assigned to an agent** the same way it's assigned to a person.
- A task carries an **autonomy level** — the dial that says "how much can the agent
  do here without asking me?" — from *suggest only* to *fully unattended*.
- When an agent needs a human (a question, an approval, a review), that request
  shows up in a single prioritized **attention lane**, not buried in a log.
- Everything an agent produces is a real artifact — commits, a branch, a PR, a
  cryptographically-signed receipt of what happened — and can be **rolled back**.

The guiding principle throughout is **trust through control and transparency**: an
agent is never a black box you have to either fully trust or fully babysit. You set
the leash length per task, you see what it's doing live, and you can undo it.

---

## 3. System architecture at a glance

Lumey is a TypeScript monorepo with four workspaces. At runtime there are two
long-lived processes (an API server and, inside it, a background worker pool) plus a
Postgres database and whatever model endpoints you point it at.

```mermaid
flowchart TB
    subgraph BROWSER["🖥️  Browser — React SPA"]
        UI["Kanban · Dashboard / Chief-of-staff · Attention lane<br/>Fleet · Gateway · Crew · Observability · Governance<br/>Run drawer (live transcript)"]
    end

    subgraph API["⚙️  Express API Server &nbsp;·&nbsp; backend/src/index.ts"]
        MW["Middleware: auth (JWT) · org context · RBAC · rate-limit · validation"]
        RT["36 route groups → handlers → services (business logic)"]
        KERNEL["Kernel: capability modules by per-org entitlement<br/>comments · notifications · <b>agent-runtime</b>"]
        BUS(["Event bus (in-process)<br/>run.created / run.transitioned / run.step / run.assistant.delta"])

        subgraph RUNTIME["🤖  Agent Runtime — the in-house engine"]
            direction TB
            Q["Durable queue<br/>(claim / lease)"] --> W["Worker pool<br/>(heartbeat)"] --> AD["Native adapter"]
            AD --> LOOP["LoopController"]
            LOOP --- CE["ContextEngine"]
            LOOP --- MC["ModelClient"]
            LOOP --- TR["ToolRunner"]
            LOOP -->|"HITL · autonomy · skill · grader · handoff"| GATES{{"Gates & seams"}}
            TR --- SB["Sandbox<br/>(git worktree)"]
        end
    end

    DB[("PostgreSQL<br/>Prisma · 55 models")]
    MODELS["Model endpoints<br/>local / self-hosted / frontier<br/>via AI Gateway"]
    GIT["Git repos (GitHub)<br/>clone + per-run worktrees"]

    UI -- "REST /api/v1/*" --> MW
    BUS -- "SSE live stream" --> UI
    MW --> RT --> KERNEL --> RUNTIME
    RUNTIME --> BUS
    API --> DB
    MC --> MODELS
    SB --> GIT

    classDef store fill:#1e293b,stroke:#38bdf8,color:#e2e8f0;
    classDef ext fill:#312e2b,stroke:#f59e0b,color:#fde68a;
    class DB store;
    class MODELS,GIT ext;
```

**Two mental layers to hold:**

1. **The platform layer** — projects, tasks, boards, users, orgs, RBAC. This is a
   solid, conventional project-management backend. It has no idea what a model is.
2. **The agent-runtime layer** — everything that turns a task into a real,
   executing AI run. It's a self-contained module (`backend/src/modules/agent-runtime`)
   that plugs into the platform through a clean seam (the `RuntimeAdapter`
   interface). This separation is deliberate: the platform stays runtime-agnostic,
   and the runtime stays vendor-agnostic.

---

## 4. The technology stack

| Layer | Choice | Why it matters |
|---|---|---|
| **Language** | TypeScript everywhere | One language across API, runtime, and UI; shared types package keeps the wire contract honest. |
| **Backend** | Node.js + Express | Boring, battle-tested HTTP. All the interesting stuff is in services, not the framework. |
| **Database** | PostgreSQL via Prisma ORM | Strong relational model (55 tables), transactions, `FOR UPDATE SKIP LOCKED` for the job queue. |
| **Frontend** | React + Vite + Tailwind | Fast dev loop, utility-first styling with a semantic dual-theme token system (light/dark). |
| **State (FE)** | React Query + Zustand | Server state via React Query (cache + invalidation), UI state via Zustand stores. |
| **Validation** | Zod | Every request body is parsed + narrowed at the route boundary before a service sees it. |
| **Auth** | JWT + refresh tokens; OIDC SSO; SCIM | Session tokens carry the org claim; enterprise SSO + directory provisioning supported. |
| **Agent models** | OpenAI-compatible HTTP client | One client speaks to Ollama, vLLM, LiteLLM, OpenRouter, Anthropic-compatible gateways. |
| **Observability** | prom-client (Prometheus) + OpenTelemetry | `/metrics` endpoint + OTLP spans across the run lifecycle. |
| **Testing** | Vitest | ~125 test files; services tested against a Prisma mock, runtime tested against a mock model over a real sandbox. |

The monorepo workspaces:

- `backend/` — the API server + agent runtime.
- `frontend/` — the React SPA.
- `shared/` — types and enums shared across backend and frontend (the wire contract).
- `sdk/` — a thin client SDK.

---

## 5. The data model (the nouns of the system)

Fifty-five Prisma models. You don't need all of them, but a dozen tell the story.

### The platform nouns

- **Organization** — the outer tenant boundary. Everything hangs off an org:
  users, projects, entitlements (which capability modules are on), SSO config. Day
  one there's exactly one org, but every query is written against the boundary so
  multi-org is a clean flip, not a rewrite.
- **User** — a person *or an agent*. The `userType` field (`HUMAN` | `AGENT`)
  distinguishes them; agents are otherwise normal users with a role and RBAC.
- **Project → Task** — the work. A `Task` is the central object: title,
  description, acceptance criteria, status (`BACKLOG → TODO → IN_PROGRESS →
  IN_REVIEW → DONE`), priority (`P0–P3`), assignee, and — new in the trust
  program — an **autonomy mode**, a **driver** (accountable human), and a **skill**.
- **Sprint, Epic, Milestone, Comment, Decision** — the surrounding
  project-management furniture, all conventional.

### The agent-runtime nouns

- **AgentRun** — one execution of an agent against a task. This is the row that
  moves through the run lifecycle (see §6). It carries a status, the model used, a
  snapshot of the autonomy mode it was dispatched under, token usage, and a durable
  lease (for the job queue).
- **RunStep** — the human-readable trace: "read file", "edited src/app.ts", "ran
  tests", "requested review". This is what the timeline UI shows.
- **RunTranscript** — the *raw* model conversation (every message, tool call, and
  tool result). Distinct from the step trace; this is the ground truth a paused run
  resumes from.
- **RunClarificationRequest / RunApprovalRequest** — the two kinds of "the agent
  needs a human" checkpoints. Both park the run and appear in the attention lane.
- **RunHandoff** — the structured brief an agent leaves at review time
  (what-changed / unsure / needs / next-action). *(New.)*
- **RunCommit / RunPullRequest / RunCheck** — the delivery artifacts (the SDLC
  graph): what the run committed, the PR it opened, its CI checks.
- **RunReceipt / ReceiptSigningKey / ReceiptAttestation** — the cryptographic
  governance chain: a signed digest of what a run did, verifiable long after.
- **AgentPolicy / AgentPolicyVersion** — per-agent governance: tool allowlist,
  per-run token/step ceilings, kill-switch, sub-agent budgets — every change
  versioned.
- **AutonomyGrant** — the append-only audit trail of who set/changed a task's
  autonomy, from what to what, and when. *(New.)*
- **AgentSkill** — a reusable "crew" pack: a persona (system-prompt fragment), a
  tool subset, and a preferred model. *(New.)*
- **ModelProviderConfig / ModelRoutePolicy / ModelRequestLog** — the AI gateway:
  per-org encrypted provider connections, routing rules, and a flight recorder of
  every model request.

**How the core entities relate** (the runtime tables all hang off `AgentRun`):

```mermaid
erDiagram
    Organization ||--o{ User : "has"
    Organization ||--o{ Project : "owns"
    Project ||--o{ Task : "contains"
    User ||--o{ Task : "assigned / drives"
    Task ||--o{ AgentRun : "executed by"
    Task ||--o{ AutonomyGrant : "audit trail"
    Task }o--o| AgentSkill : "routed to"
    AgentSkill }o--|| Organization : "scoped to"

    AgentRun ||--o{ RunStep : "trace"
    AgentRun ||--o| RunTranscript : "raw conversation"
    AgentRun ||--o| RunHandoff : "reviewer brief"
    AgentRun ||--o{ RunClarificationRequest : "HITL question"
    AgentRun ||--o{ RunApprovalRequest : "HITL approval"
    AgentRun ||--o{ RunCommit : "committed"
    AgentRun ||--o| RunPullRequest : "opened"
    AgentRun ||--o| RunReceipt : "signed record"
    User ||--o| AgentPolicy : "governed by"
```

> **A note on the schema's shape:** the agent-runtime tables are all *additive* and
> hang off `AgentRun`. You could delete the entire agent-runtime module and the
> platform (projects/tasks/boards) would still run. That's the seam doing its job.

---

## 6. The life of an agent run (the heart of the platform)

This is the single most important flow to understand. Everything else is support
for it. Here's what happens from "start an agent on this task" to "here's a PR."

```mermaid
flowchart TD
    START(["👤 Human clicks 'Run with agent'<br/>(or a schedule / webhook triggers it)"]) --> SR

    SR["<b>startRun</b><br/>create AgentRun in QUEUED · snapshot the task's<br/>autonomy mode onto the run · publish run.created"] --> QUEUE

    QUEUE[["<b>Durable queue</b> (Postgres)<br/>not tied to the HTTP request —<br/>a crash loses nothing, a restart picks it up"]] --> WORKER

    WORKER["<b>Worker pool</b><br/>atomically CLAIM under a lease (FOR UPDATE SKIP LOCKED)<br/>heartbeat while running · per-org concurrency caps"] --> BUILD

    BUILD["<b>Native adapter builds the run's world</b><br/>• resolve agent POLICY (tools · budgets · model)<br/>• resolve task SKILL (persona · tool subset · model)<br/>• compute AUTONOMY GATE (which tools are allowed)<br/>• pick MODEL via AI gateway (local → self → frontier)<br/>• create git WORKTREE sandbox (clone · per-run branch)<br/>• assemble SYSTEM PROMPT + memory of past runs"] --> LOOP

    DONE["<b>On finish</b><br/>grade vs acceptance criteria (revise on fail) ·<br/>synthesize the HANDOFF PACKET · record learnings"]

    subgraph LOOP["🔁 &nbsp;LoopController — one turn at a time"]
        direction TB
        L1["1 · ContextEngine assembles a token-budgeted prompt"] --> L2
        L2["2 · Model completes → assistant text + tool calls<br/>(streamComplete also streams text live to the UI)"] --> L3
        L3{"3 · tool call?"}
        L3 -- "needs approval / ask_human" --> PARK[["⏸️ PARK the run<br/>durable checkpoint · wait for a human"]]
        L3 -- "allowed tool" --> L4["run it in the sandbox<br/>read / write / bash / tests / commit"]
        L3 -- "final answer" --> DONE
        L4 --> L5["record step · persist transcript"] --> L1
        PARK -.->|"human answers → resume"| L1
    end

    DONE --> REVIEW

    REVIEW{"👤 Human reviews<br/>reads handoff · inspects diff"}
    REVIEW -- "approve" --> MERGE(["✅ Merge the PR"])
    REVIEW -- "request changes" --> REENGAGE(["🔄 Run re-engages<br/>revises the same PR"])
    REENGAGE -.-> QUEUE

    classDef park fill:#3a2e12,stroke:#f59e0b,color:#fde68a;
    classDef good fill:#12321f,stroke:#10b981,color:#a7f3d0;
    class PARK park;
    class MERGE,DONE good;
```

**The run's status is a validated state machine** — the loop and the API can only
move a run through legal transitions, never resurrect a finished one:

```mermaid
stateDiagram-v2
    [*] --> QUEUED
    QUEUED --> RUNNING
    QUEUED --> FAILED: setup failed
    RUNNING --> AWAITING_INPUT: ask_human / approval
    RUNNING --> PAUSED: human suspend
    RUNNING --> AWAITING_REVIEW: work done
    RUNNING --> BLOCKED
    RUNNING --> SUCCEEDED
    RUNNING --> FAILED
    AWAITING_INPUT --> RUNNING: answered (in-process)
    AWAITING_INPUT --> QUEUED: answered (durable resume)
    PAUSED --> RUNNING: resume
    PAUSED --> QUEUED: durable resume
    AWAITING_REVIEW --> SUCCEEDED: approved
    AWAITING_REVIEW --> QUEUED: feedback re-engages
    AWAITING_REVIEW --> CANCELLED: rolled back
    RUNNING --> CANCELLED: stop
    SUCCEEDED --> [*]
    FAILED --> [*]
    CANCELLED --> [*]
```

**The properties that make this production-grade, not a demo:**

- **Durability.** A submitted run survives a process restart. The queue is in
  Postgres; the worker claims under a lease; boot recovery makes orphaned runs
  honest (fail the truly-dead, re-enqueue the resumable).
- **Backpressure.** At most `concurrency` runs execute at once; the rest wait.
  Per-org caps enforce fairness.
- **Pause/resume across a crash.** A run parked for a human (or paused) stores its
  full transcript. A *different* process can rehydrate it and continue exactly
  where it left off — including re-applying a human's answer to the parked call.
- **Human-in-the-loop is first-class, not a bolt-on.** `ask_human` and approval
  gates are loop primitives that park the run into a durable checkpoint.

---

## 7. Inside the agent runtime

The runtime is five collaborating components behind the `RuntimeAdapter` seam. The
`native` adapter is the real one; a `reference` adapter simulates a run with no
model at all (so demos and the platform work with zero configuration).

### 7.1 LoopController — the agentic loop + safety rails
`runtime/loop/loopController.ts`

The loop is the brain. Each turn: assemble context → ask the model → run its tool
calls → record → repeat. On top of the naive loop it layers every safety property:

- **Budgets** (the circuit breaker): max steps and max tokens per run; when hit, it
  stops cleanly and hands off to a human rather than looping forever.
- **No-progress detection**: if the model re-issues the identical tool call batch
  turn after turn, it's warned then stopped.
- **Finish-reason handling**: honors `length`/`stop`/`tool_calls`, nudges past
  truncated or empty replies a bounded number of times.
- **HITL seams**: `clarify`, `requiresApproval`/`approve`, and `pause` are injected
  dependencies. The loop parks the run and waits on an in-memory rendezvous; a
  human action across the HTTP API resolves it (or re-queues it durably if the
  process died).
- **Outcomes grading**: an optional model-backed grader checks the final result
  against the task's acceptance criteria and asks the loop to revise on failure.
- **Handoff + streaming**: optional dependencies to synthesize the handoff packet
  and to stream assistant text live (`onAssistantDelta`).

### 7.2 ContextEngine — token-efficient prompt assembly
`runtime/context/`

Turns the running conversation into a prompt that fits the model's real window. It
budgets tokens, compacts older turns via a summarizer when needed, and injects a
**memory preamble** — learnings recalled from past runs on the same project
(semantic recall when an embedding model is configured, recency otherwise). This is
why an agent doesn't relearn the same codebase every run.

### 7.3 ModelClient — inference over any OpenAI-compatible backend
`runtime/model/`

One HTTP client (`httpModelClient.ts`) speaks the OpenAI chat-completions dialect,
so it works with Ollama, vLLM, LiteLLM, OpenRouter, or an Anthropic-compatible
gateway. It handles deadlines, cancellation (aborting a run actually kills the
in-flight request), bounded retries, and both buffered (`complete`) and streaming
(`stream`) modes. `streamComplete()` wraps streaming to give the loop a *fully
buffered* result (so tool dispatch and budgets are unchanged) while emitting text
deltas live — with a safe fallback to buffered mode if a backend can't stream.

### 7.4 ToolRunner + Sandbox — the agent's guarded hands
`runtime/tools/` + `runtime/sandbox/`

The agent acts through a fixed toolset: `read_file`, `list_dir`, `grep`,
`write_file`, `edit_file`, `bash`, `run_tests`, `git_commit`, `open_pr`,
`ask_human`, and `delegate` (spawn a focused sub-agent). Every tool runs inside a
**WorktreeSandbox** — a real git worktree scoped to the run — with:

- process-group kill on timeout, bounded output capture, a command guardrail
  allowlist for `bash`;
- **durable WIP snapshots**: uncommitted edits are saved to a git ref at every park
  point, so a resumed run recovers its working tree;
- a per-run branch (`lumey/run-<id>`) for commits and a WIP ref
  (`refs/lumey-wip/<id>`) for uncommitted state — the exact refs the rollback
  feature later cleans up.

The worktree sandbox is the right boundary for **trusted** execution (path
containment + bounded, minimal-env, shell-free exec). For **untrusted** repos or
models, `LUMEY_SANDBOX_MODE=container` wraps it so every command runs in a
throwaway container (dropped caps, `--network none` by default, memory/pid caps,
read-only rootfs), **fail-closed** if the runtime is absent — same `Sandbox`
contract, stronger boundary. Full threat model per mode:
[`docs/security/SANDBOX.md`](security/SANDBOX.md).

### 7.5 The adapter — wiring it together
`adapters/native.ts`

The native adapter is where policy, skill, autonomy, model, sandbox, and loop are
composed for a single run. It's dependency-injected end to end, which is why the
whole thing is testable with a mock model over a real sandbox.

---

## 8. The trust & governance spine

This is what makes Lumey an *enterprise* agent platform rather than an autopilot.
The theme: **an agent's freedom is explicit, enforced, visible, and reversible.**

### Autonomy modes — the leash, enforced in the runtime

Every task has an **autonomy mode**, set by a human:

| Mode | What the agent may do |
|---|---|
| **Suggest** | Read-only. Analyze and propose; change nothing. The write tools aren't even *advertised* to the model. |
| **Draft** | Edit files and run tests in its sandbox, but **not** commit or open a PR. |
| **Execute with approval** | Full toolset, but outward actions (open a PR) hold for a human OK. *The safe default.* |
| **Execute** | Full autonomy, no gates. |

The crucial detail: this is enforced **in the runtime, not the UI**. A Suggest run
*literally cannot* write a file — the tool is filtered from its toolset and the
loop's `isToolAllowed` check refuses it even if the model hallucinates the call.
The mode is **snapshotted onto the run at dispatch**, so re-grading a task later
never retroactively loosens a run already in flight.

### The layered permission model

Three independent gates stack, and a tool call must clear **all** of them:

```mermaid
flowchart LR
    CALL["🛠️ Model wants to<br/>call a tool"] --> G1
    G1{"Agent Policy<br/>allowlist?<br/><i>operator-configured</i>"} -- no --> DENY
    G1 -- yes --> G2{"Skill tool<br/>subset?<br/><i>per-task specialist</i>"}
    G2 -- no --> DENY
    G2 -- yes --> G3{"Autonomy<br/>gate?<br/><i>per-task trust</i>"}
    G3 -- no --> DENY
    G3 -- "yes" --> G4{"Needs human<br/>approval?"}
    G4 -- yes --> APPROVE[["⏸️ Park for approval<br/>(with impact preview)"]]
    G4 -- no --> RUN(["✅ Run in sandbox"])
    APPROVE -- "human OK" --> RUN
    DENY(["🚫 Refused — the tool isn't even<br/>advertised to the model"])

    classDef bad fill:#3a1518,stroke:#ef4444,color:#fecaca;
    classDef good fill:#12321f,stroke:#10b981,color:#a7f3d0;
    class DENY bad;
    class RUN good;
```

Each gate can only ever *narrow*. A skill can't widen what the policy allows;
autonomy can't widen what either allows. When two constraints don't overlap, the
result is "no tools" — it **fails closed**.

**Human-in-the-loop, survivable across a crash.** When an agent needs a decision,
the run *parks* into a durable checkpoint — and a completely different process can
pick it back up:

```mermaid
sequenceDiagram
    participant A as Agent loop
    participant DB as Postgres (transcript + checkpoint)
    participant H as Human
    A->>A: model wants to open_pr (gated)
    A->>DB: persist transcript + create ApprovalRequest (with impact preview)
    A-->>A: PARK → run status AWAITING_INPUT, worker slot freed
    Note over A,DB: process could die here — nothing is lost
    H->>DB: approve / reject (from the attention lane)
    DB->>A: rehydrate loop from transcript + verdict
    A->>A: run the tool (approve) or refuse it (reject) and continue
```

### The other trust pieces

- **Skills** shape *how* an agent works a task (persona + tools + model) — a
  "Backend Fixer" vs a "Docs Writer" are different specialists, not one generic bot.
- **Handoff packet** — the agent's structured brief to its reviewer, synthesized
  from its own transcript.
- **Autonomy-grant audit** — an append-only "who let this agent off the leash, and
  when" trail.
- **Rollback** — one click discards a run's local work (its branch + WIP ref);
  remote PRs are deliberately left for a human to close on GitHub.
- **Impact preview** — before you approve an outward action, the approval carries a
  git diff summary of exactly what's about to be published.
- **Run receipts** — a signed, verifiable record of what each run did, with key
  rotation that never invalidates old receipts.

---

## 9. The twelve product capabilities

The trust program shipped as twelve coherent capabilities. Each went schema →
runtime/service → API → shared types → UI → tests, end to end.

```mermaid
mindmap
  root((Lumey trust program))
    Control the leash
      Autonomy Mode
      Reasoning strip + selector
      Autonomy-grant audit
    Shape the work
      Skill crew
      Dual ownership
      Context-fed intake
    Stay in the loop
      Attention lane
      Chief-of-staff digest
      Live streaming
    Trust but verify
      Handoff packet
      Impact preview
      Run rollback
```

| # | Capability | One-line what & why |
|---|---|---|
| 1 | **Autonomy Mode** | Runtime-enforced Suggest/Draft/Approve/Execute — the leash is real, not a label. |
| 2 | **Reasoning strip + selector** | The card shows what the agent is doing *now*; a dropdown sets the autonomy. |
| 3 | **Handoff packet** | The agent writes its reviewer a what-changed/unsure/needs/next-action brief. |
| 4 | **Dual ownership** | A human *driver* (accountable) + an *executor* (often an agent) per task. |
| 5 | **Skill crew** | Reusable skill packs (persona + tool subset + model) you route tasks to. |
| 6 | **Attention lane** | One prioritized queue of everything needing a human — questions, approvals, reviews — ordered by task priority, not just age. |
| 7 | **Autonomy-grant audit** | Append-only record of every autonomy change (who/from→to/when). |
| 8 | **Run rollback (undo)** | Discard a run's local work in one click; remote artifacts left for GitHub. |
| 9 | **Impact preview** | Approve on substance — see the diff before OK-ing an outward action. |
| 10 | **Chief-of-staff digest** | A board-level "walk in with coffee, know everything" briefing — model-written, deterministic fallback. |
| 11 | **Context-fed intake** | A secured front door so Slack/email/support tools can drop work into the backlog. |
| 12 | **Live streaming** | The agent's reply streams token-by-token into the run drawer, Claude-style. |

Each of these has a home in the UI: the **kanban card** (reasoning strip, autonomy
pill, skill badge, driver→executor pair), the **task detail** (autonomy selector,
driver, skill, autonomy history), the **run drawer** (handoff panel, live
transcript, rollback), the **attention lane** (`/agent-inbox`), the **Crew page**
(`/skills`), and the **dashboard** (chief-of-staff briefing).

---

## 10. Multi-tenancy, identity, and security

- **Tenancy.** The Organization is the boundary. Every user, project, run, and
  audit row is org-scoped. Even a `project.view_all` admin only ever sees their own
  org's data — enforced in the queries, not just the UI. `AgentRun` carries a
  denormalized `organizationId` so fleet/gateway/attention rollups scope by org
  without joins.
- **Authentication.** JWT access tokens (carrying the org claim) + refresh tokens.
  Enterprise **SSO via OIDC** (discovery, JWKS validation, JIT provisioning) and
  **SCIM** directory provisioning are supported.
- **Authorization.** Role-based (RBAC) with a permission matrix. Agents are gated
  by their `AgentPolicy` on top of RBAC. A recurring invariant: **an agent can't
  privilege itself** — e.g. an AGENT actor is refused if it tries to raise its own
  task's autonomy or reroute its own skill; a human must do it.
- **Secrets.** Model-provider API keys are sealed at rest with AES-256-GCM
  (`secretBox.ts`); they're never returned by any API. Setup-command env refs must
  be operator-blessed (`LUMEY_SETUP_*` prefix) so a project admin can't exfiltrate
  host secrets through a sandbox command.
- **The intake front door** is opt-in per deployment (a shared token; off unless
  set) and lands work in the backlog for triage — it widens the funnel, never agent
  autonomy.
- **Supply chain.** CodeQL, Dependabot, CODEOWNERS, and a signed release workflow
  with build provenance attestation.

---

## 11. The AI gateway and model routing

Lumey never hard-codes a model. The **AI Gateway** is the sovereign routing layer:

```mermaid
flowchart TD
    REQ["A run needs a model"] --> POL{"Route policy match?<br/>task type · priority · project<br/>agent · risk/privacy labels"}
    POL --> T1{"LOCAL tier<br/>configured & healthy?"}
    T1 -- yes --> USE1(["🟢 Ollama / vLLM<br/>on your box"])
    T1 -- "no / down" --> T2{"SELF_HOSTED<br/>configured & healthy?"}
    T2 -- yes --> USE2(["🟢 Self-hosted endpoint"])
    T2 -- "no / down" --> BUD{"FRONTIER within<br/>org budget?"}
    BUD -- yes --> USE3(["🟡 Frontier API<br/>Claude / etc."])
    BUD -- "over budget" --> FALL(["↩️ fall back to a<br/>sovereign tier"])

    USE1 --> LOG[["📼 Flight recorder<br/>provider · latency · tokens · cost ·<br/>the explainable routing decision"]]
    USE2 --> LOG
    USE3 --> LOG
    FALL --> LOG

    classDef sov fill:#12321f,stroke:#10b981,color:#a7f3d0;
    classDef fr fill:#3a2e12,stroke:#f59e0b,color:#fde68a;
    class USE1,USE2 sov;
    class USE3 fr;
```


- **Three tiers** in priority order: `LOCAL` (Ollama/vLLM on your box) → `SELF_HOSTED`
  → `FRONTIER` (an external API). A deployment picks what it configures; the default
  posture is sovereign-first.
- **Provider connections** are per-org, DB-backed, with encrypted keys, configurable
  from the UI (`/gateway`) — or via env vars as a deployment-wide fallback.
- **Route policies** (`ModelRoutePolicy`) match on task type, priority, project,
  agent, or labels (risk/privacy tiers) to decide which model handles a request —
  with an *explainable* decision recorded on every request.
- **A flight recorder** (`ModelRequestLog`) logs every model call: provider, model,
  latency, tokens, estimated cost, and the routing decision (including fallback
  edges). This powers the cost/latency charts.
- **Budgets** cap frontier spend per org per month; over budget, requests fall back
  to sovereign tiers. Mid-run, a throttled re-check stops a run *before* it spends
  past its ceiling.

The point: a regulated or air-gapped customer can run entirely on local models, and
a cost-conscious one can cap frontier usage — both without code changes.

---

## 12. Observability and governance receipts

- **Metrics.** A Prometheus `/metrics` endpoint exposes run counts by state, queue
  wait, durations, token usage, gateway route decisions, fallbacks, and budget
  blocks. An **Observability page** renders success rate, median/p95 duration,
  queue wait, spend, and per-model health.
- **Tracing.** OpenTelemetry spans wrap the run lifecycle (`run.loop.turn`,
  `run.claim`, model requests, HITL, PR-open), so a trace shows a run end to end.
- **Receipts.** When a run finishes it can be issued a **signed receipt** — a
  digest of the run's outcome, timing, usage, and work (commits/PR/checks) — signed
  with an HKDF-derived per-key-id (`kid`) key. Keys **rotate** without invalidating
  history (each receipt verifies via its own `kid`). Receipts can be **exported as
  portable attestations** for an external auditor.

Together these answer the three questions an enterprise asks about autonomous
agents: *What did it do? (trace) — How much did it cost? (metrics) — Can I prove it
later? (receipts).*

---

## 13. Deployment and operations

**Local development:**

```bash
# Prerequisites: Node, PostgreSQL running with a `lumey_dev` database.
# backend/.env holds DATABASE_URL, JWT secrets, and (optionally) model config.

cd backend && npm run dev        # API + worker pool on :3000
cd frontend && npm run dev       # SPA (Vite) — dev proxy to :3000

# Log in with the seeded admin (see backend/src/seed).
```

**Migrations gotcha (important for this repo):** an old migration doesn't replay
cleanly against Prisma's shadow database, so `prisma migrate dev` errors. The
established workflow is **hand-authored SQL applied directly** (`prisma db execute
--file <migration>`) then marked applied (`prisma migrate resolve --applied
<name>`), then `prisma generate`. Every migration in `backend/prisma/migrations`
follows this.

**After `prisma generate`, restart the backend** — and kill it with `pkill -9 -f
"src/index.ts"` (killing the `tsx watch` parent leaves an orphan serving stale code
on port 3000).

**Configuration flags** (all optional; sovereign-first defaults):

- `LUMEY_LOCAL_MODEL` / `LUMEY_SELFHOSTED_*` / `LUMEY_FRONTIER_*` — model tiers.
- `LUMEY_MODEL_FALLBACK=true` — allow health-probed fallback across tiers.
- `LUMEY_APPROVAL_TOOLS=open_pr` — which tools require human approval.
- `LUMEY_GITHUB_TOKEN` / GitHub App — repo access for real runs.
- `LUMEY_INTAKE_TOKEN` — enables the generic intake endpoint (off if unset).
- `LUMEY_STREAM_ASSISTANT=false` — disable live token streaming.

**Production** targets a standard PaaS (build → SBOM → signed release). The API
server and worker pool live in one process today; the queue is designed so a second
replica is a clean addition when needed.

---

## 14. Testing philosophy

- **Services** are unit-tested against a Prisma mock — fast, deterministic, no DB.
  Cross-tenant scoping, authz invariants, and edge cases are all covered here.
- **The runtime** is tested with a *scripted mock model* driving the **real**
  LoopController over a **real** WorktreeSandbox — so the loop's tool dispatch,
  budgets, park/resume, and streaming assembly are exercised against genuine git,
  without spending a token.
- **A hard rule:** unit tests mock the model factory. The dev `.env` may point at a
  real provider, and an unmocked test would make live, token-spending calls (we
  caught exactly this once — a digest test accidentally wrote a *real* briefing).
- **Live E2E** is done deliberately and sparingly (a real Claude-powered run through
  the whole stack), not in CI.

The suite is ~1,534 backend tests green; the frontend type-checks and
production-builds clean.

---

## 15. Where everything lives (file map)

```
lumey/
├── backend/
│   ├── prisma/schema.prisma          ← the 55-model data model (start here)
│   ├── prisma/migrations/            ← hand-authored SQL migrations
│   └── src/
│       ├── index.ts                  ← server bootstrap + route mounting + kernel
│       ├── routes/  (36 groups)      ← thin HTTP layer
│       ├── handlers/                 ← request/response glue
│       ├── services/                 ← THE BUSINESS LOGIC
│       │   ├── task.service.ts         · tasks: create/update/move + autonomy/driver/skill
│       │   ├── agentRun.service.ts     · run lifecycle (create/transition/steps)
│       │   ├── agentSkill.service.ts   · the crew (skill CRUD + resolve)      [new]
│       │   ├── runInbox.service.ts     · the attention lane                    [new]
│       │   ├── runHandoff.service.ts   · the handoff packet                    [new]
│       │   ├── runRollback.service.ts  · undo a run's local work              [new]
│       │   ├── autonomyGrant.service.ts· the autonomy audit trail             [new]
│       │   ├── digest.service.ts       · the chief-of-staff briefing          [new]
│       │   ├── intake.service.ts       · the generic work front door          [new]
│       │   ├── observability.service.ts· runtime KPIs
│       │   └── … (auth, org, sso, gateway, receipts, policy …)
│       ├── modules/agent-runtime/    ← THE AGENT ENGINE
│       │   ├── adapters/native.ts      · composes a real run
│       │   ├── runQueue.service.ts     · durable claim/lease queue
│       │   ├── runWorker.ts            · the worker pool
│       │   ├── runRefs.ts              · git ref naming (branch + WIP)
│       │   └── runtime/
│       │       ├── loop/loopController.ts   · the agentic loop + safety rails
│       │       ├── autonomy.ts              · the autonomy gate                [new]
│       │       ├── context/                 · prompt assembly + memory
│       │       ├── model/                   · OpenAI-compatible client + streaming
│       │       ├── tools/                   · the agent's tools
│       │       └── sandbox/                 · git-worktree isolation
│       ├── kernel/                   ← capability-module registry + entitlements
│       └── observability/            ← metrics + tracing
├── frontend/src/
│   ├── pages/admin/                  ← Dashboard, Fleet, Gateway, Crew, Observability, Governance …
│   ├── components/
│   │   ├── tasks/UnifiedTaskCard.tsx     · the kanban card (reasoning strip, pills)
│   │   ├── tasks/TaskDetailModal.tsx     · autonomy/driver/skill selectors + history
│   │   └── kanban/RunDrawer.tsx          · handoff, live transcript, rollback
│   ├── api/ + hooks/                 ← typed API clients + React Query hooks
│   └── stores/                       ← Zustand UI state
├── shared/src/                       ← types + enums shared across BE/FE
└── docs/                             ← this file, the learning guide, module docs, ADRs
```

**Reading order if you're new:** `schema.prisma` → this document §6 →
`loopController.ts` → `adapters/native.ts` → `autonomy.ts` → one service
(`task.service.ts`) → one page (`RunDrawer.tsx`).

---

## 16. Glossary

- **Run** — one execution of an agent against a task (an `AgentRun` row).
- **Autonomy mode** — the per-task dial for how much an agent may do without a
  human (Suggest / Draft / Execute-with-approval / Execute).
- **Skill** — a reusable persona + tool subset + model an agent works a task with.
- **Driver / Executor** — the accountable human (driver) vs. who does the work
  (executor, often an agent).
- **Attention lane** — the single prioritized queue of everything needing a human.
- **Handoff packet** — the agent's structured brief to its reviewer.
- **HITL** — human-in-the-loop: clarifications, approvals, and pauses that park a
  run for a human.
- **Park** — a run pausing itself into a durable checkpoint to wait for a human.
- **Worktree sandbox** — the isolated git worktree a run does its work in.
- **The gate** — the layered check (policy ∩ skill ∩ autonomy) every tool call
  clears.
- **Receipt** — a signed, verifiable record of what a run did.
- **Native vs. reference adapter** — the real model-driven runtime vs. the
  no-model simulator.
- **Sovereign-first** — local/self-hosted models by default; frontier only if a
  deployment opts in.

---

*This document is a living overview. The code comments are intentionally thorough —
when in doubt, the file's own header comment is the most current source of truth.*
