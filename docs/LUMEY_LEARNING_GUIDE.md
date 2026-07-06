# Lumey — The Complete Learning Guide

*How Lumey is built, module by module — with plain-English explanations, the "why" behind every library, and keywords you can look up. Written to be understandable whether you've never seen an agent framework or you're an engineer reviewing the architecture.*

> **What Lumey is, in one sentence:** an enterprise platform where **AI agents** do real software-delivery work — read a task, write code in an isolated workspace, run tests, open a pull request, and hand off to a human — under governance, budgets, and full audit, using **local, self-hosted, or frontier models** interchangeably.

---

## How to read this guide

Each section follows the same shape so you can skim or go deep:

- **The idea** — the concept in plain words.
- **Why it matters** — the problem it solves.
- **How Lumey does it** — the actual files, the design choices, and the trade-offs.
- **Keywords** — terms to search when you want to go deeper.

The **Curriculum** at the very end maps every topic to *Completed / Current / Next / Remaining* so you always know where you are.

A note on honesty: this guide marks what Lumey **has today** vs. what is **deliberately deferred**. An early-stage system that pretends to be a distributed fleet is worse than an honest early-stage system. Lumey is the latter.

---

## Part 0 — The big picture

Lumey is a **monorepo** (one repository, several packages that ship together) with four workspaces:

| Workspace | What it is | Core tech |
|---|---|---|
| `backend` | The API server + the agent runtime + all services | Node.js, Express, Prisma, PostgreSQL, TypeScript |
| `frontend` | The web app (board, dashboards, admin) | React, Vite, Tailwind, React Query, Zustand |
| `shared` | Types/enums/constants used by both | TypeScript |
| `sdk` | A typed client for the API | TypeScript |

**Keyword: monorepo** — one repo, multiple packages, shared tooling; the opposite of a "polyrepo" where each piece has its own repository. Managed here with **npm workspaces**.

> **A note on the diagrams:** every diagram in this guide is written in **Mermaid**, which GitHub (and most Markdown viewers) render as **colorful, interactive graphics**. If you're reading this as raw text, the fenced code blocks labelled *mermaid* are the diagrams — open the file on GitHub to see them drawn in color.

The mental model, top to bottom:

```mermaid
flowchart TD
    H(["👤 Human — browser"]) -->|HTTPS / JSON| FE["🖥️ Frontend<br/>React · Vite · React Query"]
    FE -->|REST API| API["⚙️ Backend API<br/>Express · Prisma"]

    API --> K["🧩 Kernel<br/>modules + event bus + entitlements"]
    API --> Q["📥 Durable Queue<br/>Postgres · leases"]
    API --> RT["🤖 Agent Runtime<br/>the loop that does the work"]
    API --> GW["🚦 AI Gateway<br/>routes · budgets · flight recorder"]
    API --> OBS["📊 Observability<br/>logs · metrics · traces · audit"]

    Q --> RT
    RT --> SB["📦 Sandbox<br/>isolated git worktree"]
    RT --> GW
    GW --> MODEL{{"🧠 Model<br/>local · self-hosted · frontier"}}
    SB -.runs commands.-> SB

    classDef human fill:#7c3aed,stroke:#5b21b6,color:#fff
    classDef front fill:#0ea5e9,stroke:#0369a1,color:#fff
    classDef core fill:#2563eb,stroke:#1e40af,color:#fff
    classDef work fill:#059669,stroke:#065f46,color:#fff
    classDef infra fill:#d97706,stroke:#92400e,color:#fff
    classDef model fill:#db2777,stroke:#9d174d,color:#fff
    class H human
    class FE front
    class API,K core
    class Q,RT,SB work
    class GW,OBS infra
    class MODEL model
```

Everything below is a zoom-in on one of these boxes.

---

# Part I — Foundational concepts

## 1. AI agent vs. plain chatbot

**The idea.** A **chatbot** takes text in and gives text out. One turn, one answer. It cannot *do* anything in the world — it has no hands.

An **AI agent** is a chatbot placed inside a **loop** and given **tools**. It can decide "I need to read that file," call a `read_file` tool, get the result, decide the next step, call another tool, and keep going — **autonomously**, over many steps, until the goal is met or it needs a human. The model is still just predicting text, but the surrounding software turns those predictions into *actions* and feeds the *results* back in.

**Why it matters.** "Write me a function" (chatbot) vs. "fix this failing test in this repo and open a PR" (agent). The second needs to look at real files, run real commands, and react to real output. That's agency.

**How Lumey does it.** The agent lives in `backend/src/modules/agent-runtime/`. The model is a **`ModelClient`** (`runtime/model/`), the hands are the **`ToolRunner`** + **tools** (`runtime/tools/`), the workspace is the **`Sandbox`** (`runtime/sandbox/`), and the loop that ties them together is the **`LoopController`** (`runtime/loop/loopController.ts`). A chatbot would be just the `ModelClient`; Lumey is the whole loop.

**Keywords:** agent, tool use, function calling, ReAct pattern (reason + act), autonomy, agentic loop.

---

## 2. Runtime vs. orchestrator vs. model harness vs. sandbox — the fine lines

These four words get used loosely. Here's the precise separation, which Lumey actually respects in its folder structure:

| Term | One job | In Lumey |
|---|---|---|
| **Model harness / model seam** | Talk to *a* model over the wire, whatever the vendor | `runtime/model/httpModelClient.ts` |
| **Sandbox** | Give the agent an isolated place to run commands and edit files | `runtime/sandbox/worktreeSandbox.ts` |
| **Runtime (loop)** | Drive *one* agent through many turns until done | `runtime/loop/loopController.ts` + `adapters/native.ts` |
| **Orchestrator** | Decide *which* runs happen, *when*, and *with what concurrency* — across many runs/agents | `runOrchestrator.ts` + `runQueue.service.ts` + `runWorker.ts` |

A clean way to remember it:
- The **harness** is *how* the agent talks to a brain.
- The **sandbox** is *where* the agent's hands work.
- The **runtime** is *one* agent doing *one* job.
- The **orchestrator** is the *dispatcher* deciding across *all* the jobs.

```mermaid
flowchart LR
    subgraph ORCH["🚦 ORCHESTRATOR — decides which/when/how-many"]
        direction TB
        O1["runOrchestrator.ts"] --> O2["runQueue.service.ts<br/>lease claim"] --> O3["runWorker.ts<br/>worker pool"]
    end
    ORCH ==>|dispatches one run| RUNTIME
    subgraph RUNTIME["🤖 RUNTIME — drives ONE agent to done"]
        direction TB
        R1["adapters/native.ts"] --> R2["loop/loopController.ts"]
    end
    RUNTIME ==>|each turn| HARNESS
    RUNTIME ==>|tool calls| SANDBOX
    subgraph HARNESS["🧠 MODEL HARNESS — talk to a brain"]
        H1["model/httpModelClient.ts"]
    end
    subgraph SANDBOX["📦 SANDBOX — isolated hands"]
        S1["sandbox/worktreeSandbox.ts"]
    end
    classDef orch fill:#d97706,stroke:#92400e,color:#fff
    classDef rt fill:#059669,stroke:#065f46,color:#fff
    classDef hn fill:#db2777,stroke:#9d174d,color:#fff
    classDef sb fill:#2563eb,stroke:#1e40af,color:#fff
    class O1,O2,O3 orch
    class R1,R2 rt
    class H1 hn
    class S1 sb
```

Lumey keeps these as separate seams so any one of them can be swapped without touching the others (swap the model vendor without touching the loop; swap the sandbox from worktree to container without touching the tools).

**Keyword: seam** — a deliberate interface boundary that lets you replace one side without disturbing the other. Lumey has four big seams: `ModelClient`, `Sandbox`, `RuntimeAdapter`, `GitProvider`.

---

## 3. Agent runtime — the execution loop that keeps the agent working

**The idea.** The runtime is a `while` loop. Each pass ("turn") does: assemble the prompt → ask the model → if it asked for tools, run them and feed results back → repeat. Stop when the model says it's done, a budget is hit, or a human is needed.

**How Lumey does it.** `LoopController.run()` in `runtime/loop/loopController.ts`. Simplified:

```
transition → RUNNING
loop while turns < maxSteps:
    if paused → park here until resumed
    prompt = ContextEngine.assemble(transcript)      # token-budgeted messages
    response = ModelClient.complete(prompt, tools)    # the model's turn
    account for tokens (fallback to an estimator if the server omits usage)
    if reply was truncated (finishReason === 'length') → nudge, continue
    if no tool calls → this is the final answer → grade it → AWAITING_REVIEW
    if the model asked a human (ask_human) → park AWAITING_INPUT
    run the tool calls (delegate calls run in parallel) → append results
    if same tool+args repeated too many times → stop (no-progress guard)
    if token budget hit → hand to human
```

```mermaid
flowchart TD
    START(["▶️ run()"]) --> T{"turns &lt; maxSteps?"}
    T -->|no| CEIL["🚧 hand to human<br/>(step ceiling)"]
    T -->|yes| PAUSE{"paused?"}
    PAUSE -->|yes| PARKP["🅿️ park until resumed"] --> PAUSE
    PAUSE -->|no| ASSEMBLE["📝 ContextEngine.assemble<br/>token-budgeted prompt"]
    ASSEMBLE --> MODEL["🧠 ModelClient.complete"]
    MODEL --> TOK["🔢 account tokens<br/>(estimator fallback)"]
    TOK --> TRUNC{"reply truncated?<br/>(finishReason=length)"}
    TRUNC -->|yes| NUDGE["💬 nudge: continue"] --> T
    TRUNC -->|no| HASTOOLS{"tool calls?"}
    HASTOOLS -->|no| GRADE["✅ self-grade vs<br/>acceptance criteria"] --> REVIEW(["🏁 AWAITING_REVIEW"])
    HASTOOLS -->|ask_human| PARKQ(["🅿️ AWAITING_INPUT<br/>clarification / approval"])
    HASTOOLS -->|yes| REPEAT{"same call<br/>repeated?"}
    REPEAT -->|too many| STOP(["🛑 stop: no progress"])
    REPEAT -->|ok| RUN["🔧 run tools<br/>(delegate calls parallel)"]
    RUN --> APPEND["➕ append results"] --> BUDGET{"token budget hit?"}
    BUDGET -->|yes| REVIEW
    BUDGET -->|no| T

    classDef terminal fill:#059669,stroke:#065f46,color:#fff
    classDef park fill:#d97706,stroke:#92400e,color:#fff
    classDef stop fill:#dc2626,stroke:#991b1b,color:#fff
    class START,REVIEW terminal
    class PARKP,PARKQ park
    class STOP,CEIL stop
```

