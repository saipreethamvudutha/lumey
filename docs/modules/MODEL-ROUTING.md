# Model routing module (Enterprise Phase 5)

The sovereign, **local-first** model strategy — three options, one seam. Every run
infers through a single `ModelClient`; this module decides *which* model serves it.

Code: registry `backend/src/modules/agent-runtime/runtime/model/modelProviders.ts`
· client builder `runtime/model/factory.ts` (`modelClientForContext`) · API
`models.handler.ts` (`GET /models/providers`) · UI
`frontend/src/pages/admin/ModelsPage.tsx`.

> **Under contention** — provider-aware routing per project, **strict** (no
> silent fallback) mode, provider concurrency limits + circuit breaker, and how
> to run two projects on two different backends — is documented in
> [CONCURRENCY.md](CONCURRENCY.md).

## The three tiers

| Tier | What | Auth | Env |
|---|---|---|---|
| **LOCAL** | Ollama / llama.cpp on the box — air-gap, zero cost, the default direction | none | `LUMEY_LOCAL_MODEL`, `LUMEY_LOCAL_MODEL_URL?` |
| **SELF_HOSTED** | an OSS LLM on your own server (vLLM / TGI), OpenAI-compatible | optional bearer | `LUMEY_SELFHOSTED_MODEL`, `LUMEY_SELFHOSTED_URL`, `LUMEY_SELFHOSTED_API_KEY?` |
| **FRONTIER** | a hosted frontier gateway — controlled, opt-in | API key (required) | `LUMEY_FRONTIER_MODEL`, `LUMEY_FRONTIER_URL`, `LUMEY_FRONTIER_API_KEY` |

`listModelProviders(env)` always returns **all three** (an unconfigured tier shows
as a setup target), in priority order, each marked `configured` + `isDefault`.

## Routing

`selectProvider(providers, preferredModel?)`:
1. **preferred model** — if `AgentPolicy.model` (P4.2) names a model whose tier is
   configured, use it (per-agent routing);
2. else the **default tier** — `LUMEY_MODEL_BACKEND` (`local`/`self-hosted`/
   `frontier`) when that tier is configured, else the first configured in priority
   order;
3. else the **first configured** tier — **sovereign first** (local → self-hosted →
   frontier), so frontier is only ever the last resort.

The native adapter calls `modelClientForContext({ preferredModel: policy.model })`;
`factory.ts` builds the concrete `HttpModelClient` for the chosen tier (reading its
secret from env, with a tier-appropriate timeout: local 300s, self-hosted 200s,
frontier 120s). Throws loudly at run start — not mid-request — when nothing is
configured.

## API

`GET /api/v1/models/providers` (admin, `analytics.view_portfolio`) →
the tier descriptors. **Redacted**: model id, label, and a credential-stripped
endpoint host only — never an API key or a `user:pass@` URL.

`POST /api/v1/models/providers/:id/check` (same auth) → a live **connectivity
probe** of one configured tier. It never accepts a caller-supplied URL — only a
server-configured tier is probed, selected by id — so there is no SSRF surface.

## Connectivity check

Before you commit a run to a freshly-pasted endpoint + key, you want to know it
actually works. `probeProvider` does the **cheapest possible request** — a `GET`
on the OpenAI-compatible `/models` list (no tokens generated, no completion) —
against the tier's *real* configured endpoint, with an 8s timeout, and classifies
the outcome:

| Status | Meaning |
| --- | --- |
| **healthy** | 2xx — the endpoint answered and the key (if any) was accepted. |
| **auth_failed** | 401 / 403 — reachable, but the API key is wrong or missing. |
| **reachable** | some other non-2xx — the host answered but not as expected. |
| **unreachable** | the request threw (DNS/connection refused) or timed out. |

Latency is reported alongside. The local tier is probed **without** an auth
header (Ollama needs none); key-gated tiers send `Authorization: Bearer …`.

## Provider dialect quirks the client absorbs

The seam is "OpenAI-compatible", but compatible backends disagree at the edges —
and the disagreements are load-bearing for *tool calling*, which is the entire
agent loop. Two are handled in `httpModelClient.ts`; both were found by running
real agents against Google's OpenAI-compatible endpoint, where each on its own
produced a run that emitted **empty assistant turns and never called a tool**.

**1 · `index` is not universal on streamed tool calls.** OpenAI correlates
fragments of the same call across chunks with a per-call `index`. Google's
compatibility layer puts `index` on the *choice* and emits each tool call whole,
with no index on the call itself. Requiring it silently dropped every tool call.
The parser now falls back to the call's array position — correct for
whole-call chunks, unchanged where a provider does send an index.

**2 · Some providers require opaque data echoed back.** Gemini 3.x thinking
models attach a `thought_signature` inside `extra_content` on each function
call, and the API **rejects** a later turn whose call omits it:

