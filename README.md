# Lumey

**Created by [Sai Preetham Vudutha](https://github.com/saipreethamvudutha).**

**An enterprise agent runtime and control plane.** Humans and AI agents work from
one kanban-native surface: an agent picks up a task, works in an isolated git
workspace, writes and tests code, opens a pull request, and hands it to a human
for review — while you watch it happen live, stay in control, and keep a
tamper-evident record of everything it did.

Built **in-house, from scratch — no external agent SDK** — to be useful for a small
internal team *today* and sellable to an enterprise tomorrow.

> Monorepo: TypeScript · React + Vite + Tailwind · Express + Prisma + Postgres ·
> a from-scratch agent runtime + a schema-first SDK.

![The Fleet console — every agent run across the system](docs/modules/images/fleet.png)

---

## Why Lumey is different

Four things set it apart, and every design decision protects them:

1. **Local-first, sovereign routing.** Every run goes through one OpenAI-compatible
   `ModelClient` seam, routed **sovereign-first across three tiers — local
   (Ollama/llama.cpp) → self-hosted OSS (vLLM/TGI) → frontier (controlled)**. Your
   hardware, your data, your choice. Any OpenAI-compatible model drops in with
   zero code — including GLM-4.6.
2. **Self-hosted and edge-ready.** The whole platform is a plain
   Express + Postgres + Vite deployment with no external agent SDK and no vendor
   control plane — it runs on your laptop, your rack, or your edge box the same way.
3. **Frontier only where needed.** The frontier tier is an opt-in, controlled
   fallback — never a dependency. Health-probed fall-through uses it last, and
   agent policy can pin any agent to a sovereign tier.
4. **Governance and SDLC traceability.** An in-house runtime with an immutable
   trace: live SSE steps, per-agent least-privilege policy, tamper-evident run
   receipts, human/agent audit attribution, and the run's `commits → PR → CI
   checks` graph — so you can always answer *what did the agent do, under what
   policy, on which model, and what shipped?*
5. **Kanban-native agent execution.** Agents and humans share one board. Agents
   are real users with roles; the **done-gate keeps a human accountable** for what
   ships.

---

## What you can do

A run is **observable, controllable, collaborative, and auditable** end to end:

| Capability | What it means |
|---|---|
| **Live trace** | watch a run stream its steps over SSE — no polling, no black box |
| **Pause / resume** | suspend a run at a safe point with its work intact, then continue |
| **Clarifications** | the agent can ask a question mid-run and wait for your answer |
| **Approval gate** | a human checkpoint before a risky action (e.g. opening a PR) |
| **HITL inbox** | one cross-task list of every run waiting on a human |
| **Delivery pipeline** | the run's `commits → PR → CI checks`, live, on the task card |
| **Run receipt** | a tamper-evident record of exactly what each run did |
| **Agent policy** | per-agent least-privilege: allowed tools, token/step budgets, kill-switch |
| **Audit attribution** | every activity logged as human- or agent-driven (immutable) |
| **Fleet console** | the cross-system view: active runs, lifecycle, per-agent rollups, activity charts |
| **Model routing** | the 3-tier provider registry + per-agent model selection |
| **AI Gateway** | the ops view of the serving plane: sovereign routing order, live tier health, served model mix |

Each is documented — with screenshots — in [`docs/modules/`](docs/modules/):
[Human-in-the-loop](docs/modules/HUMAN-IN-THE-LOOP.md) ·
[SDLC graph](docs/modules/SDLC-GRAPH.md) ·
[Governance](docs/modules/GOVERNANCE.md) ·
[Model routing](docs/modules/MODEL-ROUTING.md) ·
[Concurrency & fairness](docs/modules/CONCURRENCY.md) ·
[Observability](docs/modules/OBSERVABILITY.md) ·
[Fleet](docs/modules/FLEET.md) ·
[Agent runtime](docs/modules/AGENT-RUNTIME.md).

For an honest, at-a-glance maturity map — what's production-grade vs
single-node vs early-stage — see
[**Architecture status**](docs/ARCHITECTURE_STATUS.md).

The run card brings the SDLC + governance story together:

![A run card: policy, delivery pipeline, and a verified receipt](docs/modules/images/run-sdlc-receipt.png)

---

## Architecture

A monorepo (npm workspaces) behind **two stable seams** that keep the platform
vendor-neutral:

```
shared/     types + role/permission constants used by both sides
sdk/        the in-house Platform SDK (schema-first: zod → TS + generated Python)
backend/    Express + Prisma + Postgres + the agent runtime
frontend/   Vite + React + TanStack Query + Tailwind
docs/       module guides (with screenshots), architecture, planning, learning
```

- **`RuntimeAdapter`** — the firewall between Lumey and whatever executes a run.
  A deterministic `reference` simulator covers the UI with no model at all; the
  in-house **`native`** runtime executes real runs (ModelClient + ToolRunner +
  Sandbox + ContextEngine + LoopController, plus memory, Outcomes self-grading,
  and multi-agent `delegate`).
- **`ModelClient`** — model-agnostic inference over raw HTTP (OpenAI-compatible),
  fronted by the [3-tier router](docs/modules/MODEL-ROUTING.md). No vendor SDK.

Deep dives: [the in-house SDK + runtime decision record](docs/architecture/in-house-sdk-and-runtime.md)
· [runtime guide](docs/architecture/lumey-runtime-sdk-guide.md) ·
[SDK guide](docs/architecture/lumey-sdk-guide.md) ·
[the colorful learning guide](docs/learning/THE-LUMEY-LEARNING-GUIDE.md) ·
[prompt caching](docs/learning/PROMPT-CACHING.md).

---

## Quick start (local dev)

```bash
# 1. Install (workspaces)
npm install

# 2. Env — copy + edit
cp backend/.env.example backend/.env       # set DATABASE_URL, JWT secrets, (optional) model tiers
cp frontend/.env.example frontend/.env

# 3. Database — apply schema + seed
cd backend
npx prisma migrate deploy                  # fresh DB; for an iterating dev DB use: npx prisma db push
npm run db:seed
cd ..

# 4. Run — backend (:3000) + frontend (:5173) in two terminals
npm run dev:backend
npm run dev:frontend
```

Seeded admin: `admin@example.com` / `Admin@1234` — **rotate before any real user
logs in** (see [docs/ADMIN_PLAYBOOK.md](docs/ADMIN_PLAYBOOK.md)).

### Connect your models

Configure any subset of the three tiers in `backend/.env` (see the **Agent
runtime** section of [`.env.example`](backend/.env.example)). For example, to run
local-first with **GLM-4.6** as a controlled frontier fallback:

```bash
LUMEY_LOCAL_MODEL=qwen2.5-coder:14b                 # tier 1 — sovereign default
LUMEY_FRONTIER_MODEL=glm-4.6                         # tier 3 — controlled
LUMEY_FRONTIER_URL=https://api.z.ai/api/paas/v4      # any OpenAI-compatible endpoint
LUMEY_FRONTIER_API_KEY=<your key>
```

The **Models** page shows what's configured; set an agent's policy model to route
that agent to a specific tier. No code changes — the seam is OpenAI-compatible.

![The Models page — local, self-hosted, and frontier tiers](docs/modules/images/models.png)

---

## Quality & status

```bash
npm run typecheck     # backend + frontend + sdk  → clean (0 errors)
npm run test:unit     # backend + frontend + sdk
npm run lint          # eslint                     → 0 errors, 568 warnings
npm run lint:strict   # eslint --max-warnings 0    → currently FAILS on the warnings
npm run dead-code     # ts-prune — no unused exports
```

**1542 backend + 126 frontend + 39 SDK tests green** (1707 total). **Typecheck is
clean.** `npm run lint` passes with **0 errors and 568 style warnings** (mostly
`no-explicit-any` and unused-vars in scripts/tests); the stricter
`npm run lint:strict` (zero-warning gate) does **not** pass yet — driving that
warning count to zero is tracked, not claimed. Zero dead exports.

**All six phases of the [enterprise plan](docs/planning/ENTERPRISE-PLAN.md)
are complete** — Glass Cockpit (live trace + controls), Human-in-the-Loop, SDLC
graph, Governance, Fleet & Model Routing, and Packaging — plus the durable run
queue, run resume, and the Lumey brand revamp. The full, dated build log is
[`CHANGELOG.md`](CHANGELOG.md); the current product state is
[`PRODUCT.md`](PRODUCT.md).

Docs screenshots are committed assets, regenerated by a Playwright script
([`docs/scripts/capture-screenshots.mjs`](docs/scripts/capture-screenshots.mjs))
that drives the running app — so the docs always show the actual product.

---

## Security & enterprise hygiene

pino structured logging with redaction · JWT alg-pinned + server-side token
revocation · brute-force lockout · helmet/HSTS/CSP/CORS · rate limiting · gitleaks
in CI · HMAC-verified GitHub webhooks · GitHub App short-lived tokens · path-
contained, shell-free sandboxed tool execution · least-privilege agent policies ·
tamper-evident run receipts · immutable agent/human audit attribution. The agent
visibility allowlist keeps agent work out of unauthorised views, server-side. CI
gates every PR with gitleaks, CodeQL, `npm audit`, and a CycloneDX SBOM;
Dependabot keeps dependencies fresh weekly. Version-tagged releases are signed
with keyless Sigstore attestations and re-verified by CI — see
[`docs/RELEASE_HARDENING.md`](docs/RELEASE_HARDENING.md). The full model +
disclosure policy is in [`SECURITY.md`](SECURITY.md), and
[`docs/security/OWASP.md`](docs/security/OWASP.md) goes through the OWASP agent and
LLM risks one by one, including what is still open.

Deploying? See [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) (Railway + Vercel) and the
admin runbook [`docs/ADMIN_PLAYBOOK.md`](docs/ADMIN_PLAYBOOK.md).

---

## Contributing and credits

See [CONTRIBUTING.md](CONTRIBUTING.md). Lumey was created and is maintained by
[Sai Preetham Vudutha](https://github.com/saipreethamvudutha).

## License

Copyright 2026 Sai Preetham Vudutha. Licensed under the [Apache License 2.0](LICENSE).
If you redistribute Lumey, keep the [NOTICE](NOTICE) file with it.