**Why the design choices are what they are:**
- **Turn boundary.** A "turn" is one model call plus its tool results. The loop only checks pause/cancel/budget *at* turn boundaries, so it never interrupts a half-finished tool call.
- **`finishReason` handling.** Real local models often get cut off mid-thought. Lumey reads the model's stop reason and *continues* instead of accepting a truncated answer as final — a correctness fix that matters the day you plug in a small model.
- **No-progress detection.** A weak model can re-issue the same failing edit forever. Lumey hashes `(tool, args)` per turn and stops after N identical repeats.
- **Budgets bind even when the server lies.** Some local servers omit token counts; Lumey falls back to an estimator so the ceiling still triggers.

**Keywords:** agent loop, turn, step, context window, token budget, finish reason, loop detection, tool dispatch.

---

## 4. Loop management — turn boundaries, parking, resume, preventing infinite loops

**Parking** is the key idea unique to a *durable* agent. When the agent needs a human (a question or an approval), or when a human pauses it, the loop doesn't die — it **parks**: it writes its full state to the database and stops. Later, an answer or a resume brings it *back to life* exactly where it left off, possibly in a different server process.

**How Lumey does it.**
- **Pause** → `pauseController.ts` flips a flag; the loop parks at the next turn boundary.
- **Question** → the `ask_human` tool (`runtime/tools/askHuman.ts`) is intercepted by the loop, which records a **clarification** and parks `AWAITING_INPUT`.
- **Approval** → a gated tool call parks the same way, recording an **approval** request.
- **Resume** happens two ways (`runOrchestrator.ts`): *in-process* (the loop is still alive here — wake it via an in-memory rendezvous) or *durable* (the process died — re-load the transcript from the DB and continue in a fresh loop). The **rendezvous** (`runtime/loop/rendezvous.ts`) is a tiny promise-based handoff channel.
- **Infinite-loop prevention** is layered: `maxSteps` (default 20), `maxTokens` (default 200k), the no-progress repeat guard, and the length-nudge cap.

**The run lifecycle** — the state machine every run moves through (`lib/runLifecycle.ts` enforces the legal edges):

```mermaid
stateDiagram-v2
    [*] --> QUEUED: startRun (enqueue)
    QUEUED --> RUNNING: worker claims + dispatch
    RUNNING --> AWAITING_INPUT: ask_human / approval gate
    RUNNING --> PAUSED: human pauses
    RUNNING --> AWAITING_REVIEW: work done / budget hit
    AWAITING_INPUT --> QUEUED: answer / decision (re-enqueue)
    PAUSED --> QUEUED: resume (durable)
    PAUSED --> RUNNING: resume (in-process)
    AWAITING_REVIEW --> SUCCEEDED: PR merged
    AWAITING_REVIEW --> QUEUED: review feedback (revise)
    RUNNING --> SUCCEEDED
    RUNNING --> FAILED: error / crash-recovery
    RUNNING --> CANCELLED: human cancels
    AWAITING_REVIEW --> FAILED: PR closed unmerged
    SUCCEEDED --> [*]
    FAILED --> [*]
    CANCELLED --> [*]
```

**Keywords:** parking, checkpoint, resume, rendezvous, durable execution, idempotent replay, saga, state machine, lifecycle.

---

# Part II — The modules, one by one

## 5. Kernel — the always-on core that modules plug into

**The idea.** A **kernel** is the small, always-present center of the system. Features ("modules") *register* themselves with the kernel rather than being hard-wired into a giant main file. This keeps the core stable and features pluggable.

**How Lumey does it.** `backend/src/kernel/`:
- `registry.ts` — where modules register.
- `manifest.ts` / `events.ts` — the shared vocabulary (event types).
- `eventBus.ts` — the pub/sub bus (next section).
- `entitlements.ts` + `dbEntitlements.ts` — which modules/features an organization is allowed to use, read from the DB with an env-var fallback. This is how a feature can be turned off per-tenant without an `if (customerX)` branch buried in the code.

**Keyword: entitlement** — a per-tenant on/off switch for a capability; the enterprise term for "which features this customer paid for / is allowed to use."

---

## 6. Event bus — how modules publish/subscribe (and why it's in-process, not Kafka)

**The idea.** Instead of Module A calling Module B directly (tight coupling), A *announces* a fact — "run.transitioned" — and any module that cares *subscribes*. A doesn't know who's listening. This is **publish/subscribe (pub/sub)**.

**How Lumey does it.** `kernel/eventBus.ts` — a **typed, in-process JavaScript bus**. `bus.publish({type:'run.transitioned', ...})` awaits every subscriber; a subscriber that throws is isolated and logged so one bad listener can't break the publisher. Events like `run.created`, `run.transitioned`, `run.step.recorded` drive observability, the live UI stream, and (as of the recent work) freeing a worker slot the instant a run parks.

**The honest limitation, stated plainly.** Lumey's bus is **in-process** — it lives inside one Node.js process's memory. That is exactly right for a **single-process deployment** and would be pure operational cost with zero benefit if it were Kafka today. The real consequence: some behaviors (waking a parked run's in-memory loop) only work within the process that holds the run. Lumey is *safe* across multiple processes (durable paths are **lease-fenced** so two servers can't run the same job), but cross-process *wake-ups* aren't instant yet.

**The evolution path (deferred on purpose).** When a second replica is actually deployed, the right first move is **Postgres LISTEN/NOTIFY** (or an **outbox table**) behind the *same* `bus` interface — zero new infrastructure since Postgres is already there. **Kafka / NATS / Redis Streams** only earn their operational weight when you have genuine event *volume* or need to stream events to *external* consumers. (See the glossary in Part IV for what each of those actually is.)

**Keywords:** pub/sub, event bus, event-driven, loose coupling, in-process vs. distributed, LISTEN/NOTIFY, outbox pattern, at-least-once delivery.

---

## 7. Orchestrator — what it does, what it doesn't (yet)

**The idea.** The orchestrator is the **dispatcher**. It doesn't do the agent's work; it decides *which* runs execute, *in what order*, and *how many at once*.

**How Lumey does it.**
- `runOrchestrator.ts` — the entry points: `startRun` (enqueue), `cancelRun`, `pauseRun`, `resumeRun`, `answerClarification`, `decideApproval`.
- `runQueue.service.ts` — the **durable queue**: workers atomically **claim** the next eligible run under a **lease** using `SELECT ... FOR UPDATE SKIP LOCKED`, ordered by **priority DESC, then FIFO**, and skipping any org that's at its **`maxConcurrentRuns`** cap (per-tenant fairness).
- `runWorker.ts` — the **worker pool**: a fixed number of loops that claim → dispatch → release, heartbeating the lease while a run executes, and freeing the slot the moment a run parks for a human.

**What it does today:** durable dispatch, leases, heartbeats, crash recovery, run priority, per-org concurrency caps, backpressure (only N runs at once).

**What it is *not* yet — stated honestly.** It's an **early-stage control-plane orchestrator**, not a full **fleet orchestrator**. It doesn't yet do: autoscaling workers across many machines, sophisticated fair-share scheduling beyond a hard cap, or cross-region placement. Crucially, none of that requires a rewrite — it's all additional `WHERE`-clause and claim-ordering logic on the existing lease protocol. Priority and org caps were the first two steps down that road.

**Keywords:** orchestration, control plane, data plane, scheduler, dispatcher, backpressure, fleet, autoscaling, fair-share scheduling.

---

## 8. Durable queue and the worker-lease model

**The idea.** A run must survive a server crash. So a run is a **row in Postgres**, not a variable in memory. Workers *lease* a run (claim it for a bounded time), *heartbeat* to keep the lease alive, and *release* it when done. If a worker dies, its lease **expires** and another worker picks the run up.

**How Lumey does it.** `runQueue.service.ts`:
- **Claim:** `FOR UPDATE SKIP LOCKED` — the classic Postgres pattern for a job queue. It locks one eligible row and *skips* rows other workers are already claiming, so N workers never collide and none of them blocks.
- **Lease:** `claimedBy` + `leaseExpiresAt` columns. `renewLease` extends it (heartbeat); `releaseRun` clears it.
- **Recovery** (`recoverInterruptedRuns`): at boot, only reap `RUNNING` runs whose lease **expired** (a live lease means another replica owns it — leave it alone), dead-letter runs that crash-loop the setup phase (`attempts >= 5`), and fail "invisible dead-end" parked runs that have no pending question.

```mermaid
sequenceDiagram
    participant W as Worker
    participant DB as Postgres (agent_runs)
    Note over W,DB: CLAIM
    W->>DB: SELECT ... FOR UPDATE SKIP LOCKED<br/>(priority DESC, FIFO, org under cap)
    DB-->>W: run row (locked)
    W->>DB: set claimedBy, leaseExpiresAt = now+60s
    Note over W,DB: EXECUTE (heartbeat)
    loop every 30s while running
        W->>DB: renewLease → leaseExpiresAt = now+60s
    end
    Note over W,DB: RELEASE / RECOVER
    alt run finishes or parks
        W->>DB: releaseRun (clear lease)
    else worker dies
        Note over DB: lease expires → another worker reclaims;<br/>boot recovery fails only EXPIRED-lease RUNNING runs
    end
```

**Why a lease instead of just a lock?** A lock is held only while a process is alive. A **lease** is a *time-bounded* claim recorded in the database — it survives the process, so recovery is deterministic: "any RUNNING run whose lease is in the past is abandoned."

**Keywords:** durable queue, job queue, lease, heartbeat, `FOR UPDATE SKIP LOCKED`, dead-letter queue, at-least-once, exactly-once, idempotency, crash recovery.

---

## 9. Durable transcript, checkpointing, and run resume

**The idea.** To resume a parked agent, you must have saved *exactly* the conversation it was having. That saved conversation is the **transcript**, and saving it each turn is **checkpointing**.

**How Lumey does it.** `runTranscript.service.ts` stores the full model message array (`RunTranscript` table). The `LoopController` calls a `snapshot` sink every turn. On resume, `adapters/native.ts` re-loads the transcript and seeds a fresh loop from it — including replaying a pending approval decision. Tool results are **capped** before storage (a `bash` result can be megabytes) so the transcript stays a reasonable size.

**Fidelity matters.** Counters (turns, tokens) are seeded from the checkpoint so budgets can't be bypassed by resuming, and the loop honestly *fails* a mid-flight `RUNNING` run at boot rather than trying to resume a transcript that ends on a dangling tool call.

**Keywords:** transcript, checkpoint, snapshot, write-ahead, replay, resume fidelity, state machine.

---