> `Function call is missing a thought_signature in functionCall parts. This is
> required for tools to work correctly.`

`ModelToolCall.providerExtra` carries that payload through the loop, the
transcript (so it survives a park/resume), and back onto the wire verbatim. It is
never interpreted — absent in, absent out — so providers that send nothing are
unaffected.

The general rule for this seam: **a field we do not understand is round-tripped,
not discarded**, and a shape we do not recognise degrades to a best guess rather
than to silence. Silent dropping is the failure mode that costs hours, because
the run *looks* healthy while doing nothing.

## UI

The **Models** admin page: each tier as a card with its kind icon, model,
endpoint, a configured/not-configured badge, a "key" chip for key-gated tiers, and
a "default" star on the routed-by-default tier — the sovereign strategy at a
glance. A configured tier also carries a **"Test connection"** button that fires
the probe above and shows the result inline (a green "Reachable · 120ms" chip, an
amber "Auth failed — check the API key", etc.) — so verifying a GLM key is one
click, no run required.

![Models page](images/models.png)

*All three tiers configured here: **Local (Ollama)** serving `qwen2.5-coder:14b`,
**Self-hosted OSS (vLLM/TGI)** serving `mixtral-8x7b-instruct`, and **Frontier API**
serving `glm-4.6` (marked ⭐ default · 🔑 key). The endpoints are shown
credential-stripped; the API key is never sent to the client. This is exactly the
"connect any OpenAI-compatible model" story — e.g. GLM‑4.6 drops into the frontier
(or self-hosted) tier with no code change.*

## API fallback for a stuck run (opt-in)

The health probe below picks a tier *before* a run starts. This setting covers a
run already under way on a local or self-hosted model that cannot finish: the
model stops answering, repeats itself, or its result still fails the acceptance
criteria.

| Mode | What happens |
|---|---|
| `off` (default) | The run stops and hands over to a person. Nothing leaves the network. |
| `ask` | The run waits for a person to approve sending the task to the hosted model. |
| `auto` | The run continues on the hosted model by itself. |

A super admin sets it on the Models page (`PUT /api/v1/gateway/api-fallback`,
audited); `LUMEY_API_FALLBACK` is the default for organizations that have not
chosen. A run moves at most once and keeps its step and token limits. It never
moves when the task has a `privacy:*` label other than `privacy:public`, when a
strict policy does not list FRONTIER, when the spend limit is reached, or when
any of these cannot be read.

## Health-probed fallback (opt-in)

By default the router picks one tier and commits to it — if that endpoint is down,
the run fails at its first model call. With `LUMEY_MODEL_FALLBACK=true`, the router
instead **probes the chosen tier and falls through** the remaining *configured*
tiers, in the same sovereign-first order, until one answers:

1. Order the candidates — the selected tier first, then every other configured tier
   (LOCAL → SELF_HOSTED → FRONTIER).
2. `probeProviderCached` each in turn (a `/models` GET, memoized ~30s so a burst of
   runs never storms the endpoints). A tier is *usable* if it answered at all;
   `auth_failed` (wrong key) and `unreachable` fall through.
3. Use the first usable tier. If none answer, use the primary anyway — so the run
   surfaces a clear model error rather than stalling silently.

A fallback is logged (`[model-router] primary tier unreachable — fell back`), and
the run's `model` field records the tier that actually served it.

> **Sovereignty is why it's opt-in.** Falling from a local/self-hosted tier to a
> **frontier** API sends data across the trust boundary and may cost money — a
> deliberate deployment choice, so it's **off by default**. It only ever falls to
> tiers the deployment *configured*, and the sovereign-first order means frontier
> is reached last.

## Testing

Pure-function units cover the whole router: all-three-on-empty-env, configured +
default detection, the `LUMEY_MODEL_BACKEND` hint (honoured only when that tier is
configured, else first-configured wins), `selectProvider` (preferred-model match →
default → first-configured → null), and **credential redaction** of the endpoint.
Factory units confirm a preferred model routes to the right tier and falls back.
The connectivity probe has its own units — 2xx→healthy (asserting it hits
`<baseUrl>/models` with the bearer key), 401/403→auth_failed, other non-2xx→
reachable, throw/timeout→unreachable, not-configured→unreachable (no fetch), and
the local tier probing Ollama with no auth header. Verified live: Ollama →
*unreachable*, a GLM endpoint with a bad key → *auth_failed · HTTP 401 · ~0.8s*.
The fallback resolver + its cache have their own units (opt-in → no probe;
healthy-primary → no fallback; unreachable/auth_failed primary → falls through;
nothing reachable → primary anyway; cache probes once per TTL window, per tier).
Verified live over real HTTP: a dead LOCAL endpoint + a reachable self-hosted mock
→ fallback **off** chose `qwen2.5-coder:14b` (LOCAL) blindly, fallback **on** chose
`mixtral-8x7b` (SELF_HOSTED) after probing LOCAL unreachable.

