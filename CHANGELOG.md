# Changelog — Lumey

An enterprise-grade, modular, **agentic** software-engineering platform: AI agents
pick up kanban tasks, write & test code, open PRs, and tag humans for review —
with an in-house runtime and SDK built **from scratch, no external agent SDK**.

This log is the single source of truth for *what we've built and why*. Milestones
ship incrementally — each one tested, documented, committed, and (from M2.9 on)
pushed to `saipreethamvudutha/lumey`. Per-module detail lives in
[`docs/modules/`](docs/modules/); the build plan + decision record is
[`docs/architecture/in-house-sdk-and-runtime.md`](docs/architecture/in-house-sdk-and-runtime.md);
illustrated guides:
[runtime](docs/architecture/lumey-runtime-sdk-guide.md) ·
[SDK](docs/architecture/lumey-sdk-guide.md).

Format note: ✅ done · ⏳ next. Commit hashes in parentheses.

---

## 1.0.0 (not released yet) — a team that lives on your computer

- **The Lumeys** — ten agents with their own look, role, tools and limits, and a workspace that shows what each one is really doing. Make your own agents and teams. See [`docs/AGENTS_GUIDE.md`](docs/AGENTS_GUIDE.md).
- **People oversee agents** — every agent can have an overseer, who picks its model and skills, decides whether it may move cards, and hears when it needs someone. *My agents* shows theirs; *While you were away* shows everything agents did since you last looked, straight from the record.
- **Talk to agents while they work** — write to an agent on its card with @ and its name, or from a mission. It reads you before its next step, answers on the card, and changes course. Finished work can be sent back the same way. A message never approves anything and never widens what an agent may do.
- **Take over and hand back** — stop the agents, finish the hard part yourself in your editor or the browser, and hand it back. They carry on from your changes. See [`docs/AGENTS_GUIDE.md`](docs/AGENTS_GUIDE.md#take-over-and-hand-back).
- **Comments on lines** — say what to change on the line itself, and see which of those lines the next round changed.
- **Agents that learn** — corrections become drafts of skills. The overseer approves each one.
- **Email and Slack** — an agent that waits reaches you outside Lumey, and an action can be allowed or refused from Slack. See [`docs/modules/ALERTS.md`](docs/modules/ALERTS.md).
- **Several paid providers, budgets and rate limits** — more than one provider side by side; caps on money, tokens and requests for a project, team, person or agent; and who used what. See [`docs/modules/MODEL-ROUTING.md`](docs/modules/MODEL-ROUTING.md#several-providers-at-a-time).
- **Unfinished work survives** — on a server without a git identity, an interrupted run lost its uncommitted changes. It no longer does.
- **No silent model changes** — where you choose a model, Lumey tells you when a gateway rule will use another one.
- **Every card move is recorded** — who or which agent, from where, to where, when, why, and which run. The record cannot be edited. Agents move cards only while a person allows it, and never to Done.
- **Skills by anyone on the staff** — write a skill, give it to agents, keep every version. A skill guides an agent and never widens what it may do.
- **Agent observability** — how each agent's runs end, which tools fail it, which model suits it, and what to change, with the counts behind each piece of advice.
- **Organizations kept apart** — user administration and portfolio numbers no longer reach across organizations.
- **Missions** — give a team a goal: plan, parallel work in separate git worktrees, tests run by Lumey, fixes, independent review, your decision. Limits for tokens, runs and time. A mission survives a restart.
- **Proof, not promises** — a step is not done while its file is missing or cannot be read, and finished code is run against examples made from the goal alone, because tests can agree with the bug they should catch. An agent that says it changed something when no file changed is asked again, and if nothing changes, you are told.
- **MCP both ways** — connect MCP servers for your agents, or let another AI client hand work to your team. See [`docs/MCP.md`](docs/MCP.md).
- **Local models** — hardware detection, suggestions that fit, download with one click, Ollama's own protocol, warm-up, and a paid API only when you allow it.
- **Install** — `npm run setup`, `npm start` and `npm run doctor`.
- **Help for small models** — code that was shown but not written is asked for as a file, whole files are asked for when small edits keep failing, questions asked before any work go back, a question asked twice gets its earlier answer, a model stuck repeating itself is asked to go on differently, exact import fixes are named, and new JavaScript projects get one code style.
- **Removed** — the simulated runtime, the simulated pull requests and the reference agent. Lumey now says when no model or repository is connected.
- **Late messages are acted on** — a message that reached an agent as it finished stayed unread. The agent now goes back for it, or you are told that it came too late.
- **Missions that start together** — two of them in a new project no longer trip over creating its repository.
- **Fixed on Windows** — two path bugs, and git is tried again when Windows was too short of memory to start it.
- **Private by default** — the server answers only this computer unless you set `HOST` or run in production, and no page loads fonts or scripts from other sites.

## Agent hardening and open-source preparation

- **OWASP review** — each agentic and LLM risk, its control, test and open gap: [`docs/security/OWASP.md`](docs/security/OWASP.md).
- **Prompt injection** — untrusted text never gets the system role and is fenced; suspicious tool output is flagged; GitHub feedback counts only from people with write access.
- **Secrets** — the server's own secrets and common key formats are removed from tool output.
- **Command check** — every command on a line is checked, not only the first.
- **Identity** — agents cannot approve, answer or change limits; runs and policies cannot cross organizations; disabling an agent stops its running work.
- **Durability** — a run whose server stops or crashes continues from its transcript on another server.
- **Honeypots and host git isolation** — see [`docs/security/SANDBOX.md`](docs/security/SANDBOX.md).
- **Deployment** — Node 24; the image gains git and a health check and loses build tools; dependency security updates, including zod 4 and React Router 7 (`npm audit` is clean); `LUMEY_API_RATE_LIMIT` adjusts the API rate limit.
- **License** — Apache-2.0, with a [`NOTICE`](NOTICE) crediting the creator. Packages are now `@lumey/*`, the default organization's slug is `default` (migrated in place), and the log field `service` is `lumey-api`.
- Removed internal documents; demo data now uses invented people, customers and projects. The demo admin is `admin@example.com`.

---

## Foundation (M0–M1) — the kernel & first modules

- **M0 — Kernel** ✅ `496341c` — `ModuleRegistry` (dependency-graph validation,
  entitlement gating, mount + boot), `EventBus` (typed in-process pub/sub),
  `ConfigEntitlements`; **comments** as the first capability module.
- **M1 — Modules & agent control plane** ✅ `929cdf5`, `8819622`, `52bbc48` —
  **notifications** as the 2nd module (subscribes to `comment.created`); the
  agent **Definition-of-Ready** gate; **mixed assignment** (human / named agent /
  agent pool, atomic claim).
- Lean-down to the agentic core ✅ `82c9e21`, `fe9bbe7` — removed
  company-specific features; zero dead code.

## Part A — the Agent Runtime (in-house, behind a seam)

The engine that *executes* a run. Built from scratch as the `native` runtime
behind a stable `RuntimeAdapter` seam, with a deterministic `reference` simulator
covering the UI throughout.

- **M2.1 — Run model** ✅ `e624ff0` — `AgentRun`/`RunStep`/`RunEvent`, a validated
  lifecycle state machine, and a runtime-neutral run service emitting the trace.
- **M2.2 — RuntimeAdapter seam** ✅ `cef1eb7` — the firewall + the `reference`
  adapter (deterministic simulator) + registry + orchestrator. Decision to build
  in-house locked in (`b1031de`).
- **M2.3 — Start-run API + live trace UI** ✅ `86da916` — dispatch an agent and
  watch the run trace; verified in-browser.
- **M2.4 — ModelClient** ✅ `3478505` — model-agnostic inference over raw HTTP
  (OpenAI-compatible; local *or* frontier), typed errors, retry/timeout, tool
  calls, streaming. No vendor SDK.
- **M2.5 — ToolRunner + Sandbox** ✅ `c7301d6` — the agent's guarded, isolated
  hands: git-worktree workspace (path-contained, bounded exec), guardrailed
  tools, errors-as-data.
- **M2.6 — ContextEngine** ✅ `e3a9c9f` — token efficiency: prefix-stable
  assembly, context editing, budget compaction.
- **M2.7 — LoopController → `native` adapter** ✅ `2312927` — composes Model +
  Tools + Sandbox + Context into the agentic loop with step/token safety rails;
  the in-house runtime executes end to end.
- **M2.8 — Finalize tools + repo-aware workspace** ✅ `6aabe5c` — `run_tests`,
  `git_commit` onto a per-run branch; runs operate on a real checkout.
- **M2.9 — open_pr + PR linking** ✅ `f65c762` — the GitProvider seam +
  `referenceGitProvider`; opens a PR and links it to the task (Linked PRs).
- **M2.10 — real `github` provider** ✅ `65ec146` — pushes the branch + opens a
  real PR via the REST API; token redacted from output.
- **M2.11 — run usage & cost** ✅ `232fa5a` — token usage captured on the run,
  surfaced via API + SDK; cost derived from a current pricing table.
- **M2.12 — per-project repo config** ✅ `29646f7` — PRs target each project's
  own repo (resolved from its GitHub integration); `defaultBranch`.
- **M2.13 — workspace clone management** ✅ `57cb3d0` — clone the project repo
  into a per-project cache, worktree from it; token never persisted to disk.
- **M2.14 — background execution** ✅ `caaa263` — runs execute detached (request
  returns QUEUED immediately); error isolation; adapter-aware cancel via
  `adapterId`; restart reaper.
- **M2.15 — GitHub App installation-token auth** ✅ `581db93` — short-lived,
  auto-rotating tokens (RS256 JWT → installation token, cached) preferred over a
  PAT.
- **M2.16 — cross-run memory** ✅ `9705890` — the runtime recalls prior project
  learnings into a stable context preamble and records run summaries;
  `capabilities().memory = true`.
- **M2.17 — Outcomes** ✅ — the agent grades its result vs the acceptance
  criteria and revises before requesting review (bounded by `maxRevisions`);
  `capabilities().outcomes = true`.
- **M2.18 — multi-agent** ✅ — the lead `delegate`s focused sub-objectives to
  worker sub-agents (orchestrator-worker / hub-and-spoke) with **isolated
  context**, the shared sandbox, bounded budget, and no-recursion guardrails;
  `capabilities().multiAgent = true`. **Native caps now all on: self-hosted ✓ ·
  memory ✓ · outcomes ✓ · multi-agent ✓.**
- **M2.19 — semantic RAG (local embeddings)** ✅ — memory recall upgraded from
  recency to **cosine similarity over local embeddings** (`nomic-embed-text` via
  Ollama, 768-dim): an `EmbeddingClient` (raw HTTP, local-only) + `lib/vector`
  (cosine / rank); the native adapter embeds the task to recall *relevant*
  learnings and embeds the summary on record. Degrades to recency when no
  embedding model is set. Verified live (0.70 same-meaning vs 0.37 unrelated).

## Part B — the Platform SDK (in-house, schema-first)

The typed client agents & integrations use to talk to Lumey. One contract →
TypeScript *and* generated Python, with a drift guard.

- **M3.1 — SDK TypeScript core** ✅ `a8ace1b` — schema-first contract (zod →
  inferred types), typed errors, idempotent writes, resilient transport,
  `tasks.next` / `runs.start|list|get|cancel`; verified end-to-end live.
- **M3.2 — Python codegen + more** ✅ `0b5b1d7` — generated dependency-free
  Python client; operations manifest + drift guard; resumable `runs.events`
  stream; illustrated SDK guide.
- **Run usage in the SDK** ✅ (with M2.11) — token fields + `runs.usage` with
  cost estimation; Python regenerated.

## Live verification

- **First live `native` run on a local model** — Ollama + `qwen2.5-coder:7b`,
  wired via `LUMEY_LOCAL_MODEL` (no code change — just config, proving the
  model-agnostic seam). A real run drove the loop end to end and the **Outcomes
  grade→revise loop was visible in the trace** (self-grade FAIL → revise →
  self-grade PASS → request review). Confirmed: small local models narrate tool
  use under complex prompts (a model-quality limit, not a runtime one) — a
  frontier model resolves it via the same seam.
- **Fix surfaced by the run:** local models default to a **300s** request
  deadline (a 7B cold-load alone is ~30–60s); env-override `LUMEY_MODEL_TIMEOUT_MS`.

## Enterprise hardening — Phase 1 (Glass Cockpit)



- **P1.1 — SSE live run trace** ✅ — runs are no longer a polled black box. A
  **single-use, ~30s, run-scoped stream ticket** (minted over the Bearer-authed
  `POST …/stream-ticket`) authenticates a browser `EventSource` (which can't send
  headers); `GET …/stream` forwards the run's `run.*` bus facts **signal-only**
  (the client refetches the authoritative detail), with heartbeats + idempotent
  teardown on disconnect/terminal/cap. Frontend `useRunStream` live-invalidates
  the React Query caches + shows a "● live" pill; re-mints on reconnect (the
  ticket is single-use). Verified live end-to-end (events streamed as they
  happened; ticket replay → 401).
- **P1.2 — run pause/resume** ✅ — control follows visibility: a human can now
  **suspend a run in place and resume it**, not just kill it. A new `PAUSED`
  lifecycle state (`RUNNING ↔ PAUSED`) backs a **cooperative** suspend — a
  `PauseController` parks the agentic loop at its next *turn boundary* with the
  transcript + sandbox kept alive in memory, so resume continues exactly where it
  left off (a cancel still wins over a pause, so it never strands the loop).
  Orchestrator `pauseRun`/`resumeRun` flip the loop flag then move the DB
  (RUNNING-first on resume, so every later transition stays legal); guarded to a
  run that is RUNNING, **in-flight on this server**, and on a runtime that can
  suspend (the fire-and-forget `reference` adapter declines). The boot reaper now
  also fails interrupted `PAUSED` runs (their state is in-memory only). Wired
  through the SDK enum + Python, and the FE (Pause/Resume buttons + a "Paused"
  pill). Verified by mock-model loop tests (parks → resumes; cancel beats pause)
  + lifecycle/orchestrator/reaper units.

## Enterprise hardening — Phase 2 (Human-in-the-Loop)

Module guide: [`docs/modules/HUMAN-IN-THE-LOOP.md`](docs/modules/HUMAN-IN-THE-LOOP.md).

- **P2.1 — clarification round-trip** ✅ — the first *two-way* collaboration: the
  agent can **ask a human a question mid-run and continue with the answer**. A new
  lead-only `ask_human` **control tool** is intercepted by the loop (never
  dispatched to the sandbox): it opens a `RunClarificationRequest` (PENDING),
  parks the run on **AWAITING_INPUT** via a `ClarificationController` (transcript
  + sandbox alive in memory, like pause but carrying an answer back), and on a
  human answer injects it as the tool result and resumes (AWAITING_INPUT →
  RUNNING). The human answers over `POST …/clarifications/:id/answer`, which wakes
  the parked loop **first** then persists ANSWERED (so a dead/raced run is
  rejected before it's marked answered); a cancel while waiting resolves the wait
  and finishes CANCELLED. The boot reaper now also fails interrupted
  AWAITING_INPUT runs and cancels their open questions. FE: the run card shows the
  agent's question with an inline answer box (live via the SSE invalidation).
  Verified by mock-model loop tests (ask → park → answer → resume; cancel-while-
  waiting → CANCELLED) + service/orchestrator units; backend boots with the new
  routes registered (401/403 gated, not 404).
- **P2.2 — approval gate** ✅ — a human checkpoint *before* the agent does
  something outward. Before a high-risk tool call (default `open_pr`, configurable
  via `LUMEY_APPROVAL_TOOLS`) the loop opens a `RunApprovalRequest` and parks on
  AWAITING_INPUT: **approve** → the action runs; **reject** → it is refused with an
  `ok:false` result carrying the reason, and the agent continues and picks another
  path. The gate lives in the loop's per-call execution (`runTools`), so *any*
  tool can be gated. Built on a shared `Rendezvous<T>` parking primitive — the
  clarification controller was refactored onto it too, so there's one mechanism,
  not two. `POST …/approvals/:id/{approve,reject}` wakes the loop first then
  persists the decision (raced/dead run rejected before being marked decided); the
  reaper cancels open approvals on restart. FE: an Approve/Reject panel (with
  reason) on the run card, live. Verified by mock-model loop tests (approve→runs;
  reject→refuses + feeds reason back; cancel-while-waiting→CANCELLED) +
  service/orchestrator units; backend boots with the routes registered.
- **P2.3 — HITL Inbox** ✅ — the cross-task view that makes the collaboration loop
  usable at team scale: one place listing **every run waiting on a human** —
  PENDING clarifications *and* approvals — oldest-wait first, each with its
  project/task context and an inline action (answer / approve / reject). Backend
  `runInbox.service` + `GET /api/v1/inbox`, scoped server-side to what the viewer
  may see (agent work → gated by the agent-visibility allowlist, then by
  `project.view_all` or project membership). FE `/agent-inbox` page + a sidebar
  entry; acting resumes the run and drops the item. Verified by service units
  (visibility gate, oldest-first merge, project scoping) + **live in the browser**
  (real data: the date-library question + the `open_pr` approval, both
  actionable). First feature shown via the new local-demo loop.

## Enterprise hardening — Phase 3 (SDLC graph)

Module guide: [`docs/modules/SDLC-GRAPH.md`](docs/modules/SDLC-GRAPH.md).

- **P3.1 — run → commits → PR → checks pipeline** ✅ — turns "a PR was opened"
  into a living view of the agent's delivery from edit to merge, on the task card.
  New `RunCommit` / `RunPullRequest` / `RunCheck` entities populated from two
  sources: the agent's finalize tools as they fire (`git_commit` records a commit;
  `open_pr` records the PR alongside the existing task link) and **GitHub
  webhooks** — a new `check_run` branch attaches CI status to the run's PR (matched
  by run branch, scoped to the project, idempotent on the check id), and the
  `pull_request` webhook now also keeps the run PR's state current. All idempotent
  so replays/retries never duplicate. `GET …/runs/:runId/sdlc` assembles the
  chain; a polished **Delivery pipeline** strip on the run card renders
  `commits → PR (state badge) → checks` with status colours (green pass / red
  fail / amber running), each clickable to GitHub, live via the SSE invalidation.
  Verified by service units (record/assemble + the `check_run` mapping & scoping)
  + **live in the browser** (commits → PR #142 → 4 CI checks: 2 passed · 1 failed ·
  1 running).

## Enterprise hardening — Phase 4 (Governance)

Module guide: [`docs/modules/GOVERNANCE.md`](docs/modules/GOVERNANCE.md).

- **P4.1 — RunReceipt** ✅ — the governance answer to "prove what this run
  *actually* did". When a run comes to rest (AWAITING_REVIEW or terminal) a bus
  subscriber issues a **tamper-evident receipt**: an immutable snapshot — identity,
  outcome, timing, token usage, and the work it produced (steps + step-type
  breakdown, commits, PR, checks passed/failed) — hashed into a `digest`
  (**HMAC-SHA256** when `LUMEY_RECEIPT_SECRET` is set, SHA-256 otherwise) over a
  canonical (key-sorted) serialization, so any later edit to the stored snapshot
  is detectable. Upserted each rest, so a resume-then-rest refreshes it. Cost is
  deliberately absent — the platform measures **tokens** (the honest, model-
  agnostic unit; local-first). `GET …/runs/:runId/receipt` returns the receipt
  with a recomputed-on-read **`verified`** flag. FE: a "Run receipt" certificate
  panel on the run card (Verified/Tampered badge, key facts, copyable digest).
  Verified by service units (snapshot assembly + **tamper detection**: edit the
  content → `verified:false`) + **live in the browser** (Verified · sha256 ·
  23,552 tokens · 4m 12s · 2 commits · PR #142 · checks 2✓ 1✗).

- **P4.2 — AgentPolicy + Budget + circuit breaker** ✅ — the receipt's mirror
  image: it proves what a run *did*; the policy controls what an agent is
  *allowed* to do. A per-agent `AgentPolicy` carries a **kill-switch** (a disabled
  agent can't start runs — enforced in `startRun`), a **tool allowlist** (least
  privilege: the native adapter filters the advertised toolset to it, and the
  loop refuses any denied call with an unmistakable "Blocked by policy: x" trace
  entry — defence in depth), and **per-run token/step ceilings** (the circuit
  breaker, fed into the loop budget). Absent ⇒ unrestricted (backward-compatible).
  `GET/PUT /agents/:id/policy` (read = `user.view`, write = `user.edit`). FE: a
  "Governed by policy" panel on the run card (tool count + caps + model chips,
  allowlist), and the blocked-tool step renders in the live trace. Verified by
  service units (defaults/mapping/validation) + loop units (denied tool → blocked
  step, allowed tool runs) + orchestrator unit (kill-switch) + **live in the
  browser** (bash blocked; 9 tools · 60k token cap · 18 step cap).

- **P4.3 — Activity.actorType (audit attribution)** ✅ — closes Phase 4: every
  activity-log entry now records whether a **HUMAN or an AGENT** performed it,
  captured at write time in `logActivity` (derived from the actor, or passed
  explicitly from a known agent path). This is the **immutable audit fact** — kept
  deliberately distinct from the actor's *current* `user.userType` (used for
  access-masking): it stays correct even if the user is later retyped or deleted,
  and is **indexed** so "every agent-initiated action" is a cheap compliance
  query (no join). Backfilled for existing agent rows. The activity feed surfaces
  it as a "🤖 agent" badge next to the actor. Verified by service units
  (explicit / derived / default-on-missing / transactional) + **live in the
  browser** (Lumey Agent · agent · commented on / moved a task).

## Enterprise hardening — Phase 5 (Fleet & model routing)

Module guide: [`docs/modules/MODEL-ROUTING.md`](docs/modules/MODEL-ROUTING.md).

- **P5.1 — 3-option model router** ✅ — the sovereign, local-first model strategy
  made first-class, all behind the one `ModelClient` seam. A provider registry
  reads the deployment env into three tiers — **LOCAL** (Ollama/llama.cpp, air-gap,
  zero cost, the default direction) → **SELF_HOSTED** (OSS on vLLM/TGI) →
  **FRONTIER** (a controlled, opt-in gateway, API-key-gated) — and routes each run:
  an agent's **policy model** (`AgentPolicy.model`, P4.2) wins if its tier is
  configured, else the default tier, else the first configured in priority order
  (sovereign first, frontier last). Pure, tested selection; the native adapter now
  builds its model via `modelClientForContext({ preferredModel })`. `GET
  /models/providers` returns **redacted** descriptors (status + which is default,
  never a key or credentialed URL). FE: a polished **Models** admin page (the three
  tiers, configured/default badges, model + endpoint). Verified by provider/router
  units (priority order, backend-hint fallback, preferred-model match, credential
  redaction) + factory routing units + **live in the browser** (all three tiers
  configured, local default, no key leak).

- **P5.2 — Fleet dashboard** ✅ — finishes Phase 5: the operator's cross-system
  view of the agent fleet. `fleet.service` aggregates `AgentRun` into a rollup —
  active/total/24h counts, total tokens, lifecycle distribution by status, and a
  **per-agent** breakdown (runs · active · failed · tokens) — plus a recent-runs
  list (task/agent/model/tokens), filterable by status. `GET /fleet/overview` +
  `/fleet/runs`, scoped server-side (agent-visibility + project membership, like
  the inbox). FE: a polished **Fleet** admin page (stat cards, lifecycle strip,
  agents table, runs table) that polls to stay roughly live. Verified by service
  units (visibility gate, project scoping, aggregation math) + **live in the
  browser** (14 runs · 12 active · 2 failed · 39,401 tokens).
- **P5.3 — model connectivity check** ✅ — a "Test connection" probe per tier, so
  you can verify a new endpoint + key *before* committing a run to it (exactly
  what you do after pasting a GLM key). `probeProvider` does the cheapest request
  (a GET on the OpenAI-compatible `/models`, no tokens generated) against the real
  configured endpoint and classifies the result: **healthy / reachable / auth_failed
  / unreachable** + latency. `POST /models/providers/:id/check` (admin) — no SSRF
  surface: only server-configured tiers are probed, by id, never a caller URL.
  FE: a "Test connection" button + status chip on each Models card. Verified by
  units (2xx/401/403/404/timeout/not-configured, correct URL + bearer) + **live**
  (Ollama → unreachable; GLM @ z.ai with a bad key → auth_failed · HTTP 401 · ~0.8s).
  Also the foundation for a health-probed router fallback.
- **Docs: screenshots are now committed assets, not prose.** Added a reproducible
  Playwright capture script (`docs/scripts/capture-screenshots.mjs`) that drives
  the running app and saves real PNGs into `docs/modules/images/`, embedded with
  detailed captions across the module guides (Fleet, Models, SDLC, Governance,
  HITL). Re-runnable whenever the UI changes — the docs show the actual product.

## Enterprise hardening — Phase 6 (Packaging)

- **P6.1 — README rewrite + env docs** ✅ — the README still described the old v1 PM
  tool (kanban + leave + CMS), underselling the agentic product. Rewritten as
  Lumey's front door: the pitch, the three differentiators, an illustrated
  capability tour linking the module guides, a corrected quick start, and a
  "connect your models" example (incl. GLM-4.6 via z.ai). All 23 links verified.
  The agent-runtime env (3 model tiers, approval gate, receipt signing, GitHub) is
  now documented in `backend/.env.example`.
- **P6.2 — Audit export** ✅ — a downloadable, compliance-grade export of the
  activity log. `audit.service` reads the log (with the immutable `actorType`,
  P4.3) into a flat, **scoped** (admin → project membership), **date-windowed**
  table and serializes RFC-4180 CSV — with **spreadsheet formula-injection
  neutralized** (`=+-@`-leading fields are quote-prefixed). The agent-visibility
  directive holds even here: a viewer who can't see agents gets no agent rows.
  `GET /audit/export?format=csv|json` (admin) downloads as a file; an **Export
  audit log** button sits on the Fleet console. Verified by service units (scoping,
  agent masking, CSV quoting + injection) + **live** (CSV with `actorType` columns).
- **P6.3 — SBOM in CI** ✅ — a **CycloneDX** Software Bill of Materials is generated
  from the npm lockfile (all workspaces) on every PR and published as a build
  artifact — the supply-chain trust artifact enterprises ask for (dependency
  scanning via `npm audit` + gitleaks was already in CI). Verified locally
  (CycloneDX 1.4, ~1000 components, valid JSON).
- **P6.4 — SECURITY.md** ✅ — a single security-posture doc: responsible-disclosure
  process + the full model (authn/authz, the agent sandbox, governance least-
  privilege + HITL, tamper-evident receipts + immutable audit attribution + the
  agent-visibility allowlist, HMAC-verified webhooks + GitHub App tokens, redacted
  model providers, secrets/logging, and the CI security gates). Linked from the
  README. **Phase 6 complete — the enterprise plan's six phases are done.**

## Hardening — durable run queue

The plan's one flagged *infrastructure* gap: runs executed in-process on the
request thread, so a submitted run died with its request and a burst of starts had
no backpressure.

- **Durable job queue** ✅ — `startRun` now **enqueues** a QUEUED run and returns;
  a background **worker pool** (`runWorker.ts`) drains it via a lease protocol
  (`runQueue.service.ts`). A worker atomically claims the oldest eligible run with
  Postgres `FOR UPDATE SKIP LOCKED` (concurrency-safe across workers *and*
  processes), heartbeats its lease while executing, and releases it after. Boot
  recovery leaves QUEUED runs for a worker (**they survive a restart and still
  execute** — the durability win) and fails only the states that can't resume
  (RUNNING / PAUSED / AWAITING_INPUT — no persisted transcript yet). Lease columns
  on `AgentRun` (no side table); tunable via `LUMEY_RUN_WORKERS` / `_LEASE_MS` /
  `_POLL_MS`; graceful shutdown drains in-flight runs (bounded 5s). Verified by 11
  new units + **live cross-process** (a separate client saw only QUEUED; the
  backend worker claimed it — `attempts=1` — and drove it to AWAITING_REVIEW in
  ~0.6s). Docs: [`docs/modules/DURABLE-QUEUE.md`](docs/modules/DURABLE-QUEUE.md).
  *Backbone for resuming parked runs once the loop transcript is persisted.*

## Hardening — durable run transcript

Slice 1 of run resume, and a governance win on its own.

- **Durable transcript** ✅ — the agent loop now persists its ground-truth
  conversation (the literal `ChatMessage[]` — assistant turns, tool calls, tool
  results) as it runs: once per turn and at every park point, via an optional
  `snapshot` seam on `LoopController` → `saveTranscript` (native adapter only;
  best-effort, a failed write never fails the run). Stored 1:1 on `RunTranscript`
  (messages JSONB + turns/revisions/usage), read via
  `GET …/runs/:runId/transcript` (task-access-scoped), surfaced as a collapsible
  **Conversation** panel on the run card. This is the exact state a future resume
  rehydrates from — and, standalone, the raw audit record behind the step trace
  (distinct from it, not redundant). Verified by 6 new units (service round-trip +
  the loop snapshot seam, incl. best-effort-on-throw) + **live** (store → API →
  UI: a 6-message conversation round-tripped, served, and rendered — *"6 messages
  · 3 turns · 2,160 tokens"*). Docs:
  [`docs/modules/RUN-TRANSCRIPT.md`](docs/modules/RUN-TRANSCRIPT.md).
  *Next: re-drive a parked run from it (rehydrate-and-continue).*

## Hardening — resume a parked run (slice 1)

The payoff of the queue + transcript slices: a paused run survives a restart.

- **Durable resume of a PAUSED run** ✅ — a run a human paused now **survives a
  server restart** and resumes, instead of being failed by the boot reaper.
  `resumeRun` picks the path transparently: **in-process** (still executing here →
  lift the in-memory pause, unchanged) or **durable** (orphaned by a restart → if
  it has a stored transcript, re-enqueue `PAUSED→QUEUED` with the stale lease
  cleared, so a worker rehydrates it). The loop gained an optional `resume`
  (`LoopSnapshot`): `run()` seeds its transcript + counters from the checkpoint and
  **continues** the agentic loop rather than restarting; the native adapter loads
  the stored transcript on every execution. Boot recovery now **leaves PAUSED runs
  alone** (they're durable); lifecycle gained the `PAUSED→QUEUED` edge. Verified by
  5 new units (loop resume-from-transcript + fresh-start, the lifecycle edge, boot
  recovery leaves PAUSED, resumeRun durable re-enqueue + refusal) + **live** (an
  orphaned PAUSED run survived a restart — still PAUSED, not failed — then a resume
  re-enqueued it and the worker pool reclaimed and completed it).
  Docs: [`docs/modules/RUN-RESUME.md`](docs/modules/RUN-RESUME.md).
  *Honest limits: PAUSED only (AWAITING_INPUT resume needs answer-injection — next
  slice); rehydration restores the conversation, not the git worktree (committed
  work persists; uncommitted worktree edits don't).*

## Hardening — resume a parked run (slice 2: clarifications)

- **Durable resume of an AWAITING_INPUT clarification** ✅ — a run parked on
  `ask_human` now also survives a restart and resumes. `answerClarification` gained
  a durable path: when the run is orphaned (not executing here), it **folds the
  answer into the stored transcript** as the `ask_human` tool result (a shared
  deferral string for sibling calls, so the resumed transcript is byte-identical to
  an in-process one) and re-enqueues it (`AWAITING_INPUT→QUEUED`) — the loop's
  existing resume path then continues it, no loop changes. Boot recovery now
  **leaves clarification-park runs** (a pending clarification) and **fails
  approval-park runs** (no pending clarification — durable approval resume needs
  the live sandbox, a later slice). Lifecycle gained `AWAITING_INPUT→QUEUED`.
  Verified by 6 new units (`appendClarificationAnswer` fold + no-op cases, the
  lifecycle edge, `answerClarification` durable re-enqueue + refusal, recovery
  selection) + **live** (an orphaned clarification-park run survived a restart —
  still AWAITING_INPUT — then answering folded the reply into the transcript,
  re-enqueued it, and the worker reclaimed and completed it).
  Docs: [`docs/modules/RUN-RESUME.md`](docs/modules/RUN-RESUME.md).

## Hardening — resume a parked run (slice 3: approvals)

- **Durable resume of an AWAITING_INPUT approval** ✅ — a run parked on a gated
  tool (e.g. `open_pr`) now also survives a restart and resumes; **all three park
  types (PAUSED, clarification, approval) are now durable.** Unlike a clarification
  (folded into the transcript as data), approving means *running the gated tool* —
  which needs the run's live sandbox — so `decideApproval` records the verdict and
  re-enqueues (`AWAITING_INPUT→QUEUED`), and the rehydrated loop resolves the call
  via a new `applyPendingApproval`: runs the tool on approve, injects the shared
  rejection on reject, then continues. The loop's `resume` gained an optional
  `pendingApproval`; the native adapter attaches it when the transcript is parked
  on a single decided gated call (`getResumableApproval` + `pendingParkCalls`).
  Restricted to a **single-gated-call** park (a multi-call turn can't be safely
  re-driven — `decideApproval` refuses it). **Boot recovery simplified to fail only
  RUNNING** — every parked state now survives. Verified by 9 new units (loop
  run/refuse-on-resume, `pendingParkCalls`, `getResumableApproval`, durable
  `decideApproval` + multi-call refusal, recovery) + **live** (an orphaned
  approval-park run survived a restart — still AWAITING_INPUT — then approving
  flipped it APPROVED, re-enqueued it, and the worker reclaimed and completed it).
  Docs: [`docs/modules/RUN-RESUME.md`](docs/modules/RUN-RESUME.md).
  *Last resume gap: git-worktree (uncommitted) state across a restart.*

## Hardening — worktree persistence (resume epic complete)

- **The run's git worktree survives a restart** ✅ — the last resume gap. A parked
  run's **uncommitted** working-tree edits (committed work already survived on the
  run branch) are now snapshotted at each park and restored on resume, so a run
  continues with its **workspace**, not just its conversation, intact.
  `WorktreeSandbox` gained `snapshot()` — captures the full working-tree state
  (edits, new files, deletions) into a git ref `refs/lumey-wip/<runId>` in the
  persistent project clone (`add -A` → `write-tree` → `commit-tree` → `update-ref`,
  non-destructive), `restoreWip` (fresh worktree at the run-branch tip + overlay
  via `read-tree -u --reset`, so committed reads as committed and uncommitted as
  uncommitted), and `clearSnapshot` (dropped when the run finishes). The loop calls
  `sandbox.snapshot()` before each park (pause / clarification / approval); the
  native adapter threads the wip ref + run branch. No schema change — git is the
  store. Verified by 5 new units (real-git round-trips: new/modified/deleted,
  run-branch + overlay, clearSnapshot; loop snapshots at a park, not on a normal
  turn) + **live** (real-git: a worktree was thrown away and a fresh one restored
  the committed file *and* the uncommitted edits, `git status` showing exactly the
  delta). **The resume epic is complete** — every park type resumes conversation +
  workspace across a restart. Docs: [`docs/modules/RUN-RESUME.md`](docs/modules/RUN-RESUME.md).

## Autonomy — agent task scheduler

The board goes autonomous: assign a ready task to an agent and a run starts on its
own, no human dispatch.

- **Agent task scheduler** ✅ (opt-in) — a periodic sweep auto-dispatches a run for
  every **ready, agent-assigned** task. "Ready" reuses the pull picker's exact gate
  (actionable + unblocked + active-agent-assigned + blocking deps DONE + Definition
  of Ready) **plus** "no run already in flight", so it never double-dispatches or
  steps on a paused/awaiting run. Dispatch goes through `startRun`, so the policy
  kill-switch still applies and the [durable queue](docs/modules/DURABLE-QUEUE.md)
  executes it. Off by default (`LUMEY_SCHEDULER_ENABLED`), tunable interval/batch;
  started at boot, stopped first on shutdown; a failed sweep is non-fatal.
  `agentScheduler.service` (findDispatchableTasks / dispatchDueTasks) +
  `agentScheduler.ts` (the runner). Verified by 9 new units (readiness/dependency/
  no-in-flight-run filters, batch cap, dispatch tally + kill-switch skip; runner
  sweep/stop/idempotent-start/survives-failure) + **live** (a task assigned to an
  agent auto-dispatched a run within one sweep — `[scheduler] auto-dispatched agent
  runs` — with no duplicate on the next sweep). Docs:
  [`docs/modules/AGENT-SCHEDULER.md`](docs/modules/AGENT-SCHEDULER.md).
  *Single-instance for now; pool auto-claim + multi-instance locking are follow-ons.*

## Reliability — health-probed model fallback

- **Health-probed model fallback** ✅ (opt-in) — a run no longer fails at its first
  model call just because the chosen tier's endpoint is down. With
  `LUMEY_MODEL_FALLBACK=true`, `modelClientForContextWithFallback` probes the
  selected tier and **falls through** the remaining *configured* tiers in the
  sovereign-first order (LOCAL → SELF_HOSTED → FRONTIER) until one answers; a wrong
  key (auth_failed) or no response (unreachable) falls through, and if nothing
  answers it uses the primary anyway (so the run surfaces a clear model error).
  Reuses `probeProvider` (P5.3) behind a new `probeProviderCached` — a short-TTL
  (~30s) per-tier cache so a burst of runs never storms the endpoints. **Off by
  default** because auto-falling to a frontier API crosses the sovereignty/cost
  boundary — a deliberate choice; it only ever uses configured tiers. The native
  adapter's `modelFactory` is now async to accommodate the probe. Verified by 9 new
  units (cache once-per-window/per-tier/expiry; fallback opt-in/healthy/
  unreachable/auth_failed/none-reachable) + **live** over real HTTP (dead LOCAL +
  reachable self-hosted mock → off chose local blindly, on fell over to
  self-hosted). Docs: [`docs/modules/MODEL-ROUTING.md`](docs/modules/MODEL-ROUTING.md).

## Product — Lumey brand & UI revamp

The platform grew up: "Command Center / Obsidian" became **Lumey**, and
the interface was re-cut around a cobalt identity and a first-class light theme.

- **Brand foundation** ✅ `927d2d0` — a **semantic dual-theme token system**
  (`bg-app/surface/surface-muted/-raised`, `text-content/-secondary/-muted`,
  `border-line/-strong`, `bg-accent/-strong/-soft`): one class resolves in both
  themes via CSS vars, retiring the blanket `dark:` overrides over time. Brand
  scale repointed **violet → cobalt** (`#2563EB`/`#3B82F6`); the obsidian dark
  palette re-cut to a cool navy (`#0b1220` canvas). Instrument Serif display +
  JetBrains Mono. **Light is now the default** theme.
- **Brand identity** ✅ — `LumeyMark` (L folded-ribbon + spark), `LumeyWordmark`,
  `LumeyLockup` + favicon; wired into the sidebar,
  a split brand login, and the app shell.
- **Control plane** ✅ `764d061` — platform-grade **Models & Routing** page (routing
  chain, posture chips, connectivity test) + an **AI Gateway** ops view at
  `/gateway` (sovereign routing order, live per-tier health, served model mix);
  **run detail** header (model + duration) over cohesive trust panels; a global
  **fleet status pill** + **"+ New"** create control in the top bar.
- **Agentic board** ✅ `986bd49`, `f12263f` — the board card is an execution
  surface, not a task tracker: a **LIVE** badge while the run executes, an
  **acceptance-criteria progress bar**, run **status + duration** (live/elapsed),
  the **model**, the run's **pull request** (state-coloured `#nnn` chip), and an
  **amber "needs a decision"** strip when a run is parked on a human — all
  agent-visibility gated on a batched `latestRun` sub-query (with `startedAt`/
  `endedAt` for duration).
- **Token migration (DONE app-wide)** ✅ `966eb0d`, `aed8c85`, `6dfdafb` — every
  page migrated off the blanket `dark:` overrides onto the semantic tokens;
  **zero `obsidian-*` class references remain** (~1,880 light/dark pairs folded by
  a deterministic, pixel-neutral transform). The obsidian palette stays in
  tailwind.config as the internal navy source the tokens' dark values point at.
- **AI-operations cockpit** ✅ `9b3c567`, `628755b` — the studio home opens on an
  agentic band (active / queued / shipped-24h / waiting-on-you tiles + a
  human-in-the-loop queue), followed by a **Fleet analytics** band: a 14-day
  runs/completions/failures **line chart**, a **model-routing donut** (fleet model
  mix), and a **recent-runs** list — backed by `byModel` on the overview + a new
  `GET /fleet/activity` time-series.
- **Global create** ✅ `b4b10ab` — a cobalt "+ New ▾" in the top bar (context-aware
  New task + New project), completing the shell's platform affordances.
- Naming cleanup across README / PRODUCT / DOCUMENTATION / OpenAPI → "Lumey";
  redundancy sweep left zero dead brand code.

The revamp plan's **Definition of Done is met**: flagship identity, excellent
light + dark themes with shared tokens, agentic execution visible on the board,
trust/governance visible in run details, model routing as a differentiator, and
no stale "Command Center / Obsidian" branding in user-facing surfaces.

## Enterprise — organization / tenant foundation (PR1)

Lumey moved from implicit single-tenant assumptions to an explicit tenant model
— **single-org now, multi-org clean later** (docs: [`docs/modules/TENANCY.md`](docs/modules/TENANCY.md)).

- **Schema** — `Organization` (slug-unique) · `OrganizationEntitlement` ·
  `IdentityProvider` + `AuthIdentity` (the PR2 OIDC/SAML shape, dormant);
  `organizationId` on users/projects/agent_runs/refresh_tokens/activities/
  idempotency_keys. Migration `20260704100000_add_organization_tenancy`
  backfills every existing row into the default **acme** org (nullable →
  join-backfill → NOT NULL) — zero manual steps, zero broken logins; exercised
  by the realDb harness on every integration run.
- **Auth** — the access token carries an `org` claim; `req.user.organizationId`
  is on every authenticated request (DB-trusted).
- **Cross-org denial** — the org boundary binds everyone incl. admins:
  cross-org project/task/run ids answer **404** (no existence probing) in
  `projectAccess` + `taskAccess`; fleet rollups are org-scoped. Project
  membership semantics unchanged within an org.
- **DB-backed entitlements** — `kernel/DbEntitlements` (DB-row-first, env
  fallback), hydrated at bootstrap before module boot; `ConfigEntitlements` is
  no longer the long-term path. Explicit defer: route mounting follows the env
  snapshot until restart (documented in TENANCY.md).
- **Admin surface** — `GET/PATCH /organization`, `GET/PUT
  /organization/entitlements` (SUPER_ADMIN, audited, OpenAPI-documented) + an
  **Organization** page (identity, usage counts, per-module toggles with
  `db`/`env` source badges) under the sidebar's System section.
- Verified live: login/refresh with org claim; entitlement toggle round-trip
  (env → db row → override in both directions); boot log shows "entitlements
  hydrated from DB". **1,314 backend unit tests** green (+18 for tenancy:
  cross-org 404s, org claim, entitlement resolution, org service).

## Enterprise — OIDC SSO + SCIM-ready identity plane (PR2)

Enterprise identity without touching password auth (docs:
[`docs/modules/SSO.md`](docs/modules/SSO.md)).

- **OIDC relying party** (`integrations/oidc.ts`) — raw HTTP + node:crypto, no
  vendor SDK: discovery, code exchange, ID-token validation via the issuer
  JWKS (RS256 pinned; rotation-tolerant key cache). Tests run against a REAL
  local HTTP IdP with generated RSA keys and pin the RS/HS confusion attack,
  wrong iss/aud/nonce, expiry, and key rotation.
- **Login flow** — "Continue with SSO" on the login page, routed by email
  domain (`/auth/sso/discover` → `/start` → IdP → `/callback`). The callback
  reuses the SAME `issueSession` as password login and hands the session over
  via the standard httpOnly refresh cookie — zero tokens in URLs.
- **Provisioning** — AuthIdentity linking, verified-email linking (org-bound;
  cross-org refused), JIT user creation with role mapping under a hard
  **SUPER_ADMIN ceiling** and an unusable random password.
- **Admin surface** — org-scoped IdP CRUD (SUPER_ADMIN, audited; secrets are
  env-var NAMES only) + an **Identity** page under System.
- **SCIM 2.0 skeleton** — `/scim/v2/Users` (create / filter / replace / patch),
  bearer-gated by `LUMEY_SCIM_TOKEN` (unset ⇒ 404), RFC-shaped envelopes;
  **deactivation bumps tokenVersion** so deprovisioning kills live sessions.
- **Verified live end-to-end in the browser** against
  `backend/scripts/mock-oidc.ts` (a committed mini-IdP dev tool): discovery →
  IdP → callback → JIT-provisioned "SSO Dev" (ENGINEER) landed on the
  dashboard; password login unchanged. **1,353 backend tests** green
  (+39 for PR2: oidc 11 · sso 15 · scim/idp 13).

## Enterprise — observability & runtime operations (PR3)

Lumey is now operable like a platform (docs:
[`docs/modules/OBSERVABILITY.md`](docs/modules/OBSERVABILITY.md)).

- **Prometheus metrics** — `GET /metrics` (optionally bearer-gated): run
  transitions / duration / queue-wait histograms, model latency + tokens by
  provider kind, tool + sandbox outcomes, HITL wait, PRs, receipts, plus
  process defaults — all under `lumey_*`. Cardinality discipline enforced in
  one module and PINNED BY A TEST (labels are closed enums; ids/titles/emails
  are banned — they ride on spans instead). Recorders are defensive:
  observability can never crash the platform.
- **OTLP traces** — `@opentelemetry/api` with a lazily-registered exporter
  (standard `OTEL_EXPORTER_OTLP_ENDPOINT`; no-op when unset, no
  auto-instrumentation). A curated tree at the plan's eight points:
  `run.start` roots the whole execution (loop turns → model requests, tool
  calls → sandbox commands, pr.open, receipt.issue all nest via async
  context); `run.claim` covers the worker handoff. `runLogger()` stamps
  runId/traceId into pino lines.
- **Summary API + Observability page** — `GET /observability/summary`
  (fleet-scoped) computes **success rate, median/p95 duration & queue wait,
  token volume, HITL backlog, per-model health**; `/observability` renders the
  KPI row + 14-day run-volume line + model-health table (7/14/30d windows,
  both themes). These are the numbers the reference dashboard's KPI row needs.
- Verified live: a reference-adapter run drove the instrumented lifecycle and
  the scrape showed `lumey_run_transitions_total`, queue-wait, and receipt
  counters incrementing; page verified with real data. **1,365 backend tests**
  green (+12: metrics 6 · summary 6). Deferred to PR6: cost-by-provider (needs
  ModelRequestLog's pricing).

## Enterprise — governance completion (PR4)

The control-and-audit layer is now complete end-to-end (docs:
[`docs/modules/GOVERNANCE.md`](docs/modules/GOVERNANCE.md)).

- **Receipt signing keyring** — `ReceiptSigningKey` rows hold kid + status +
  timestamps ONLY; the HMAC key for a kid is derived at runtime via
  **HKDF-SHA256(master secret, kid)** (`receiptKeyring.service`), so a DB dump
  can never re-sign a receipt. Receipts stamp their `kid`
  (`algo: hmac-sha256-hkdf`); verification derives the key the receipt itself
  names, so **rotation never invalidates history** (retired kids verify
  forever; an unknown kid → `verified:false`, a tamper signal, never a 500).
  Legacy null-kid receipts keep verifying via the old static path.
  `GET/POST /organization/receipt-keys{,/rotate}` (SUPER_ADMIN, audited).
- **Attestation export (append-only)** —
  `POST …/runs/:runId/receipt/attestations` verifies (refuses tampered
  content), INSERTs a `ReceiptAttestation` ledger row, and returns a portable
  `lumey-receipt-attestation/v1` document; the receipt row is never mutated.
  `GET` reads the export ledger.
- **Policy versioning** — every `PUT /agents/:id/policy` transactionally
  appends an immutable `AgentPolicyVersion` snapshot of the RESULTING state
  (version n+1, `changedById` attribution) + an `updated_agent_policy` audit
  entry; `GET /agents/:id/policy/versions` returns the history with names.
- **Governance page** (`/governance`, System nav) — the admin policy editor
  the plan required: kill-switch pill, tool allowlist, token/step ceilings,
  model pin; change history renders under the editor; the signing-key card
  lists the keyring with a confirm-gated **Rotate key**. The run receipt panel
  shows the signing `kid` and gained **Export attestation** (downloads the
  portable JSON).
- Verified live: policy edits (API + UI) produced attributed v1→v3 snapshots;
  a kid-signed receipt verified `true`, survived a key rotation still
  `verified:true` via its retired kid, exported a verified attestation without
  changing its digest; a legacy `sha256` receipt still verifies. Migration
  `20260704110000`. **1,385 backend tests** green (+20: keyring 8 · receipt/
  attestation 8 · policy versions 4).

## Enterprise — supply-chain & release hardening (PR5)

Procurement/security-review readiness (guide:
[`docs/RELEASE_HARDENING.md`](docs/RELEASE_HARDENING.md)).

- **CodeQL** — `security-extended` static analysis on every PR, push to main,
  and weekly (new queries vs unchanged code). Findings gate PRs via the
  Security tab.
- **Dependabot** — weekly, grouped (prod minors/patches · dev · Actions), one
  root npm entry on purpose (workspaces share the root lockfile); majors stay
  human-reviewed.
- **CODEOWNERS** — default owner on everything; auth/tenancy/keyring/sandbox/
  CI surfaces listed explicitly so tightening later is a one-liner.
- **Signed releases + provenance** — tag-triggered `release.yml` builds the
  artifacts, pins a release SBOM, and signs everything with GitHub artifact
  attestations (Sigstore, keyless — no key to leak; provenance binds digest →
  commit → workflow). `provenance.yml` then re-verifies every published
  release the way a customer would (`gh attestation verify`), so a broken
  chain fails OUR CI first. SECURITY.md + README document the one-command
  verification.

## Enterprise — AI Gateway 2.0 (PR6)

Routing became a governed, explainable, billable product surface (docs:
[`docs/modules/MODEL-ROUTING.md`](docs/modules/MODEL-ROUTING.md)).

- **Route policies** — `ModelRoutePolicy` (org-scoped): match runs by task
  type / priority / project / agent / labels (risk & privacy tiers ride as
  labels), send them through ordered tier targets with per-target model pins
  and probe-or-stay fallback rules. First match wins; no match = pre-PR6
  behaviour verbatim. Engine: `runtime/model/routingPolicy.ts`.
- **Explainable decisions** — EVERY model request carries a decision record
  (source, human-readable reason, candidates tried, fallback edge) — including
  the legacy env-fallback walk, which now records why it fell.
- **Flight recorder** — `ModelRequestLog`: one row per inference (tier, model,
  outcome, decision, latency, tokens, **estimated cost in USD micros** —
  sovereign tiers $0 by construction, frontier priced from the deployment's
  `LUMEY_MODEL_PRICING` table, unpriced = null, never guessed). Fire-and-forget
  defensive writes; probes/tests never touch it.
- **Budgets** — monthly frontier ceilings (org + per-agent, most restrictive
  binds) on policy `budgetRules`; over-budget requests FALL TO THE SOVEREIGN
  TIER with `budget-exceeded` recorded (frontier-only deployments fail loudly);
  a broken budget read allows + logs (never bricks the fleet).
- **API + UI** — `/gateway/route-policies` CRUD (SUPER_ADMIN, audited),
  `/gateway/requests`, `/gateway/summary` (spend/latency/error/fallback rollup
  + daily-cost series + live budget). Gateway page: Spend & operations band
  (7/30/90d, budget bar, cost chart), Route policies manager, request log with
  expandable route reasons. Observability KPI row gained **Est. cost** — the
  reference dashboard's Cost KPI, now fed by real data.
- Verified live end-to-end (policy → routed decision → flight-recorder rows →
  rollup → page). Migration `20260705010000`. **1,423 backend tests** green
  (+38: pricing 6 · client audit 2 · routing 19 · budget 7 · audit reads 4).

## Enterprise — premium UI pass & dark-mode completion (PR7)

Dark mode is now DESIGNED, not patched.

- **Safety net retired** — the `.dark .bg-white → panel` blanket overrides in
  `index.css` are GONE. All ~900 remaining legacy gray utilities across 105
  files were migrated to the semantic tokens (`bg-surface`, `bg-surface-muted`,
  `text-content/-secondary/-muted`, `border-line/-strong`, `divide-line`), with
  now-redundant `dark:` duplicates dropped. Every surface reads its theme from
  the token system directly.
- **Primitives truly themed** — Button (secondary/ghost), Card, Badge
  (neutral tone + dot), and Tabs count-chips dropped their hand-rolled
  `dark:gray-*` values for the navy tokens, so primitives and pages share one
  palette source.
- **Verified both themes live** — automated computed-style sweeps across 9
  admin/workspace routes: zero white-on-white in dark, zero navy leftovers in
  light; screenshots confirm Fleet/Gateway/Observability read demo-worthy in
  both. 126 frontend tests + typecheck green.

## The reference-replica finale — cockpit, board drawer, and the new mark

The user's pinned end goal: make Lumey look like the three reference images.

- **The L mark, rebuilt** — per the brand board's construction: the earlier
  ribbon DNA shaped into a freestanding L (cobalt gradient + fold sheen), the
  **lens** (luminous node holding a four-point star) in its crook, and the
  floating spark. No badge square; one silhouette, both themes.
- **Home cockpit** (`/dashboard`) — the reference dashboard, fed by real
  data: time-of-day greeting; five KPIs (Total Runs · Success Rate · Median
  Duration · Cost (USD) · Human Approvals) with inline sparklines + honest
  week-over-week deltas from the 14-day fleet ledger; fleet-activity bars with
  the success-rate line; the agent run queue; the approval inbox with tag
  chips; the model-routing donut (center total); project delivery health bars;
  recent runs; the status-strip footer. Studio portfolio moved to `/studio`.
- **Kanban, reference layout** — cards now read as labeled rows (PR
  `#N · Open/Merged` chip · `Model` mono row) with the **run-status chip
  footer** (`● Run #id · elapsed` while executing, amber when parked on a
  human, Succeeded/Failed when done).
- **Board-side run drawer** — clicking a card's run chip opens the run's
  control plane NEXT TO the board (reference UX): status header + LIVE pill,
  task link, the timestamped run timeline, the verified receipt (with
  attestation export), the governed-by-policy panel, the delivery pipeline,
  and Pause/Stop controls — all reusing the task-detail trust panels so the
  surfaces can't drift.
- Verified live in both themes; 126 frontend tests + typecheck green.

## Enterprise sprint — work intake from GitHub

- **Issue → board** (`githubIntake.service`): an issue labeled `agent` on a
  wired repo becomes a task in **Ready** on that project's board — title,
  body, labels, and a link back; task type inferred (bug/chore/feature); the
  label is the per-issue opt-in. Idempotent via a `gh-issue:<n>` marker label
  (redelivery/label-flapping create nothing). Events ride the existing
  HMAC-verified webhook (`issues` event); attribution falls to a senior
  project member, else an org SUPER_ADMIN. Optional
  `ProjectGitHubIntegration.intakeAssignAgentId` auto-assigns the imported
  task to an agent — the scheduler dispatches from Ready. Migration
  `20260705120000`. Verified live: signed delivery created the task,
  redelivery no-op'd, a bad signature 401'd.

## Enterprise sprint — the PR feedback loop

- **Reviews re-engage the run** (`githubFeedback.service`): a
  changes-requested review (or any review with a body, or a PR comment
  mentioning `@lumey`) on an agent's PR appends the reviewer's words to the
  run's durable transcript as a user turn and re-queues the run
  (new lifecycle edge AWAITING_REVIEW → QUEUED); a worker rehydrates the
  loop, the agent revises on the SAME branch/PR. Guards: only parked
  (AWAITING_REVIEW) runs re-engage; bot comments never trigger it; an
  idempotency marker inside the transcript makes redelivery a no-op; PRs not
  opened by an agent are ignored. Verified live: a signed
  `pull_request_review` delivery re-queued the parked run, a worker claimed
  and revised it back to review, and the transcript carried the reviewer's
  feedback verbatim. **1,439 backend tests** green.

## Enterprise sprint — per-repo sandbox setup

- **Real repos work out of the box**: `ProjectGitHubIntegration` gained
  `setupCommands` (shell-free argv strings run in the fresh worktree before
  the agent's first step — `npm ci`, `make deps`) and `setupEnvRefs`
  (sandbox env-var NAME → backend-host env-var NAME; values resolved at run
  time, never stored — the clientSecretRef pattern). Commands run through
  the sandbox's bounded exec (10-min ceiling, output caps); a failed setup
  fails the run loudly with the command + exit code instead of letting the
  agent flail in a half-set-up repo. `ExecOptions.env` (per-command env
  merge) is the seam, pinned by a real-process test. Migration
  `20260705130000`.

## Enterprise sprint — budgets that actually bind

- **Mid-run enforcement**: the FRONTIER client re-checks the budget
  (throttled to one check per org+agent per minute) before EVERY completion,
  not just at run start — a long run can no longer overshoot the monthly
  ceiling by more than one throttle-window. Over budget →
  `ModelBudgetError` (typed, non-retryable: retrying can't make money
  appear), which the loop surfaces as a clean run failure with the reason.
  Blocked before the request is sent — the gate never spends to discover
  it's broke.
- **Unpriced spend is visible at the ceiling**: `BudgetStatus` now counts
  the month's cost-unknown frontier requests; when a limit is set and
  unpriced requests exist, the Gateway budget stat turns amber — "N
  unpriced req invisible to the ceiling — set LUMEY_MODEL_PRICING" — so a
  budget that can't fully bind is a visible configuration state, not a
  silent hole. **1,442 backend tests** green.

## Enterprise sprint — per-org receipt keyrings

- `ReceiptSigningKey.organizationId`: signing keys are now tenant-scoped —
  an org's rotation retires only ITS active keys, and each run's receipt is
  signed by its own org's keyring (resolved from the run row). Derivation is
  deliberately unchanged (HKDF over the globally-unique kid), so **every
  historical receipt keeps verifying byte-for-byte**; existing keys backfill
  to the default org. Verification stays global by kid. Closes the review's
  M3 tenancy finding for real (was: documented limitation). Migration
  `20260705140000`. Verified live: backfilled keys listed under the org,
  rotation minted an org-stamped kid, a pre-migration kid-signed receipt
  still verified `true`. **1,443 backend tests** green.

## Enterprise sprint — v1.0.0, the first signed release + brand polish

- **v1.0.0 is live and attestable**: the tag drove `release.yml` end-to-end
  (build → tarballs → release-pinned SBOM → Sigstore attestations → GitHub
  Release with three assets); `provenance.yml` re-verified every asset in
  CI (dispatched manually — GitHub deliberately doesn't chain workflows off
  GITHUB_TOKEN-created releases), and `gh attestation verify` passed
  locally exactly as a customer would run it. The procurement answer is now
  a live artifact, not a promise.
- Favicon/app icons regenerated from the new ribbon-L + lens mark (SVG +
  192px + apple-touch); the board-side run drawer docks to the top edge in
  focus mode (no more 56px gap where the top bar isn't).

## Observability completion — gateway spans, fallback/budget counters, alerts

- New spans close the trace map: **`gateway.route`** (which tier/model a
  run's inference went to and why — decision source/target as attributes)
  and **`approval.requested` / `clarification.requested`** (the HITL parks).
- New alertable counters (closed-enum labels, cardinality discipline
  intact): `lumey_gateway_route_decisions_total{source}`,
  `lumey_gateway_fallbacks_total{reason}`, `lumey_budget_blocks_total`.
- **Example Prometheus alert rules ship** in
  `docs/observability/prometheus-alerts.yml`: run-failure rate, queue-wait
  p95, per-tier model errors, fallback spikes, budget blocks, HITL wait.
  OBSERVABILITY.md now documents the complete span tree + metric table
  (terminal run outcomes are deliberately metric events, not spans).

## Enterprise sprint — best-of-N attempts + the runtime eval harness (stretch)

- **Best-of-N dispatch**: `POST /tasks/:id/runs` accepts `attempts` (1–3) —
  N INDEPENDENT runs, each on its own worktree/branch/PR by construction, so
  attempts never collide; the board lists them side by side and each run's
  Outcomes self-grade is the comparison signal (Codex-style multi-attempt).
- **Runtime eval harness** (`npm run eval`, `backend/scripts/eval-runtime.ts`):
  replays scripted agent sessions through the PRODUCTION loop (LoopController
  + ToolRunner + WorktreeSandbox + ContextEngine — only the model is a
  script) and scores lifecycle, workspace mutations, and policy refusals.
  Deterministic, DB-free, CI-runnable (exit 1 on failure). It earned its keep
  on its first run — caught a mis-named dep in its own fixture (`allowedTools`
  vs the loop's `isToolAllowed`). Pointing the same cases at a live
  ModelClient turns it into a model/policy quality eval with zero harness
  changes. Sprint #72–#79 complete.

## Agent-native kanban board — P0 slice

Make the board the shared control surface for **humans and agents**, not just a
list humans stare at. Three coherent, tested, documented slices:

- **Readiness & HITL surfaced on the card** — board-side mirrors of the backend
  gate (`isAgentReady` = the exact Definition-of-Ready the scheduler enforces)
  and HITL state (`runNeedsHuman`), rendered as badges (**Needs AC**, **Needs
  input/review**) + two board filters (**Agent-ready**, **Needs you**), gated to
  agent-capable viewers. The board now says what an agent picker will refuse
  *before* you dispatch. (`frontend/src/lib/agentReadiness.ts`.)
- **Run from the card** — a hover-reveal **Run** button dispatches an agent on a
  dispatch-able card (ready, not DONE, no live run), gated behind the
  `run.control` permission — so **no client can run agents**, consistent with the
  RBAC split. (`taskCard/CardRunButton.tsx`.)
- **`create_task` — agents file the follow-ups they find** — a guarded runtime
  tool (M2.19). Discovered out-of-scope work lands in the same project's BACKLOG,
  authored by the agent User, `SPAWNED_FROM`-linked to the current task, labeled
  `agent-filed`; per-run cap (`LUMEY_AGENT_CREATE_TASK_MAX`, default 5) and
  autonomy-gated (excluded in SUGGEST). (`runtime/tools/createTask.ts` +
  `spawnSubtask` labels · [`docs/modules/AGENT-RUNTIME.md`](docs/modules/AGENT-RUNTIME.md).)

## Ingestion — milestones in the plan importer

The markdown/plan importer already built Epics → Sprints → Tasks; now it also
populates **Milestones** so an entire launch plan — sprints *and* the dated
markers work rolls up to — lands in one import.

- **Grammar**: `## Milestone: <title> (YYYY-MM-DD)` declares a project-level
  milestone (a leaf, with an optional `> description` blockquote); a task links
  to one with the `**Milestone:** <title>` tag (or a `Milestone` table column).
  Reference resolves by title against the plan's declared milestones **and** the
  project's existing ones; an unresolved reference warns and leaves the task
  unmilestoned. (`backend/src/services/projectIngestion.service.ts`.)
- **Both parsers**: the deterministic regex parser and the LLM "Smart Parse"
  (schema + prompt + few-shot) emit the same `milestones` shape; the committer
  creates them first (hash-deduped, idempotent re-import), then wires each task's
  `milestoneId`. (`backend/src/providers/planParser.ts`.)
- **UI**: the ingest preview shows a Milestones stat + list and a milestone chip
  per task; the import report counts milestones created/skipped. A starter
  template demonstrates the grammar. (`frontend/src/pages/ProjectIngestPage.tsx`.)
- First unit tests for this previously-untested service: milestone parsing +
  commit association/dedup (`projectIngestion.service.test.ts`).

## Ingestion — CSV import

Plans that live in a spreadsheet now import directly — a third parse mode
alongside the markdown parser and Smart Parse, feeding the **same** preview +
commit pipeline (dedup, atomic insert, validation unchanged).

- **One task per row**, with Epic / Sprint (+ `Sprint Start`/`End`) / Milestone
  (+ `Milestone Date`) named in columns and accumulated across rows (a sprint
  named on five rows is one sprint with five tasks). Title is the only required
  column; Type/Priority/Points (T-shirt or int)/Assignee/Due/Labels/AC map by
  header synonym. A dateless sprint drops its task to the backlog with a warning
  rather than failing. (`backend/src/services/projectIngestion.service.ts`.)
- **Dependency-free RFC-4180 tokenizer** (`backend/src/utils/csv.ts`) — quoted
  fields, escaped `""`, newlines-in-quotes, CRLF. `mode: 'csv'` on the parse
  endpoint; validator + handler updated.
- **UI**: uploading a `.csv` (or picking the new CSV starter template) switches
  the importer to CSV mode with a column hint; the rest of the flow is identical.
- Tests: 7 tokenizer + 8 CSV-plan (grouping, sprint-date fallback, milestone
  column, dedup, no-title-column error).

## Control-plane hardening — audit P0s

Back to the control plane (policy enforcement + visibility safety), the gaps a
recent audit flagged as the highest-priority enterprise risks:

- **One readiness contract, both dispatch paths.** The scheduler enforced the
  Definition of Ready when it *picks* a task (`evaluateAgentReadiness` — ≥1
  checkable acceptance criterion), but manual **"Run with agent"** dispatch
  (`runOrchestrator.startRun`) didn't — an honest board button over a bypassable
  API. `startRun` now calls the **same** helper and refuses a poison task before
  creating the run; the best-of-N `attempts` loop funnels through it, so one gate
  covers all manual dispatch.
- **Agent-filed follow-ups are internal by default.** `create_task` inherited the
  parent's `clientVisible`, so an agent's un-triaged proposal could surface on the
  **client board** off a client-visible parent. Agent-filed tasks now land
  `clientVisible: false` regardless of parent (`spawnSubtask` gained a visibility
  override; human "spin off subtask" still inherits). A human promotes one by
  editing the task's visibility — the promote step already exists via task edit.

## Control-plane hardening — durable agent quota (audit P1)

The agent `create_task` per-run cap was **in-memory** — a paused/resumed run
(or a restart that re-dispatches it) rebuilt the toolset with a fresh counter,
so a runaway loop could re-file the whole quota each cycle. Not enterprise-grade
once runs can pause/resume.

- The count now lives on the run (`AgentRun.agentTasksFiled`, additive
  migration), bumped **only on a real filing** (errors-as-data failures + cap
  refusals never touch it). The tool **reseeds its in-memory counter from the
  persisted value on every (re)dispatch** (`getAgentTasksFiled`), and increments
  it on success (`incrementAgentTasksFiled`) — so the cap survives
  pause/resume/restart while staying batch-safe (sequential tool calls).
- Tests: seeded-cap refusal (resumed run can't re-file), partial-seed
  (`cap-1` → one more then refuse), negative-seed guard, + service get/increment.

## Operator workflow — Agent proposals view + board search (audit P1)

Provenance without a workflow is just a label. `create_task` writes `agent-filed`,
but an operator had no native way to work from it. Now:

- **"Agent proposals" filter** — a one-click board view of tasks the agent filed
  itself (the `agent-filed` label), the triage queue for un-promoted agent
  follow-ups. Client-side predicate + chip (with a live count), gated to
  agent-capable viewers like the other agent chips
  (`applyKanbanFilters` / `isAgentFiled`).
- **Board search** — a search box on the kanban toolbar, **routed to the backend**
  (`task.queries` `filters.search`) and debounced, so it spans the whole project
  (all pages) rather than only the tasks already stitched into view. Resets the
  paginated cursor cleanly (query key includes the param). New reusable
  `useDebouncedValue` hook.

## Cross-surface run eligibility (audit P1)

The board card and the task-detail panel disagreed on "can this run?": the card
hid its Run button when a task lacked acceptance criteria / was Done / had a live
run, but the detail panel's "Run with agent" only disabled on a live run — so you
could click it on a not-ready task and only learn why from a rejected request.

- One shared model, `evaluateRunEligibility(task)` (`lib/runEligibility.ts`) →
  `{ canDispatch, reason }`, with reasons that **mirror the server-side dispatch
  gates** (readiness / not-Done / one-run-at-a-time) so a permitted click is
  never rejected.
- Both surfaces consume it: the **card** hides when not dispatchable (calm
  board); the **detail** panel disables the button **and shows the same reason
  inline** — the operator sees exactly what to fix, not just a greyed button.

## Control-plane E2E — the audit sequence, closed (P2)

Real-Postgres coverage for the P0/P1 control-plane fixes (the class of bug a
prismaMock can't catch — a column default, a transaction boundary, a query
filter): `agentControlPlane.real.test.ts` proves, end to end, that (1) an
agent-filed follow-up is `clientVisible: false` even off a client-visible parent
**and** never appears in a `clientVisible: true` board query; (2) the durable
create_task quota persists on the run row and a fresh read (a resumed process)
sees it; (3) the follow-up carries the `agent-filed` label + a `SPAWNED_FROM`
link, so the operator "Agent proposals" label query surfaces exactly it.

With this the reviewer's audit sequence is complete: **P0** manual-dispatch
readiness gate + internal agent-filed tasks; **P1** durable quota + operator
view/search + unified run eligibility; **P2** these E2E tests.

## Control-plane observability + search cleanup

Make the new safety controls legible, and close two gaps the operator-workflow
PR left open.

- **Dispatch-refusal metric** — `lumey_dispatch_refused_total{reason}` counts
  runs a guardrail refused before creation (`not_ready` / `agent_disabled` /
  `not_agent`). The readiness gate is now observable — operators can see how
  often agents are pointed at under-specified work, instead of it being a silent
  `400`. (`observability/metrics.ts` + `runOrchestrator.startRun`.)
- **Visibility-promotion audit** — flipping a task internal → client-visible now
  writes a `promoted_task_visibility` activity, flagged `agentFiled` when it's an
  agent-filed follow-up being surfaced to the client board. The "who promoted
  this agent proposal, and when" question is answerable. (`task.service`.)
- **Richer board search** — `filters.search` now matches the **title, the
  description prose, AND a task-number ref** ("42" / "PROJ-42", anchored so
  "login v2" doesn't spuriously match task #2), shared by the list + column-count
  where-builders. Server-side, so it spans the whole project.

## Provider compatibility + containerised git — three silent failures closed

Found by taking a first real agent run end to end against a **new** provider
(Google's OpenAI-compatible endpoint) with `LUMEY_SANDBOX_MODE=container` on.
Each defect failed *silently* — the run looked healthy while doing nothing —
which is the expensive failure mode. All three are now covered by unit tests plus
two live-daemon verification scripts.

- **Streamed tool calls were dropped when the provider omits `index`.** The delta
  parser required a numeric `index` on every streamed tool-call fragment and
  returned `null` otherwise. Google puts `index` on the *choice* and emits each
  call whole, with none on the call — so **every** tool call was discarded and
  the agent produced empty assistant turns forever. Now falls back to the call's
  array position; unchanged for providers that do send an index.
  (`httpModelClient.ts`.)
- **Opaque provider data is now round-tripped, not discarded.** Gemini 3.x
  thinking models attach a `thought_signature` in `extra_content` and the API
  *rejects* a subsequent turn whose function call omits it. `ModelToolCall.
  providerExtra` carries it through the loop, the persisted transcript (so it
  survives park/resume), and back onto the wire verbatim — never interpreted.
  (`types.ts`, `httpModelClient.ts`, `streamComplete.ts`.)
- **Container mode made commits impossible.** A run works in a git *worktree*,
  where `.git` is a file holding `gitdir: <repo>/.git/worktrees/<name>` — an
  absolute **host** path. Mounting only the workspace left it missing inside the
  container, so every git call died with `fatal: not a git repository` (exit
  128): hardened isolation and the commit → PR → SDLC graph were mutually
  exclusive. The adapter now resolves `git rev-parse --git-common-dir` on the
  host and mounts it **at its own absolute path** (same-path is required — the
  `gitdir:` link is absolute on disk). Scoped to the repository the agent is
  already in; `$HOME`, other repos, and the network stay unreachable — re-proven
  after the change. (`containerSandbox.ts`, `adapters/native.ts`.)

Verification, against a live Docker daemon:
`backend/scripts/isolation-check.ts` (host + network unreachable) and
`backend/scripts/worktree-check.ts` (containerised `status → branch → add →
commit`, with the commit visible from the host repo).

Also: `npm audit` fixes for **DOMPurify** (2 XSS advisories — the app renders
user markdown) and **body-parser** (DoS).

## Agent commits carry an explicit, auditable identity

Fixing the container git mount above exposed the next failure in the same path:
`git commit` refused to run at all inside the sandbox — `*** Please tell me who
you are.` — because a container has no `~/.gitconfig`. The step trace showed
only `commit failed:` with an empty body, so the cause was invisible.

The deeper issue was the fallback, not the failure. In worktree mode commits had
been silently inheriting whichever human's `~/.gitconfig` happened to sit on the
host — so an agent's work was attributed to a **person**, and differently on
every machine. For a platform whose premise is an auditable record of what an
agent did, that is the wrong answer even when it "works".

`git_commit` now takes a required `author` and passes it inline
(`git -c user.name=… -c user.email=… commit`), scoped to the single invocation
so nothing is written into the repository humans share. The identity is the
agent's own user record, so `git log` answers "which agent wrote this" the same
way the audit trail does; `LUMEY_GIT_AUTHOR_NAME` / `LUMEY_GIT_AUTHOR_EMAIL`
pin it when commits must match a forge's trusted bot account. Making the field
required (not optional-with-default) means the type checker, not a reviewer,
guarantees no call site can fall back to ambient config.

Verified by a full run through the container: commit → approval gate → human
approve → PR opened → Outcomes grader → step-ceiling handoff, with
`git log` reporting `Lumey Agent <agent@lumey.local>` on a host whose git
identity is a human's.

## Outcomes grading: fail-open on blocking, never on the record

The grader returned `{ passed: true }` on any error. A live run graded `FAIL`,
`FAIL`, then hit a rate limit and recorded *"grader unavailable — passed by
default"* — reaching `AWAITING_REVIEW` as a pass, on a run that had produced
nothing at all. Two distinct things had been conflated: not letting a flaky
judge **block** a run (right), and letting it **assert** something that never
happened (wrong). This platform's product is an auditable account of what an
agent did; "graded, passed" when nothing graded it is a false entry in it.

`OutcomeGrade` is now three-valued — `PASS` / `FAIL` / **inconclusive**:

- an inconclusive grade **does not block**: the run still finishes, exactly as
  before, so a broken judge never costs good work;
- it **does not consume a revision** — there is no verdict to revise against,
  and re-asking a judge that just failed only burns turns the run needs;
- it is recorded as `not graded` in the trace (not `pass`) and annotated
  `NOT VERIFIED — review against the acceptance criteria yourself` in the
  summary the reviewer reads;
- a real `FAIL` already returned in that run **survives** a later grader error
  instead of being overwritten by a default pass;
- an off-format reply is inconclusive rather than a silent `FAIL`, so a judge
  that answered badly can't spend the revision budget on a fault nobody found.

`backend/scripts/grader-check.ts` replays the exact live sequence
(FAIL → FAIL → rate limit) and asserts both rules hold. Six unit tests cover the
loop's handling and the grader's own behaviour.

## Health (current)

1664 backend + 164 frontend + 39 SDK tests green · typecheck clean (backend + frontend +
sdk) · zero dead exports · green at every commit.