## 10. The model seam — one runtime, many models (local / self-hosted / frontier)

**The idea.** The agent shouldn't care *which* model it's using. It talks to one interface; a config decides whether that's a laptop model, your GPU box, or a hosted API.

**How Lumey does it.** `runtime/model/`:
- `httpModelClient.ts` — a **raw-HTTP client for the OpenAI-compatible `/chat/completions` format**. No vendor SDK. This one wire format is the **de-facto industry standard** — vLLM, Ollama, llama.cpp, TGI, LM Studio, and hosted gateways all speak it. Point it at a `baseUrl` + `model` and it works.
- `modelProviders.ts` — the three tiers: **LOCAL** (Ollama/llama.cpp, no auth), **SELF_HOSTED** (your vLLM/TGI box, optional key), **FRONTIER** (hosted gateway, key required). "Sovereign-first" priority: local → self-hosted → frontier.
- `factory.ts` — builds the concrete client for the chosen tier from env (or from DB provider configs, see §16).
- `modelHealth.ts` — probes a tier ("is it reachable? auth OK?") with a short-TTL cache.
- `types.ts` — the neutral `ModelClient` interface every part of the loop depends on.

**The one caveat you should know.** Lumey speaks *one dialect* (OpenAI-compatible). OpenAI-format endpoints work directly. **Anthropic's and Gemini's *native* APIs use different wire formats** — so to reach Claude/Gemini, point the FRONTIER tier at **OpenRouter or a LiteLLM proxy** (one OpenAI-compatible key, hundreds of models). That's not a workaround; it's how most platforms do multi-vendor.

**Robustness built in:** a single deadline covers the *whole* HTTP exchange (headers *and* body) so a server that stalls mid-generation can't hang a run forever; bounded exponential-backoff retries on 429/5xx/timeout; typed errors so a budget block or auth failure fails fast instead of retrying.

**Keywords:** model harness, OpenAI-compatible API, `/chat/completions`, inference endpoint, vLLM, Ollama, llama.cpp, TGI, frontier model, sovereign AI, LiteLLM, OpenRouter, model gateway.

---

## 11. Sandbox — worktree/process isolation, and why container and VM come next

**The idea.** The agent runs commands and edits files. Those commands come from an LLM — **untrusted**. You must never let them touch the rest of the machine. A **sandbox** is a fenced-off workspace.

**How Lumey does it.** `runtime/sandbox/worktreeSandbox.ts` — **process + path isolation**:
- Each run gets its own **git worktree** (a separate checkout of the repo at a ref, sharing the object store but isolated on disk — cheap to create, cheap to delete).
- File access is **path-guarded**: every read/write resolves the path and refuses anything outside the workspace root — *including* symlink escapes (it `realpath`s the target).
- Commands run **shell-free** (`spawn` with an argv array, no shell string to inject into), in their **own process group** so a timeout kills the whole tree — even a backgrounded grandchild.
- Commands get a **minimal environment allowlist**, not the backend's full `process.env`. This is the critical boundary: without it, an agent could `printenv` and read your JWT secret and database URL.

**The isolation ladder (weakest to strongest):**

