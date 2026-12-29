# Lumey

**A small AI engineering team that lives on your computer.**

Created by [Sai Preetham Vudutha](https://github.com/saipreethamvudutha).

Give the team a goal. The agents plan it, write the code, run the tests, fix what fails and
review each other. You watch it happen, and nothing reaches your main branch until you
accept it. It runs on local models: no account, no subscription, no paid API.

![Your team at work](docs/modules/images/crew.png)

**Meet the Lumeys.** Bloop coordinates, Byte writes code, Glitch hunts bugs, Dotty tests, Bonk guards, and five more. What they do on screen is what they are really doing. Change them or make your own. [See them all](docs/brand/lumeys/README.md).

## One board for people and agents

People and agents pick up cards side by side. An agent moves its own card, asks when something is unclear, and stops at **In Review**. Only a person can call it done, and every move is on the record.

![An agent takes a card on the board, asks a question, passes the tests, and a person approves it](docs/demo/board.webp)

This is a real run on a laptop with a 4 GB local model, partly sped up.

## People and agents, one team

- **Take over, hand back.** Stop the agents, do the hard part yourself, hand it back. They carry on from your changes.
- **Talk to them while they work.** Write to an agent on its card, and it reads you before its next step.
- **Point at the line.** Comment on a line of the code, as in a review. The team gets every comment with its place.
- **They learn from you.** Correct an agent, and Lumey drafts a rule from it. It counts only after you approve it.
- **They reach you.** An agent that waits can send you an email or a Slack message. In Slack you can allow or refuse on the spot.
- **Read what happened overnight.** Every run, card move and decision is recorded, with the reason.

![A person has taken over a mission](docs/modules/images/takeover.png)

## Under control

- **Real work in real git.** Every step runs in its own copy of the project. Lumey runs the tests itself, so an agent cannot talk its way to "done".
- **Local first.** Ollama, llama.cpp, MLX, vLLM or any OpenAI-compatible server. Lumey looks at your hardware and suggests a model that fits. A paid API is used only if you connect one and allow it.
- **MCP both ways.** Agents can use the MCP servers you connect. Other AI clients can hand work to your team.
- **Limits that hold.** Allowed tools, approvals, token, step and time limits are enforced by code, not by asking the model nicely.
- **An AI gateway inside.** Several providers side by side, rules for which work may go where, and budgets and rate limits for a project, team, person or agent.

## Quick start

You need [Node.js 22 or newer](https://nodejs.org), [git](https://git-scm.com), and Docker
or Podman running (for the database). On Windows, Git for Windows includes the bash that
agents need. [Ollama](https://ollama.com) is the easiest way to run models.

```bash
git clone https://github.com/saipreethamvudutha/lumey.git
cd lumey
npm run setup
npm start
```

Setup takes a few minutes. It checks the computer, prepares a database, builds Lumey and
creates your account. The password is shown once, so save it. Then open
<http://localhost:3000>, pick a model, and give the team its first goal.

`npm run doctor` says what is missing without changing anything. Running `npm run setup`
again after an update keeps your settings and data. To use your own PostgreSQL 14 or
newer instead of a container, put `DATABASE_URL` in `backend/.env` first.

## What to expect from local models

Be realistic about small models. On a laptop with 6 GB of graphics memory and a 4 GB model, a
team finished 11 of 18 small coding goals, most in under two minutes, and all 11 were correct
by checks the agents never saw. The other seven stopped as **Blocked** and said why. A larger
model should help more than any setting. See
[how we measured and how to measure yours](docs/architecture/local-model-performance.md).

## Guides

[Agents, teams and missions](docs/AGENTS_GUIDE.md) · [MCP](docs/MCP.md) ·
[Models, budgets and limits](docs/modules/MODEL-ROUTING.md) ·
[Email and Slack](docs/modules/ALERTS.md) · [Security](SECURITY.md) ·
[OWASP risks](docs/security/OWASP.md) · [Sandbox](docs/security/SANDBOX.md) ·
[Deploying for a team](docs/DEPLOYMENT.md) · [What is mature and what is not](docs/ARCHITECTURE_STATUS.md)

Projects, sprints, the board and the inbox each have a guide in [`docs/modules/`](docs/modules/).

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
  The in-house **`native`** runtime executes real runs (ModelClient + ToolRunner +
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

## Develop

```bash
npm ci
cp backend/.env.example backend/.env       # set DATABASE_URL and the two JWT secrets
npm run build -w shared
cd backend && npx prisma migrate deploy && npm run db:seed && cd ..
npm run dev:backend                        # http://localhost:3000
npm run dev:frontend                       # http://localhost:5173, in a second terminal
```

The demo data has the account `admin@example.com` / `Admin@1234`. Never use it on a
server other people can reach. `npm run setup` does not load demo data.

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

## Checks

```bash
npm run typecheck
npm run lint
npm run test:unit
```

The database tests need a throwaway PostgreSQL: see [docs/TESTING.md](docs/TESTING.md).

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