## AI Gateway 2.0 (PR6) — routing policies, flight recorder, budgets

The Phase 5 remainder, shipped. Routing stopped being an implementation detail
and became a governed, explainable, billable surface:

**Route policies** (`ModelRoutePolicy`, engine in
`runtime/model/routingPolicy.ts`). Org-declared rules: match runs by
`taskType` / `priority` / `projectId` / `agentId` / `labels` (risk & privacy
tiers ride as labels — `risk:high`, `privacy:restricted`), send matches through
`orderedTargets` (tiers, optionally pinning a model), honouring
`fallbackRules.onUnreachable` (`next-target` probes and falls through; `stay`
doesn't probe). First enabled policy (oldest first) wins; **no match = the
pre-PR6 behaviour verbatim** (agent preference → sovereign-first default), so
policy-free deployments see zero change. A policy whose targets are all
unconfigured falls back to default routing rather than bricking its matches.

**Explainability.** Every resolution — policy, agent-preference, default, or
fallback — produces a `RouteDecisionRecord`: source, a human-readable reason
("policy \"frontier-for-risky\" (labels=risk:high) → FRONTIER:gpt-4o-mini"),
the candidates tried (`FRONTIER:unreachable`, `FRONTIER:budget-exceeded`, …),
and the fallback edge when one happened. The pre-existing
`LUMEY_MODEL_FALLBACK` walk now records its edge too.

**Flight recorder** (`ModelRequestLog`, writes in `gatewayAudit.service`).
Every inference the runtime makes lands one row: tier, model, outcome, the
decision that sent it there, latency, tokens, and **estimated cost in USD
micros** — 0 for sovereign tiers by construction (that IS the story), priced
from the deployment's `LUMEY_MODEL_PRICING` table for frontier, and **null
(never guessed)** for unpriced models. Writes are fire-and-forget and
defensive; probes/embeddings/tests never touch the table.

**Budgets** (`gatewayBudget.service`). `budgetRules` on a policy cap monthly
(calendar-month UTC) frontier spend — org-wide and/or per-agent; the most
restrictive enabled limit binds. Over-budget frontier requests **fall to the
sovereign tier** with `budget-exceeded` recorded on the decision; a
frontier-only deployment fails loudly instead. A broken budget read allows the
request (spend is still recorded) — budget availability can't take the fleet
down.

**API + UI.** `GET/POST/PATCH/DELETE /gateway/route-policies` (writes
SUPER_ADMIN, audited), `GET /gateway/requests` (the log, with decisions),
`GET /gateway/summary` (per-tier/per-model spend, latency p50/p95, errors,
fallbacks, daily cost series, live budget status). The Gateway page grew the
**Spend & operations** rollup (7/30/90d, budget bar, daily-cost chart), the
**Route policies** manager, and the **Recent model requests** log where every
row expands into its route reason. The Observability KPI row gained **Est.
cost** — the reference dashboard's Cost KPI, fed by real request rows.

Verified live: a policy created via the API routed a matching request with the
full explain trail; the flight recorder rolled 4 seeded inferences into
per-tier spend (804 µUSD frontier / $0 local), the budget bar read "$0.0008 of
$5.00", and a budget-exceeded fallback rendered as an amber `FRONTIER→LOCAL`
chip with the reason on the expanded row.

## Several providers at a time

Each tier has a main connection. A super admin can add more servers and paid providers under **Gateway → Providers and servers**, each with its own address, key, price and limit of requests at the same time.

- Their models can be chosen wherever a model can be chosen, and a route policy can name a connection (`connectionId` in the API).
- One marked as a **backup** takes a new run when the main one of its kind does not answer.
- A price is per million tokens. Dollar budgets count only requests with a known price.
- A saved key goes only to the address it was entered for. Change the address, and the key has to be entered again.

A run does not switch between hosted providers halfway.

## Limits and usage

**Gateway → Limits** caps everybody together, a project, a team, a person (for work they asked for) or an agent.

| Limit | When it is reached |
| --- | --- |
| Dollars a month, on hosted models | New requests are refused until it is raised or the month ends |
| Tokens a month, on any model | The same |
| Requests a minute, tokens a minute | Requests wait for the next minute |

All limits that cover a request must have room. The minute counters live in the database, so they hold across several servers. Requests already under way finish, so a monthly limit can be passed by the last few. A request that is cut off before the server says what it used counts as an estimate. A team's limits apply to its missions, also when its agents are picked by hand; a hand-picked crew from several teams falls under the other limits only. People hear at 80 percent and when a limit is reached.

**Who used what** shows requests, tokens and cost by project, team, person or agent.