| Level | What it protects against | Cost | Where |
|---|---|---|---|
| **Process + path (today)** | Accidental escape, path traversal, env leakage | Cheap | Lumey now |
| **Container (next)** | Dropped Linux capabilities, read-only rootfs, controlled network egress, resource caps | Moderate | Same `Sandbox` interface, stronger backend |
| **VM / microVM** | Full kernel isolation (a container escape can't reach the host kernel) | Heavy | e.g. Firecracker microVMs |

```mermaid
flowchart LR
    subgraph LADDER["🪜 Isolation ladder — same Sandbox interface, stronger backend"]
        direction LR
        A["📁 Process + Path<br/>git worktree · path guard ·<br/>env allowlist · process-group kill<br/><b>Lumey today</b>"]
        B["📦 Container<br/>namespaces · cgroups · seccomp<br/>read-only rootfs · egress control<br/><b>next step</b>"]
        C["🖥️ microVM<br/>Firecracker · kernel isolation<br/><b>highest tier</b>"]
        A -->|"more untrusted<br/>workloads"| B -->|"hostile /<br/>multi-tenant"| C
    end
    classDef now fill:#059669,stroke:#065f46,color:#fff
    classDef next fill:#d97706,stroke:#92400e,color:#fff
    classDef future fill:#6b7280,stroke:#374151,color:#fff
    class A now
    class B next
    class C future
```

Lumey's `Sandbox` is an **interface**, so moving from worktree to container to microVM is "write a new backend for the same contract" — the loop and tools never change. The code comments say this explicitly: *"Untrusted execution must move to a container sandbox — same `Sandbox` contract, stronger boundary."*

**Why not jump straight to VMs?** A **microVM** (like Firecracker) gives kernel-level isolation but costs ~100ms+ to boot and more memory per run. For trusted local dev, worktree isolation is enough; for multi-tenant untrusted execution, containers are the pragmatic next step; microVMs are for the highest-isolation tier. You climb the ladder as your threat model demands, not before.

**Keywords:** sandbox, isolation, git worktree, path traversal, symlink escape, process group, shell injection, environment allowlist, container, namespaces, cgroups, seccomp, microVM, Firecracker, gVisor.

---

## 12. Tools and the ToolRunner — the agent's hands

**The idea.** A **tool** is a typed function the model is allowed to call: `read_file`, `write_file`, `edit_file`, `list_dir`, `grep`, `bash`, `run_tests`, `git_commit`, `open_pr`, `ask_human`, `delegate`. The model emits a structured **tool call**; the runtime executes it and feeds back the result.

**How Lumey does it.** `runtime/tools/`:
- `builtins.ts` — the core file/search/shell tools. Each is defined with a **Zod schema** (`zod` library) so arguments are validated before the tool runs.
- `toolRunner.ts` — the dispatcher. Its defining property: **it never throws**. Invalid JSON args, unknown tool, schema failure, handler error — all become an `ok:false` *result the model reads and reacts to*. A tool error is **data, not a crash**.
- `finalize.ts` — the "delivery" tools (`run_tests`, `git_commit`, `open_pr`) that turn agent work into real SDLC artifacts.
- **Safety baked in:** `grep` screens model-supplied regexes for catastrophic backtracking (a **ReDoS** that could freeze the whole event loop) and holds a wall-clock budget; `read_file` is size-bounded so a giant file can't OOM the process.

**Keyword: ReDoS** — Regular-expression Denial of Service; a crafted pattern like `(a+)+$` that makes a naive regex engine take exponential time, freezing the process. Lumey refuses those patterns up front.

**Keywords:** tool, tool call, function calling, JSON schema, Zod validation, tool result, error-as-data.

---

## 13. Context engine and memory — fitting the conversation in the window, and remembering across runs

**The idea.** Models have a **context window** — a maximum number of tokens they can read at once. A long agent run overflows it. The **context engine** keeps the prompt under budget without losing the plot. Separately, **memory** lets an agent recall useful facts from *past* runs.

**How Lumey does it.**
- `runtime/context/contextEngine.ts` — three levers, in order:
  1. **Prefix-stable assembly** — the system prompt is byte-identical every turn and always message[0], so **prompt/KV caches** hit instead of re-encoding everything.
  2. **Context editing** — a single huge tool result is clipped so no one output dominates the window.
  3. **Compaction** — when the prompt would exceed budget, the oldest turns are **summarized** into one note while recent turns are kept verbatim; then it re-checks and shrinks the kept window until it truly fits. The summarizer is pluggable (a model-backed one in production, a deterministic structural one as a fallback so a summarizer blip can't fail the run).
  - The budget itself is configurable per deployment (`LUMEY_MODEL_CONTEXT_TOKENS`) so it matches the *real* window of the model you plugged in — Ollama silently truncates over-window prompts *from the front* (deleting your system prompt), so matching the budget matters.
- `runtime/context/tokens.ts` — a token **estimator** (a real tokenizer can replace it behind the same interface).
- `services/agentMemory.service.ts` + `runtime/model/embeddingClient.ts` — **retrieval**: task text is turned into an **embedding** (a vector), compared against stored memories, and the most relevant are injected as a stable **preamble**. This is lightweight **RAG** (retrieval-augmented generation) scoped to a project.

**Keywords:** context window, tokens, tokenizer, prompt caching, KV cache, compaction, summarization, embeddings, vector, semantic search, retrieval-augmented generation (RAG), recall.

---

## 14. Subagents and delegation — Lumey's hub-and-spoke multi-agent

**The idea.** For a big task, one agent can **delegate** a focused sub-objective to a **sub-agent** (a fresh agent loop with its own clean context), which does the work and reports back. This is **hub-and-spoke** (a.k.a. orchestrator-worker): one lead, many workers, no worker-to-worker chatter.

**How Lumey does it.** `runtime/tools/delegate.ts` — the `delegate` tool spins up a **new `LoopController`** with:
- its **own isolated context** (just the objective — no inherited transcript, which is what avoids the "context pollution" that wrecks flat multi-agent designs),
- a **tool subset** (no `delegate` — depth-1, no recursion; no finalize tools — only the lead opens PRs),
- the **shared sandbox** (workers coordinate through the filesystem),
- a small **budget**.

**Recent upgrade:** when a lead issues several `delegate` calls in one turn, they now run **in parallel** (each sub-agent is context-isolated, so they don't interfere), and each leaves a **delegation ledger** entry on the run trace ("Delegating 2 sub-agents in parallel", then "Sub-agent: <objective>" with the outcome). Other tools stay strictly sequential.

```mermaid
flowchart TD
    LEAD["🧠 Lead agent<br/>(full toolset + finalize)"] -->|delegate| W1["🔹 Sub-agent A<br/>own context · no delegate/PR"]
    LEAD -->|delegate| W2["🔹 Sub-agent B<br/>own context"]
    LEAD -->|delegate| W3["🔹 Sub-agent C<br/>own context"]
    W1 -->|summary| LEAD
    W2 -->|summary| LEAD
    W3 -->|summary| LEAD
    W1 -.shared workspace.-> SB[("📦 Sandbox")]
    W2 -.shared workspace.-> SB
    W3 -.shared workspace.-> SB
    Note["parallel when issued together · depth-1 (no recursion) · each leaves a ledger step"]
    classDef lead fill:#7c3aed,stroke:#5b21b6,color:#fff
    classDef worker fill:#0ea5e9,stroke:#0369a1,color:#fff
    classDef sb fill:#059669,stroke:#065f46,color:#fff
    class LEAD lead
    class W1,W2,W3 worker
    class SB sb
```

**Why hub-and-spoke and not "swarm"?** This is the same architecture Anthropic's own multi-agent research system uses, precisely because **isolated worker contexts** prevent the failure mode where everyone's half-formed thoughts pollute everyone else's. "Swarm" topologies (agents freely messaging each other) are mostly demo-ware for delivery work. (Other patterns — **tree**, **planner-worker**, **map-reduce** — are in the Part IV glossary.)

**Keywords:** multi-agent, sub-agent, delegation, hub-and-spoke, orchestrator-worker, context isolation, context pollution, fan-out, swarm/tree/planner-worker/map-reduce.

---

## 15. Worker budgets and guardrails — what an agent is *allowed* to do

**The idea.** An autonomous agent needs limits: how many steps, how many tokens, which tools, which actions need a human's OK. These are **guardrails**, and they're enforced by a **policy engine**.

**How Lumey does it.** `services/agentPolicy.service.ts` — a per-agent `AgentPolicy`:
- `enabled` — a **kill-switch** (a disabled agent can't start runs).
- `allowedTools` — a **tool allowlist** (least privilege; a denied tool isn't even advertised to the model).
- `maxRunTokens` / `maxRunSteps` — the run-level **circuit breakers**.
- `subAgentMaxTokens` / `subAgentMaxSteps` — the sub-agent worker budgets (previously hardcoded at **8 steps / 60,000 tokens**, now editable from the Governance UI).
- `model` — a preferred model pin.

Every policy edit writes an immutable **version snapshot** (`AgentPolicyVersion`) so governance changes are always attributable — who changed what, when.

**What happens when a budget is hit — this is important:** the agent is **never killed abruptly**. It finishes the current turn, persists everything, and parks gracefully in `AWAITING_REVIEW` with an honest summary ("Reached the token budget…"). The UI now shows an amber **"stopped at its budget ceiling"** banner linking to Governance to raise the limit and re-engage. The only *hard* stop is the frontier **spend** ceiling (a money guard), which fails the run with a clear reason.

**Keywords:** guardrail, policy, allowlist, least privilege, kill-switch, circuit breaker, rate limit, budget, policy versioning, audit trail.

---

## 16. AI Gateway — what it is, why it's *software*, and how it routes

**The idea.** An **AI gateway** is a *software* layer that sits between your app and the models. (It is **not** hardware — despite the name, there's no "gateway box." It's a service, like an API gateway.) It decides *which* model a request goes to, enforces *budgets*, *logs* every call, and can *fall back* when a model is down.

**How Lumey does it.** This is the most "enterprise" module:
- `runtime/model/routingPolicy.ts` — the **routing engine**. An org defines `ModelRoutePolicy` rules (match on task type, priority, project, agent, labels) → ordered targets (which tier/model) → fallback rules. Every request gets an **explainable `RouteDecisionRecord`**: *why* it went where it went, including fallback edges.
- `services/gatewayAudit.service.ts` + `ModelRequestLog` — the **flight recorder**: every completion is logged with provider, model, latency, tokens, cost estimate, and the routing decision.
- `services/gatewayBudget.service.ts` — **monthly frontier spend ceilings** (per org, per agent), re-checked mid-run (throttled) so a long run can't blow the budget between its first and last call.
- `runtime/model/modelPricing.ts` — a pricing table (USD micros) so cost is estimated per request; sovereign tiers cost 0.
- `services/modelProviderConfig.service.ts` — **DB-backed provider connections**: an operator saves a tier's endpoint + model + API key from the UI (keys **sealed with AES-256-GCM**, never returned), and it overlays the env config for that org.

```mermaid
flowchart TD
    REQ["📨 model request<br/>(run context: task, agent, org, labels)"] --> POL{"match a<br/>ModelRoutePolicy rule?"}
    POL -->|yes| TGT["🎯 ordered targets<br/>from the policy"]
    POL -->|no rule| SOV["🏛️ sovereign-first default<br/>local → self-hosted → frontier"]
    TGT --> BUD{"frontier target<br/>within budget?"}
    SOV --> BUD
    BUD -->|no| FALL["↪️ fall to next target<br/>(e.g. sovereign tier)"]
    BUD -->|yes| HEALTH{"tier reachable?<br/>(cached probe)"}
    FALL --> HEALTH
    HEALTH -->|no| NEXT["↪️ next configured tier"]
    NEXT --> HEALTH
    HEALTH -->|yes| BUILD["🔧 build client<br/>(env ⊕ DB provider config,<br/>API key opened here)"]
    BUILD --> LOG[("🛫 flight recorder<br/>ModelRequestLog +<br/>explainable RouteDecisionRecord")]
    LOG --> CALL["🧠 model call"]

    classDef decision fill:#d97706,stroke:#92400e,color:#fff
    classDef action fill:#2563eb,stroke:#1e40af,color:#fff
    classDef store fill:#059669,stroke:#065f46,color:#fff
    class POL,BUD,HEALTH decision
    class TGT,SOV,FALL,NEXT,BUILD,CALL action
    class LOG store
```

**Advanced pieces you now have:** explainable decisions, ordered fallback, per-org/per-agent budgets, mid-run enforcement, a full request log with reasons, and encrypted per-tenant credentials. **Deferred:** response caching, and richer routing heuristics (latency-aware, quality-aware).

**Keywords:** AI gateway, model router, routing policy, fallback, flight recorder, request log, cost governance, token budgeting, spend ceiling, explainable routing, provider credentials, envelope encryption, AES-256-GCM.

---

## 17. Human-in-the-loop (HITL) — approvals, clarifications, pause/resume

**The idea.** For real work, the agent must sometimes *stop and ask*. Three shapes: **clarification** (a question), **approval** (permission to do a risky action like open a PR), and **pause/resume** (a human hits the brakes).

**How Lumey does it.**
- `services/runClarification.service.ts` + `runApproval.service.ts` — the DB records of pending questions/approvals.
- `runtime/tools/askHuman.ts` — the tool the agent calls to raise a question; the loop intercepts it and parks.
- `runtime/loop/clarificationController.ts` + `rendezvous.ts` — the in-memory channels that carry a human's answer to a live parked loop.
- `services/runInbox.service.ts` — the **HITL Inbox**: all pending human actions in one place.
- The **durable** path (`runOrchestrator.ts`) handles the hard case: the answer arrives *after* the holding process died — it folds the answer into the stored transcript and re-enqueues, and **self-heals** if a crash happens between recording the answer and re-enqueueing.

```mermaid
sequenceDiagram
    participant A as Agent loop
    participant DB as Postgres
    participant H as Human (Inbox)
    A->>DB: record clarification/approval (PENDING)
    A->>DB: snapshot transcript + workspace
    A->>A: transition AWAITING_INPUT, PARK 🅿️
    Note over A: worker slot freed — no starvation
    H->>DB: answer / approve
    alt loop still alive here (fast path)
        DB-->>A: wake via in-memory rendezvous
        A->>A: inject answer, resume RUNNING ▶️
    else process died (durable path)
        H->>DB: fold answer into transcript, re-enqueue QUEUED
        Note over DB: a fresh worker rehydrates from the transcript
    end
```

**Keywords:** human-in-the-loop (HITL), approval gate, clarification, pause/resume, inbox, escalation, rendezvous, durable wake-up.

---

## 18. Hallucination prevention — why models make things up, and how Lumey reduces it

**The idea.** A model **hallucinates** when it produces confident text that isn't grounded in truth — because it predicts *plausible* tokens, not *verified* facts. You can't eliminate this at the model level, but the *system* around it can catch and reduce it.

**How Lumey reduces it:**
- **Tools instead of memory.** The agent `read_file`s the actual file rather than "recalling" its contents — grounding answers in real state.
- **Tests as ground truth.** `run_tests` gives the agent objective feedback; a hallucinated "fix" that fails the tests comes back as data.
- **Self-grading (Outcomes).** When the agent thinks it's done, a grader checks the result against the task's **acceptance criteria** and sends it back to revise if it doesn't pass (bounded by `maxRevisions`).
- **CI as an external check.** The PR the agent opens runs real CI; failing checks are visible and (roadmap) can re-engage the run.
- **Error-as-data.** A tool that fails returns the *real* error, so the model corrects course instead of inventing success.
- **Human approval gates** on outward actions catch a confidently-wrong PR before it's public.

The theme: **don't trust the model's word — verify against reality (files, tests, CI, humans) and feed reality back.**

**Keywords:** hallucination, grounding, verification, self-consistency, acceptance criteria, test-driven agent, self-critique, tool grounding, RAG.

---

## 19. Multi-tenant identity — tenant, org, auth, authorization, isolation

**The idea.** An enterprise product serves many customers from one system. Each customer is a **tenant** (in Lumey, an **Organization**). Their data must be perfectly **isolated** — Customer A can never see Customer B's runs, even by guessing an ID.

**Four terms people conflate:**
- **Authentication (authn)** — *who are you?* (login).
- **Authorization (authz)** — *what may you do?* (permissions/roles).
- **Tenant / org** — *which customer do you belong to?*
- **Isolation** — the guarantee that org boundaries hold at the data layer.

**How Lumey does it.**
- **Authn:** `jsonwebtoken` (JWT access tokens) + `bcrypt` (password hashing) + refresh tokens; the org id is a **claim inside the token** (`req.user.organizationId`) — never taken from the URL.
- **Authz:** an **RBAC** layer (roles → permissions), enforced by `authorize(...)` middleware; some routes require `SUPER_ADMIN`.
- **Isolation:** every run carries a denormalized `organizationId`; cross-org access returns **404** (not 403 — a 403 would confirm the resource exists). Services scope every query by org.

**Keywords:** multi-tenancy, tenant, organization, authentication, authorization, RBAC, JWT, bcrypt, claims, session, tenant isolation, row-level scoping.

---

## 20. SSO and SCIM — why enterprises demand them

**The idea.**
- **SSO (Single Sign-On)** — employees log in with the company's identity provider (Okta, Azure AD, Google) instead of a Lumey-specific password. One login, everywhere.
- **SCIM (System for Cross-domain Identity Management)** — the standard by which the company's directory *automatically* creates/updates/deactivates users in Lumey. When HR offboards someone, SCIM removes their Lumey access automatically.

**Why enterprises require them:** central control, instant deprovisioning (a security must-have), and no password sprawl.

**How Lumey does it.**
- `integrations/oidc.ts` — **OIDC** (OpenID Connect, the modern SSO protocol): discovery, auth URL, code exchange, and **ID-token validation via JWKS** using Node's built-in crypto.
- `services/sso.service.ts` — domain discovery → state JWT → callback → validate → **JIT provision** (create the user on first login) → link → session. Linking to an existing account requires a verified email (an account-takeover guard).
- `services/scim.service.ts` + `/scim/v2/Users` — the SCIM endpoint, bearer-token gated, for directory sync.

```mermaid
sequenceDiagram
    participant U as User
    participant L as Lumey (sso.service)
    participant IdP as Identity Provider<br/>(Okta / Azure AD)
    U->>L: log in with company email
    L->>L: discover org by email domain
    L->>IdP: redirect to authorize (state JWT)
    U->>IdP: authenticate
    IdP-->>L: callback with auth code
    L->>IdP: exchange code → ID token
    L->>IdP: fetch JWKS, validate ID token signature
    L->>L: JIT provision user (first login) / link (email verified)
    L-->>U: Lumey session (JWT)
    Note over IdP,L: SCIM (separate): directory pushes<br/>create/update/deactivate to /scim/v2/Users
```

**Keywords:** SSO, SCIM, OIDC, OpenID Connect, OAuth2, SAML, identity provider (IdP), JWKS, JIT provisioning, deprovisioning, directory sync.

---

## 21. Governance and the policy engine — deeper: receipts, attestation, versioning

**The idea.** Governance answers "can we *prove* what the agent did, who allowed it, and that the record wasn't tampered with?" — the difference between a toy and something a regulated enterprise will run.

**How Lumey does it (three layers):**
1. **Policy engine** (§15) — what the agent *may* do, versioned on every change.
2. **Receipts** — `services/receiptKeyring.service.ts` + `runReceipt.service.ts`. When a run comes to rest, Lumey issues a **tamper-evident receipt**: a signed record of the run. Signing uses a **keyring** — keys **derived via HKDF-SHA256** from a master secret, each stamped with a **key id (`kid`)**. **Key rotation** issues new receipts under a new `kid` while old receipts still verify under theirs — history never breaks. There's **downgrade armor** so a `kid` can't be stripped to force the old path.
3. **Attestation** — `exportReceiptAttestation`: a portable, append-only ledger export of a receipt (a `lumey-receipt-attestation/v1` document) an auditor can verify independently.

**Keywords:** governance, policy engine, tamper-evidence, receipt, HMAC, HKDF, key rotation, key id (kid), attestation, audit ledger, non-repudiation, provenance.

---

## 22. SDLC graph and software-delivery provenance

**The idea.** A run should produce a **traceable chain of real artifacts**: the commits it made → the pull request it opened → that PR's CI checks → merge. This chain is the **SDLC graph** (SDLC = Software Development Life Cycle), and being able to prove it end-to-end is **provenance**.

**How Lumey does it.** `services/runSdlc.service.ts`:
- The finalize tools (`git_commit`, `open_pr`) record `RunCommit` and `RunPullRequest` rows as they fire.
- **GitHub webhooks** enrich them: `pull_request` events update PR state, `check_run` events attach CI check results (monotonic — a late event can't downgrade a completed check; re-runs collapse per name keeping the newest).
- On the front end, the `SdlcPipeline` renders commits → PR → checks as a live strip.
- **Loop closure:** a **merged** PR now completes its run (`AWAITING_REVIEW → SUCCEEDED`); a **review comment** re-engages the run to revise on the same branch (`open_pr` is idempotent so the revision updates the existing PR).

```mermaid
flowchart LR
    RUN(["🤖 Agent run"]) -->|git_commit| C1["🔹 commit"] --> C2["🔹 commit"]
    C2 -->|open_pr| PR["🔀 Pull Request"]
    PR -->|check_run webhook| CI1["🟢 lint"]
    PR --> CI2["🟢 tests"]
    PR --> CI3["🟡 build"]
    PR -->|pull_request webhook: merged| DONE(["✅ run SUCCEEDED"])
    PR -->|review comment| BACK(["↩️ re-engage: revise same PR"])
    BACK --> RUN
    classDef run fill:#7c3aed,stroke:#5b21b6,color:#fff
    classDef art fill:#2563eb,stroke:#1e40af,color:#fff
    classDef done fill:#059669,stroke:#065f46,color:#fff
    class RUN,BACK run
    class C1,C2,PR,CI1,CI2,CI3 art
    class DONE done
```

**Keywords:** SDLC, provenance, software supply chain, pull request, CI check, webhook, artifact chain, delivery pipeline, GitHub App.

---

## 23. GitHub / PR / check integration as part of agent runs

**The idea.** The agent participates in your *real* GitHub workflow: it opens PRs, reads review feedback, and reacts to CI — the same loop a human developer lives in.

**How Lumey does it.**
- `runtime/git/gitProvider.ts` — the `GitProvider` **seam** (neutral `openPullRequest`, so GitHub can be swapped for GitLab later).
- `runtime/git/githubProvider.ts` — the GitHub implementation (token-authed push + REST PR creation, **idempotent** on the "already exists" case).
- `runtime/git/githubAppAuth.ts` — **GitHub App** installation-token auth.
- `services/githubWebhook` + `githubFeedback.service.ts` + `githubIntake.service.ts` — inbound events: **HMAC-verified** webhooks that turn a labeled issue into a task+run (intake), turn a review comment into agent feedback (the feedback loop), and keep PR/check state current — all **idempotent** so GitHub's redeliveries don't double-process.

**Keywords:** GitHub App, webhook, HMAC signature verification, idempotency, installation token, PR feedback loop, issue intake, check run.

---

## 24. Observability — logs, metrics, traces, audit (and the Prometheus/Grafana/OTel stack)

**The idea.** You cannot operate what you cannot see. **Observability** is the discipline of knowing what the system is doing from the outside, via four signal types:

| Signal | Question it answers | Analogy |
|---|---|---|
| **Logs** | "What happened at this exact moment?" | A diary entry |
| **Metrics** | "How much / how many / how fast, over time?" | A dashboard gauge |
| **Traces** | "What was the full path of *this one request*?" | A GPS route for a request |
| **Audit** | "Who did what, and can we prove it?" | A tamper-proof logbook |

**The industry stack — what each piece is:**
- **OpenTelemetry (OTel)** — the *vendor-neutral standard* for producing metrics and traces. You instrument once; you can send to anyone. (The "language.")
- **Prometheus** — a *metrics database* that **scrapes** a `/metrics` endpoint on a schedule and stores time-series. (The "metrics warehouse.")
- **Grafana** — the *dashboard tool* that draws graphs from Prometheus (and others) and fires **alerts**. (The "TV screen + alarm bell.")

```mermaid
flowchart LR
    APP["⚙️ Lumey backend<br/>observability/{metrics,tracing}.ts"] -->|exposes /metrics| PROM["🗄️ Prometheus<br/>scrapes + stores time-series"]
    APP -->|OTLP spans| OTEL["🔭 OpenTelemetry<br/>collector"]
    PROM --> GRAF["📈 Grafana<br/>dashboards + alerts 🔔"]
    OTEL --> TRACEUI["🧵 Trace viewer<br/>(Jaeger / Tempo)"]
    APP -->|structured JSON logs| PINO["📝 Pino → log store"]
    APP -->|receipts + RunEvents| AUDIT[("🔏 Audit ledger")]
    classDef app fill:#2563eb,stroke:#1e40af,color:#fff
    classDef infra fill:#d97706,stroke:#92400e,color:#fff
    classDef view fill:#059669,stroke:#065f46,color:#fff
    class APP app
    class PROM,OTEL,PINO infra
    class GRAF,TRACEUI,AUDIT view
```

**How Lumey does it.** `backend/src/observability/`:
- `metrics.ts` — **`prom-client`** exposes a Prometheus `/metrics` endpoint with `lumey_*` counters/histograms (run transitions, queue wait, model latency/tokens, gateway route decisions, budget blocks, HITL wait, sandbox commands) — all with **closed-enum labels** (never high-cardinality ids on labels, a Prometheus cardinality footgun).
- `tracing.ts` — **OpenTelemetry** spans (`@opentelemetry/*`) exported over **OTLP** — `run.start`, `run.loop.turn`, `model.request`, `gateway.route`, `tool.call`, `sandbox.command`, `approval.requested`, etc., nested so a trace shows a whole run.
- `services/observability.service.ts` — an org-scoped summary API (success rate, median/p95 duration, queue wait, tokens, failures) that powers the Observability page.
- **Audit** is the receipts/attestation layer (§21) plus `RunEvent` trace rows.
- Alerting rules ship as `docs/observability/prometheus-alerts.yml`.

**Deferred:** a packaged Grafana dashboard JSON and a full alerting runbook.

**Keywords:** observability, logs, metrics, traces, audit, OpenTelemetry (OTel), OTLP, span, Prometheus, scrape, `/metrics`, time-series, cardinality, Grafana, dashboard, alerting, SLO, p95, histogram, Pino (structured logging).

---

## 25. Supply-chain security and enterprise release hardening

**The idea.** "Supply chain" = every dependency and build step between source code and production. Attackers increasingly target *that*, not your code. **Hardening** the supply chain proves your releases are what you claim.

**How Lumey does it (the CI pipeline in `.github/workflows/`):**
- **Dependabot** — automated dependency-update PRs (catches known-vulnerable versions early).
- **CodeQL** — GitHub's **static analysis** (SAST) that scans code for security bugs on a schedule.
- **gitleaks** — a CI job that scans git history for leaked secrets.
- **npm audit (strict)** — fails the build on high-severity vulnerabilities in *production* deps.
- **SBOM (CycloneDX)** — a **Software Bill of Materials**: a machine-readable list of every component in a build (so you can answer "are we affected by CVE-X?" in seconds).
- **Signed releases + provenance** — the release workflow builds, generates an SBOM, and produces **keyless build-provenance attestations** (Sigstore-style) so anyone can verify a release artifact really came from this repo's CI. `provenance.yml` re-verifies.

**Keywords:** supply-chain security, Dependabot, CodeQL, SAST, secret scanning, gitleaks, npm audit, SBOM, CycloneDX, provenance, Sigstore, keyless signing, attestation, CVE, release hardening.

---

# Part III — The library index (what's used and *why*)

Grouped by concern. The rule Lumey follows: **prefer boring, standard, well-supported libraries; avoid vendor lock-in at the seams.**

### Backend runtime & web
| Library | Why it's used |
|---|---|
| **TypeScript** | Static types across the whole codebase — catches whole classes of bugs before runtime. |
| **Express** | The de-facto Node web framework — minimal, ubiquitous, huge middleware ecosystem. |
| **Prisma** (`@prisma/client`, `prisma`) | Type-safe ORM + migrations. You write schema once; you get typed queries and versioned SQL migrations. |
| **PostgreSQL** | The database. Chosen for `FOR UPDATE SKIP LOCKED` (the queue), JSON columns, and rock-solid transactions. |
| **Zod** | Runtime schema validation — validates request bodies *and* the model's tool-call arguments. One library for both. |
| **jsonwebtoken** | Signs/verifies JWT access tokens (auth). |
| **bcrypt** | One-way password hashing (never store plaintext passwords). |
| **helmet** | Sets secure HTTP headers (CSP, HSTS…) with one middleware. |
| **express-rate-limit** | Rate limiting — throttles login/refresh/change-password to blunt brute force. |
| **cors**, **cookie-parser**, **dotenv** | Cross-origin rules, cookie parsing, env loading — standard plumbing. |
| **axios** | HTTP client for outbound calls (GitHub, OIDC). |
| **multer**, **pdfkit**, **@aws-sdk/client-s3** | File uploads, PDF generation, S3 storage. |

### Observability & standards
| Library | Why it's used |
|---|---|
| **pino** / **pino-http** | Fast **structured (JSON) logging** with automatic secret redaction. |
| **prom-client** | Exposes Prometheus metrics at `/metrics`. |
| **@opentelemetry/*** | Vendor-neutral tracing exported over OTLP — instrument once, send anywhere. |
| **@asteasolutions/zod-to-openapi** | Generates OpenAPI docs *from* the Zod schemas — the API contract can't drift from validation. |

### Testing & quality
| Library | Why it's used |
|---|---|
| **Vitest** | Fast unit/component test runner (Jest-compatible API, Vite-native). ~1,600 tests. |
| **vitest-mock-extended** | Deep, typed mocks of the Prisma client for DB-free service tests. |
| **supertest** | HTTP-level integration tests against the Express app. |
| **@vitest/coverage-v8** | Coverage gates in CI. |
| **@playwright/test** | End-to-end browser tests. |
| **@testing-library/react** + **jsdom** | Component tests that assert on rendered output, not internals. |
| **tsx** | Run TypeScript directly (dev + scripts) without a separate build step. |

### Frontend
| Library | Why it's used |
|---|---|
| **React** + **react-dom** | The UI framework. |
| **Vite** | The build tool/dev server — instant HMR, fast production builds. |
| **Tailwind CSS** (+ `clsx`, `tailwind-merge`) | Utility-first styling with semantic design tokens for the dual (light/dark) theme. |
| **@tanstack/react-query** | Server-state: caching, background refetch, and the **polling** that makes the board and live transcript update on their own. |
| **Zustand** | Lightweight client state (auth store, drawer store) — no Redux boilerplate. |
| **react-router-dom** | Client-side routing. |
| **react-hook-form** + **@hookform/resolvers** + **Zod** | Forms with schema validation shared with the backend's shape. |
| **recharts** | The dashboard charts (spend, latency, success rate). |
| **@dnd-kit/*** | Drag-and-drop for the kanban board. |
| **@tiptap/*** | Rich-text editor (comments, descriptions) with mentions. |
| **lucide-react** | The icon set. |
| **dompurify** | Sanitizes any user/model HTML before render — XSS defense. |
| **date-fns** | Date formatting (relative times). |
| **vite-plugin-pwa** | Progressive-web-app packaging (installable, offline shell). |

---

# Part IV — Glossary of the advanced / deferred concepts

These are the "worth going deeper" and "pending" topics. Short, honest definitions so the words aren't mysterious — Lumey doesn't use these *yet*, and the reasons are noted.

**Distributed event transports** (alternatives to the in-process bus, for when Lumey goes multi-node):
- **Kafka** — a durable, high-throughput distributed log. Events are retained and replayable; great for *volume* and streaming to external consumers. Heavy to operate. Overkill until you have real event volume.
- **NATS** — a lightweight, fast messaging system; simpler than Kafka, less retention by default.
- **Redis Streams** — a append-only stream inside Redis; middle-ground, easy if you already run Redis.
- **Temporal** — a **workflow engine**: you write "durable functions" and it handles retries, timers, and state across failures. It's a different *shape* than a bus — it owns the orchestration. Powerful for complex long-running workflows.
- **Lumey's actual next step:** Postgres **LISTEN/NOTIFY** or an **outbox table** — because Postgres is already there and it solves cross-process wake-ups with zero new infra.

**Advanced multi-agent patterns** (beyond today's hub-and-spoke):
- **Swarm** — many agents message each other freely. Flexible but prone to context pollution; mostly demo-ware for delivery work.
- **Tree** — agents spawn sub-agents recursively (a hierarchy). Lumey deliberately caps at depth-1 today.
- **Planner-worker** — one agent *plans* a task list, workers *execute* items. A natural next evolution of delegation.
- **Map-reduce** — fan the same operation across many items in parallel, then combine. Great for large sweeps (the parallel-delegation upgrade is a step toward this).

**Stronger sandbox isolation:**
- **Container** — OS-level isolation via Linux **namespaces** + **cgroups** + **seccomp** (dropped capabilities, resource caps, controlled egress). The pragmatic next step for untrusted execution.
- **microVM** (e.g. **Firecracker**) — a tiny, fast VM giving *kernel-level* isolation; used by serverless platforms. Heavier per run; the top isolation tier.
- **gVisor** — a user-space kernel that sits between containers and the host for extra isolation without a full VM.

**Cost governance & token budgeting** — Lumey has per-org/per-agent monthly ceilings + mid-run enforcement + per-request cost estimation; the deeper roadmap is chargeback/showback reporting and predictive budgeting.

**Fleet operations & incident response** — the operational runbook layer (on-call, alert routing, auto-remediation) that grows on top of the observability foundation once there's a real fleet to operate.

---

# Part IV.5 — The File Atlas (the source-of-truth code map)

*This is the "which file does what" map. For every major source file: its role in one line, and what it owns. If you remember one thing — **the agent runtime lives under `backend/src/modules/agent-runtime/`**, and everything reusable lives under `backend/src/services/`.*

```mermaid
flowchart TB
    subgraph API["🌐 API layer (routes → handlers)"]
        AR["agentRun.routes/handler"]
        GWR["gateway.routes/handler"]
        FLR["fleet · inbox · models routes"]
    end
    subgraph ORCH2["🚦 Orchestration"]
        RO["runOrchestrator.ts"]
        RQ["runQueue.service.ts"]
        RW["runWorker.ts"]
        RE["runExecutor.ts"]
        AREG["adapterRegistry.ts"]
    end
    subgraph ADAPT["🔌 Adapters (the RuntimeAdapter seam)"]
        NAT["adapters/native.ts"]
        REF["adapters/reference.ts"]
    end
    subgraph LOOPX["🤖 Runtime internals"]
        LC["loop/loopController.ts"]
        CTX["context/contextEngine.ts"]
        TR["tools/toolRunner.ts + builtins"]
        MC["model/httpModelClient.ts"]
        SBX["sandbox/worktreeSandbox.ts"]
    end
    API --> RO --> RQ --> RW --> RE --> AREG --> NAT --> LC
    LC --> CTX & TR & MC & SBX
    classDef a fill:#0ea5e9,stroke:#0369a1,color:#fff
    classDef o fill:#d97706,stroke:#92400e,color:#fff
    classDef ad fill:#7c3aed,stroke:#5b21b6,color:#fff
    classDef l fill:#059669,stroke:#065f46,color:#fff
    class AR,GWR,FLR a
    class RO,RQ,RW,RE,AREG o
    class NAT,REF ad
    class LC,CTX,TR,MC,SBX l
```

### 🚦 Orchestration & the durable queue — `backend/src/modules/agent-runtime/`
| File | Role — what it owns |
|---|---|
| `runOrchestrator.ts` | **The command surface.** `startRun` (enqueue), `cancelRun`, `pauseRun`, `resumeRun`, `answerClarification`, `decideApproval`. Owns the in-process-vs-durable branching and the lease-fencing that stops two servers running one run. |
| `runQueue.service.ts` | **The durable queue.** `claimNextRun` (the `FOR UPDATE SKIP LOCKED` claim, priority + org-cap ordering), `renewLease`, `releaseRun`, `recoverInterruptedRuns` (boot recovery + crash-loop dead-letter). |
| `runWorker.ts` | **The worker pool.** A fixed set of loops that claim → dispatch → release, heartbeat the lease, and free the slot the instant a run parks. |
| `runExecutor.ts` | **Error isolation.** Wraps one run's dispatch so a crash force-fails *that* run without taking down the worker; tracks in-process liveness (`isRunInflight`). |
| `adapterRegistry.ts` | **The runtime picker.** Maps an `adapterId` to a `RuntimeAdapter` (native / reference). |
| `runtimeAdapter.ts` | **The seam contract.** The `RuntimeAdapter` interface + `RunContext` — how the orchestrator talks to *any* runtime. |
| `agentScheduler.ts` / `services/agentScheduler.service.ts` | **Scheduled dispatch.** Periodically finds due tasks and enqueues runs (opt-in). |
| `events.ts` | The `run.*` event type definitions published on the bus. |

### 🔌 Adapters (the runtime seam) — `agent-runtime/adapters/`
| File | Role |
|---|---|
| `native.ts` | **Lumey's real runtime.** Composes model + tools + sandbox + context + loop into a run; handles durable resume (rehydrate transcript), memory preamble, per-repo setup, and wiring the HITL gates. This is *the* file where a run is assembled. |
| `reference.ts` | **The simulator.** A deterministic fake runtime (no model needed) so demos and tests work with zero model configured. Default adapter. |

### 🤖 The loop — `agent-runtime/runtime/loop/`
| File | Role |
|---|---|
| `loopController.ts` | **The agentic loop itself.** Turn management, tool dispatch (incl. parallel delegation), finishReason/empty/repeat guards, budget enforcement, park/resume, self-grading. The heart of the runtime. |
| `pauseController.ts` | In-memory pause flag; the loop parks at the next turn boundary. |
| `clarificationController.ts` | The channel a human's clarification answer travels to reach a live parked loop. |
| `rendezvous.ts` | A tiny promise-based one-shot handoff (used for approvals + wake-ups). |
| `inMemoryRecorder.ts` | A recorder for sub-agent loops (delegate) that don't persist to the DB. |

### 🧠 The model seam — `agent-runtime/runtime/model/`
| File | Role |
|---|---|
| `httpModelClient.ts` | **The model harness.** Raw-HTTP OpenAI-compatible client: deadline over the whole exchange, retries, streaming, typed errors, budget gate, flight-recorder hook. |
| `types.ts` | The neutral `ModelClient` / message / tool-call types every part of the loop depends on. |
| `modelProviders.ts` | The three tiers (LOCAL/SELF_HOSTED/FRONTIER) as redacted descriptors + selection logic. |
| `factory.ts` | Builds the concrete client for a tier from env; `routedModelClientForRun` applies routing + DB provider overlay + flight recorder. |
| `routingPolicy.ts` | **The gateway routing engine.** Match rules → ordered targets → explainable `RouteDecisionRecord`. |
| `modelHealth.ts` | TTL-cached tier probes (reachable / auth-failed / unreachable + latency). |
| `modelPricing.ts` | USD-micros pricing table for cost estimation. |
| `embeddingClient.ts` | Turns text into vectors for memory/recall. |
| `warmup.ts` | Pre-warms a cold local model. |
| `errors.ts` | Typed model errors (timeout, rate-limit, auth, protocol, budget) that decide retry-vs-fail. |

### 📦 Sandbox & tools — `agent-runtime/runtime/sandbox/` + `tools/`
| File | Role |
|---|---|
| `sandbox/sandbox.ts` | The `Sandbox` interface + `SandboxPathError` — the contract a container/microVM backend would also implement. |
| `sandbox/worktreeSandbox.ts` | **The workspace.** Git-worktree isolation, path/symlink guard, env allowlist, process-group kill, bounded read, WIP snapshot/restore for resume. |
| `tools/toolRunner.ts` | **The tool dispatcher that never throws** — every failure becomes `ok:false` data the model reads. |
| `tools/builtins.ts` | The core tools: `read_file`, `write_file`, `edit_file`, `list_dir`, `grep` (ReDoS-screened), `bash` (guardrailed). |
| `tools/finalize.ts` | The delivery tools: `run_tests`, `git_commit`, `open_pr` (SDLC-recording). |
| `tools/delegate.ts` | **Multi-agent.** Spins a fresh sub-agent loop with isolated context + tool subset + budget. |
| `tools/askHuman.ts` | The `ask_human` tool the loop intercepts to park for a clarification. |
| `tools/guardrails.ts` | Command guardrail policy (allowed binaries, deny patterns) for `bash`. |
| `tools/schema.ts` / `types.ts` | Tool definition shapes + Zod-to-model-schema conversion. |

### 📝 Context & memory — `agent-runtime/runtime/context/`
| File | Role |
|---|---|
| `contextEngine.ts` | **Prompt assembly under a token budget** — prefix-stable, context editing, compaction with summarizer fallback + hard recheck. |
| `systemPrompt.ts` | Builds the byte-stable system prompt (task, tools, operating rules). |
| `tokens.ts` | The token estimator (swap-in point for a real tokenizer). |

### 🔀 Git integration — `agent-runtime/runtime/git/`
| File | Role |
|---|---|
| `gitProvider.ts` | The `GitProvider` seam (neutral `openPullRequest`). |
| `githubProvider.ts` | GitHub implementation (push + REST PR, idempotent on "already exists"). |
| `githubAppAuth.ts` | GitHub App installation-token auth. |
| `referenceProvider.ts` | A no-network fake provider for tests/demos. |
| `workspace/repoWorkspace.ts` | Clones a project repo once into a per-project cache for worktrees. |

### 🧩 Kernel — `backend/src/kernel/`
| File | Role |
|---|---|
| `eventBus.ts` | The typed in-process pub/sub bus. |
| `registry.ts` / `manifest.ts` / `index.ts` | Module registration + the shared kernel wiring. |
| `events.ts` | Cross-module event type vocabulary. |
| `entitlements.ts` / `dbEntitlements.ts` | Per-tenant feature switches (env default, DB override). |

### 🛠️ Reusable services — `backend/src/services/` (the "business logic")
| File | Role |
|---|---|
| `agentRun.service.ts` | Run lifecycle: `createRun`, `transitionRun` (CAS state machine), steps, events, usage. |
| `runTranscript.service.ts` | **Durable transcript** save/load + park detection helpers. |
| `runClarification.service.ts` / `runApproval.service.ts` | HITL question/approval records. |
| `runInbox.service.ts` | The aggregated HITL inbox (all pending human actions). |
| `runReceipt.service.ts` / `receiptKeyring.service.ts` | **Governance receipts**: issue/verify + HKDF keyring + rotation + attestation export. |
| `runSdlc.service.ts` | **SDLC graph**: commits → PR → checks; merge completes the run. |
| `runRepoConfig.service.ts` | Per-repo setup commands + env refs for the sandbox. |
| `agentPolicy.service.ts` | **The policy engine**: allowlist, run + sub-agent budgets, versioned on every edit. |
| `agentMemory.service.ts` | Cross-run memory: record + recall (embeddings). |
| `agentScheduler.service.ts` | Finds due tasks and dispatches. |
| `gatewayPolicy.service.ts` / `gatewayAudit.service.ts` / `gatewayBudget.service.ts` | Route policies, the request flight recorder, and frontier spend ceilings. |
| `modelProviderConfig.service.ts` | **DB-backed provider connections** with AES-256-GCM-sealed keys + env overlay. |
| `organization.service.ts` | Tenant admin: org summary, `maxConcurrentRuns`, entitlements. |
| `sso.service.ts` / `scim.service.ts` | SSO callback flow + SCIM directory sync. |
| `githubIntake.service.ts` / `githubFeedback.service.ts` / `githubIntegration.service.ts` | Issue→task intake, review-comment feedback loop, PR/check state. |
| `taskPullRequestLink.service.ts` | Links a run's PR back to its task. |

### 🔭 Cross-cutting — `observability/`, `integrations/`, `lib/`
| File | Role |
|---|---|
| `observability/metrics.ts` | Prometheus `lumey_*` counters/histograms + `/metrics`. |
| `observability/tracing.ts` | OpenTelemetry spans over OTLP. |
| `observability/context.ts` | Trace-context propagation helpers. |
| `integrations/oidc.ts` | OIDC discovery + ID-token validation via JWKS. |
| `integrations/s3.ts` | Object storage (uploads, exports). |
| `lib/secretBox.ts` | **AES-256-GCM envelope encryption** for credentials at rest. |
| `lib/runLifecycle.ts` | The legal run state-transition table (`assertTransition`). |
| `lib/logger.ts` | Pino structured logging + secret redaction. |

### 🖥️ Frontend highlights — `frontend/src/`
| File | Role |
|---|---|
| `hooks/useAgentRuns.ts` | Run queries + mutations (start/pause/resume/cancel/answer/approve) with polling. |
| `hooks/useRunStream.ts` | The **SSE live stream** — invalidates run/transcript/HITL queries on every event. |
| `stores/runDrawerStore.ts` | Which run the board-side drawer is showing (Zustand). |
| `components/kanban/RunDrawer.tsx` | The board-side run control plane: timeline, live transcript, HITL, pause/stop, budget banner. |
| `components/tasks/RunsSection.tsx` | The task-detail run list + expanded trace + HITL panels. |
| `components/tasks/RunTranscriptPanel.tsx` | The **live, Claude-style transcript** viewer (autoscroll + Live badge). |
| `pages/admin/GatewayPage.tsx` | AI Gateway UI: routing policies, request log, spend, **provider connections**. |
| `pages/admin/GovernancePage.tsx` | Policy editor (run + sub-agent budgets) + version history + signing keys. |
| `pages/admin/ObservabilityPage.tsx` | Success rate / duration / queue / tokens dashboards. |
| `pages/admin/OrganizationPage.tsx` | Tenant admin incl. `maxConcurrentRuns` cap. |
| `pages/admin/FleetPage.tsx` / `HomeDashboardPage.tsx` | Fleet status + the cockpit dashboard. |
| `pages/admin/IdentityProvidersPage.tsx` | SSO/IdP admin. |

---

# Part IV.6 — Configuration reference (every `LUMEY_*` knob)

*The concepts above explain **what** each subsystem does. This is **how you turn them on** — the actual environment variables. All are optional with sane defaults; the full annotated list is in `backend/.env.example`. This is the "wire it up" cheat-sheet.*

### 🧠 The model tiers (the model seam & AI gateway)
This is the **"lumey frontier url" answer** — how you point Lumey at a model. Three tiers, each a small group of vars. You can also set these **per-organization from the Gateway UI** instead of env (keys sealed with AES-256-GCM, §16), and DB values overlay the env for that org.

| Variable | What it does | Example |
|---|---|---|
| `LUMEY_MODEL_BACKEND` | Which tier is the **default** when nothing more specific routes. | `local` \| `self-hosted` \| `frontier` |
| **LOCAL tier** (Ollama / llama.cpp — sovereign, no auth) | | |
| `LUMEY_LOCAL_MODEL` | The local model id (its presence = the tier is configured). | `qwen2.5-coder:14b` |
| `LUMEY_LOCAL_MODEL_URL` | The local endpoint. | `http://localhost:11434/v1` (Ollama default) |
| **SELF_HOSTED tier** (your vLLM / TGI box) | | |
| `LUMEY_SELFHOSTED_MODEL` | The model id your server serves. | `mixtral-8x7b-instruct` |
| `LUMEY_SELFHOSTED_URL` | Your server's OpenAI-compatible endpoint. | `https://gpu.internal:8000/v1` |
| `LUMEY_SELFHOSTED_API_KEY` | Optional bearer token for that server. | *(often empty)* |
| **FRONTIER tier** (a hosted gateway — key required) | | |
| `LUMEY_FRONTIER_MODEL` | The hosted model id. | `glm-4.6`, `anthropic/claude-sonnet-4.6` |
| **`LUMEY_FRONTIER_URL`** | **The hosted endpoint.** Point it at **OpenRouter or a LiteLLM proxy** to reach Claude/Gemini with one OpenAI-compatible key. | `https://openrouter.ai/api/v1` |
| `LUMEY_FRONTIER_API_KEY` | The frontier API key (**mandatory** for this tier — Lumey fails loudly rather than send an unauthenticated request). | `sk-or-...` |

> **The "how do I use a frontier model like Claude?" recipe:** set `LUMEY_FRONTIER_URL=https://openrouter.ai/api/v1`, `LUMEY_FRONTIER_API_KEY=<your OpenRouter key>`, `LUMEY_FRONTIER_MODEL=anthropic/claude-sonnet-4.6`, and `LUMEY_MODEL_BACKEND=frontier`. Because everything speaks the OpenAI-compatible format, **no per-vendor code is needed** — the gateway, budgets, and flight recorder all keep working. (See §10, §16.)

### 🎛️ Model behavior & the AI gateway
| Variable | What it does | Default |
|---|---|---|
| `LUMEY_MODEL_TIMEOUT_MS` | Per-request deadline (covers the whole exchange). | tier-specific (60s–300s) |
| `LUMEY_MODEL_CONTEXT_TOKENS` | **Prompt budget** = your model's context window minus reply headroom. Match it to the real model (Ollama silently truncates over-window prompts). | `24000` |
| `LUMEY_MODEL_FALLBACK` | `true` = health-probe the chosen tier and **fall through** to the next configured one if it's unreachable. | `false` |
| `LUMEY_MODEL_PRICING` | JSON pricing table (USD micros per 1k tokens) so cost is estimated per request; sovereign tiers cost 0. | *(unset = unpriced warning)* |
| `LUMEY_EMBED_MODEL` | The embedding model for memory/recall (§13). | *(unset = memory off)* |
| `LUMEY_CREDENTIALS_SECRET` | Master secret that **seals DB-stored provider API keys** (AES-256-GCM). | falls back to `JWT_ACCESS_SECRET` |

### 💰 Budgets & guardrails (agent budget)
Run-level and sub-agent budgets are **per-agent policy fields** edited in the **Governance UI** (`maxRunTokens`, `maxRunSteps`, `subAgentMaxTokens`, `subAgentMaxSteps` — §15), *not* env vars — because they're governance, versioned on every change. The one env knob here is the approval gate:

| Variable | What it does | Default |
|---|---|---|
| `LUMEY_APPROVAL_TOOLS` | Comma-separated tools that **require human approval** before running; empty string disables the gate. | `open_pr` |

Frontier **spend ceilings** (monthly, per org / per agent) live in the gateway's `ModelRoutePolicy.budgetRules` (§16), set from the Gateway page — not env.

### 📥 The durable queue & scheduler (orchestration)
| Variable | What it does | Default |
|---|---|---|
| `LUMEY_RUN_WORKERS` | **Worker pool size** — max runs executing at once (backpressure). | `2` |
| `LUMEY_RUN_LEASE_MS` | Lease duration; renewed at half this interval while a run executes. | `60000` |
| `LUMEY_RUN_POLL_MS` | Idle poll interval when the queue is empty. | `1000` |
| `LUMEY_SCHEDULER_ENABLED` | Master switch for **autonomous dispatch** (the agent scheduler). | `false` |
| `LUMEY_SCHEDULER_INTERVAL_MS` | How often the scheduler sweeps for due tasks. | `15000` |
| `LUMEY_SCHEDULER_BATCH` | Max runs dispatched per sweep. | `5` |

*(Per-org **`maxConcurrentRuns`** — the fairness cap — is a DB field on the Organization, set from the Org admin page, §7.)*

### 📦 Workspace, sandbox & GitHub (SDLC)
| Variable | What it does |
|---|---|
| `LUMEY_RUN_REPO_PATH` | Single-repo override for the sandbox (else a per-project clone is used). |
| `LUMEY_RUN_REF` | The git ref to base worktrees on. |
| `LUMEY_TEST_CMD` | The command the `run_tests` tool runs (e.g. `npm test`). |
| `LUMEY_SETUP_*` | Prefix for setup-command env refs (only `LUMEY_SETUP_`-prefixed host vars can be mapped into a sandbox — a privilege-escalation guard, §11). |
| `LUMEY_GITHUB_TOKEN` | Personal-access-token fallback for GitHub. |
| `LUMEY_GITHUB_APP_ID` / `LUMEY_GITHUB_APP_PRIVATE_KEY` | GitHub App credentials (preferred over a PAT). |
| `LUMEY_PR_BASE` | The base branch PRs target. |

### 🔐 Governance, identity & observability
| Variable | What it does |
|---|---|
| `LUMEY_RECEIPT_SECRET` | Master secret for the receipt keyring (HKDF-derived signing keys, §21). Falls back to `JWT_ACCESS_SECRET`. |
| `LUMEY_SCIM_TOKEN` | Bearer token that gates the SCIM directory-sync endpoint (§20). |
| `LUMEY_METRICS_TOKEN` | Optional bearer protecting the Prometheus `/metrics` scrape endpoint (§24). |
| `LUMEY_DISABLED_MODULES` | Comma-separated modules turned off by default (the env fallback under DB entitlements, §5). |

**The takeaway:** the *model connection* (including your frontier URL) is env or the Gateway UI; *budgets and policy* are the Governance UI (versioned); *spend ceilings and routing* are the Gateway UI; *fairness caps* are the Org admin page. Everything sensitive (keys, secrets) is sealed or derived, never returned by an API.

---

# Part IV.7 — Other built capabilities (so nothing is missed)

*Smaller-but-real features that don't need a whole chapter but should be on the map.*

- **Best-of-N attempts.** `POST /tasks/:id/runs` accepts `attempts` (1–3). Lumey dispatches that many **independent** runs of the same task — each gets its own branch/worktree/PR by construction, so they never collide — and the self-grade on each is the comparison signal. Handler: `agentRun.handler.ts`. Keyword: **sampling / best-of-N**.
- **Eval harness (`npm run eval`).** `backend/scripts/eval-runtime.ts` replays scripted agent sessions through the **real production loop** (LoopController + ToolRunner + Sandbox + ContextEngine — everything but the model is real) and grades each against explicit expectations (final state, workspace mutations, refusals). It's a **regression eval** today (the "model" is a script, so it pins runtime behavior) and becomes a **quality eval** the moment you point it at a live model — zero harness changes. Keyword: **evals, golden tests, regression harness**.
- **Agent scheduler (autonomous dispatch).** `agentScheduler.service.ts` + `agentScheduler.ts` — an opt-in periodic sweep (`LUMEY_SCHEDULER_ENABLED`) that finds due tasks and enqueues runs without a human clicking "Run." This is the seed of **autonomous operation**. Keyword: **cron sweep, autonomous agents**.
- **Model warmup.** `runtime/model/warmup.ts` — pre-warms a cold local model (a first Ollama call can take ~30s to load weights) so the first real turn isn't penalized. Keyword: **cold start**.
- **Agent knowledge packs.** `services/agentKnowledgePack.service.ts` — curated context bundles an agent can be given for a domain (beyond per-run memory). Keyword: **knowledge base, grounding**.
- **Reference adapter / simulator.** `adapters/reference.ts` — a deterministic no-model runtime so the entire product (board, dashboards, HITL, receipts) works in demos and tests with **zero model configured**. This is why ~1,600 tests run without a GPU. Keyword: **test double, deterministic simulator**.
- **`/metrics` auth + OpenAPI.** The Prometheus endpoint can be bearer-protected (`LUMEY_METRICS_TOKEN`); the whole API is documented via **OpenAPI generated from the Zod schemas** so the contract can't drift from validation. Keyword: **OpenAPI, contract-first**.

---

# Part V — Your learning curriculum

A map of every topic against where it stands, so you always know the next thing to learn.

### ✅ Completed (built and understandable in Lumey today)
1. **AI agent vs chatbot** — §1
2. **Agent runtime / the loop** — §3, §4
3. **Kernel** — §5
4. **Event bus (in-process JS pub/sub)** — §6
5. **Orchestrator (current control-plane shape)** — §7
6. **Runtime vs orchestrator vs harness vs sandbox** — §2
7. **Model seam (local / self-hosted / frontier)** — §10
8. **Sandbox basics (worktree/process isolation)** — §11
9. **Loop management (turns, parking, resume, loop prevention)** — §4
10. **Subagents & delegation (hub-and-spoke)** — §14
11. **Worker budgets** — §15
12. **Guardrails (tools, approvals, policy limits)** — §15
13. **Human-in-the-loop** — §17
14. **Hallucination prevention** — §18
15. **AI gateway basics** — §16
16. **Observability basics + Prometheus/Grafana/OTel roles** — §24
17. **Multi-tenant identity** — §19
18. **SSO / SCIM basics** — §20
19. **Governance & policy engine basics** — §15, §21

### ✅ Also now covered deeply (the "worth going deeper" list — Lumey has the real thing)
- **AI gateway advanced** (routing policy, budgets, explainable decisions, encrypted providers) — §16
- **Governance deep** (receipt signing, attestation, policy versioning) — §21
- **Durable queue & worker lease model** — §8
- **Durable transcript & checkpointing** — §9
- **Run resume architecture** — §4, §9
- **Memory & context engine, retrieval/embeddings** — §13
- **SDLC graph & provenance** — §22
- **GitHub/PR/check integration** — §23
- **Supply-chain security (Dependabot/CodeQL/SBOM/provenance/signing)** — §25
- **Observability instrumentation plan** — §24

### 🔜 Current module (the one live, unproven mile)
- **Live hosted-model end-to-end run.** Everything is verified by ~1,600 tests, the eval harness, and green CI — the last step is pointing a real Ollama/vLLM endpoint (or OpenRouter for frontier) at it and watching a run go start-to-finish. This is deliberately last.

### 📚 Next modules (natural build order, all deferred on purpose)
1. **Full fleet orchestrator** — priority + org caps are the first two steps (§7); next: fair-share scheduling, worker autoscaling, cross-node placement.
2. **Container sandbox** — the stronger isolation backend behind the same `Sandbox` interface (§11).
3. **Distributed/durable event bus** — Postgres LISTEN/NOTIFY first, behind the existing `bus` seam (§6, Part IV).
4. **Advanced multi-agent** — planner-worker and map-reduce patterns on top of delegation (§14, Part IV).

### 🧭 Remaining to learn (the frontier — glossary in Part IV)
- Distributed transports in depth: **Kafka, NATS, Redis Streams, Temporal**
- **microVM / Firecracker / gVisor** isolation models
- **Grafana dashboard design + alerting runbooks + SLOs**
- **Cost governance** reporting (chargeback/showback), predictive budgeting
- **Fleet operations & incident response** model

---

## The one-paragraph summary

Lumey is an **agent** (a model in a **loop** with **tools**) that does real software delivery inside an **isolated sandbox**, driven by a **durable, leased queue** so runs survive crashes, talking to **any OpenAI-compatible model** through a **seam** and an **AI gateway** that routes/budgets/logs every call, kept honest by **human-in-the-loop** gates, **guardrail policies**, **tamper-evident receipts**, and full **observability**, all inside a **multi-tenant** boundary with **SSO/SCIM** and a hardened **supply chain**. It's honestly an *early-stage control-plane orchestrator with an in-process bus* — not a distributed fleet — but every seam is placed so each upgrade slots in without a rewrite. That "the seams are in the right place" property is the real test of whether an early design is sound. Lumey passes it.

---

*Generated as a living document. Sections map directly to files under `backend/src/modules/agent-runtime/`, `backend/src/services/`, `backend/src/kernel/`, and `backend/src/observability/`. When in doubt, the code is the source of truth — the file paths in each section are your entry points.*
