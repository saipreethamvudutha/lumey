# Governance module (Enterprise Phase 4)

The "control & audit" layer enterprises ask for first: *prove what an agent was
allowed to do, and what it actually did.* This phase starts with the second half
— a **tamper-evident receipt** of every run.

Code: service `backend/src/services/runReceipt.service.ts` · issued by the
`agent-runtime` module's bus subscriber (`modules/agent-runtime/index.ts`) · read
API `…/runs/:runId/receipt` · UI `frontend/src/components/tasks/RunReceiptPanel.tsx`.

## P4.1 — RunReceipt

**What it is.** When a run comes to rest — a terminal state, or AWAITING_REVIEW
(the common "agent finished, over to a human" point) — we snapshot it and hash
the snapshot. The snapshot (`content`) records:

- identity — run / task / agent ids, model;
- outcome — final status + summary;
- timing — started / ended / duration;
- usage — input / output / total **tokens** (cost is deliberately absent: the
  platform measures tokens, the honest model-agnostic unit; local-first);
- work — step count + step-type breakdown, commit count, the PR (id/number/url/
  state), and check results (total / passed / failed).

**Why it's trustworthy.** The `digest` is computed over a **canonical**
(recursively key-sorted) serialization of `content`, so the hash is stable
regardless of JSON key order. It's an **HMAC-SHA256** when a server secret
(`LUMEY_RECEIPT_SECRET`) is configured, plain **SHA-256** otherwise (`algo`
records which). On read, the service recomputes the digest over the stored
snapshot and returns `verified`: `false` means the row was altered after issuance
(or the signing secret changed). True signing-key rotation / external attestation
is a later step; this gives integrity today with one env var.

**Lifecycle.** A bus subscriber on `run.transitioned` issues the receipt on every
rest transition; the write is an **upsert by runId**, so a run that rests,
resumes, and rests again always carries its latest record. Adapter-agnostic — any
runtime that drives the lifecycle gets receipts for free.

## Data model

| Model | Purpose |
|---|---|
| `RunReceipt` | one per run (`@unique runId`): `digest`, `algo`, `content` (Json snapshot), `issuedAt` |

Migration `20260628040000`.

## API

`GET /api/v1/tasks/:id/runs/:runId/receipt` (taskAccess-gated) → the receipt with
its recomputed `verified` flag, or `null` until the run first rests.

## UI

`RunReceiptPanel` on the run card reads like a certificate: a **Verified /
Tampered** badge (+ the algorithm), the key facts (model, tokens, duration, work
with a PR link and check tally), the **digest** (truncated, click-to-copy), and
when it was issued. Self-hides until a receipt exists; refetches on the run's SSE
signal.

![Run receipt + policy + pipeline on the run card](images/run-sdlc-receipt.png)

*All three governance/SDLC panels stacked on one run: the **Governed by policy**
panel (P4.2), the **Delivery pipeline** (P3), and the **Run receipt** —
`✓ Verified · sha256`, model `qwen2.5-coder:14b`, **23,552 tokens**, **4m 12s**,
work `5 steps · 2 commits · PR #142 · checks 2✓ 1✗`, and the copyable digest. The
"Verified" badge is recomputed on read, so tampering with the stored snapshot
flips it to "Tampered".*

## Testing

Service units cover snapshot assembly (steps/commits/checks counts, token usage)
and — the important one — **tamper detection**: issue a receipt, then mutate the
stored `content` and confirm `verified` flips to `false`. Verified live in the
browser against a fixture (Verified · sha256 · 23,552 tokens · 4m 12s · 2 commits
· PR #142 · checks 2✓ 1✗). No live LLM needed.

## P4.2 — AgentPolicy + Budget + circuit breaker

The receipt's mirror image: it records what a run *did*; the policy governs what
an agent is *allowed* to do. `AgentPolicy` is per-agent (one row per agent User);
**absent ⇒ unrestricted**, so existing agents are unaffected.

- **Kill-switch** (`enabled=false`) — `startRun` refuses to dispatch a disabled
  agent.
- **Tool allowlist** (`allowedTools`) — least privilege, enforced twice: the
  native adapter **filters the advertised toolset** to the allowlist (so a denied
  tool isn't even offered to the model), and the `LoopController` **refuses any
  denied call** with an `ok:false` result + a "Blocked by policy: x" trace entry
  (defence in depth, in case a model hallucinates a tool name).
- **Per-run ceilings** (`maxRunTokens` / `maxRunSteps`) — the circuit breaker:
  resolved into the loop budget, falling back to the adapter default.
- **`model`** — a preferred model id, stored now; Fleet routing (P5) consumes it.

`resolveEffectivePolicy(agentId)` is the single, fully-defaulted read used by the
start gate, the adapter, and the API. `GET /api/v1/agents/:id/policy` (read,
`user.view`) returns the effective policy; `PUT` (admin, `user.edit`) sets it.
FE: a "Governed by policy" panel on the run card.

> **Per-run vs capacity governance.** The ceilings above are the *per-agent, per-run*
> circuit breaker (one run's token/step budget). Governance at the *fleet/provider*
> layer — org & per-project concurrency caps, provider admission control, and a
> provider-level circuit breaker that fails fast when a backend is unhealthy — is a
> separate, complementary control plane documented in [CONCURRENCY.md](CONCURRENCY.md).

![Policy enforcement in the trace](images/run-policy.png)

*Enforcement in action: the agent tried `bash`, which isn't in its allowlist — the
trace shows **"Blocked by policy: bash"** ("…not in this agent's allowed tools"),
and the **Governed by policy** panel summarises the limits in force: 9 tools ·
60,000 token cap · 18 step cap · `qwen2.5-coder:14b`.*

## P4.3 — Activity.actorType (audit attribution)

Every activity-log entry records whether a **HUMAN or an AGENT** performed it,
captured at write time by `logActivity` (derived from the actor, or passed
explicitly from a known agent path to skip the lookup). It is the **immutable
audit fact** — deliberately distinct from the actor's *current* `user.userType`,
which is used for access-masking: `actorType` stays correct even if the user is
later retyped or deleted, and is **indexed** so "every agent-initiated action" is
a cheap compliance query without a join. Existing agent rows were backfilled. The
activity feed renders a "🤖 agent" badge from this field. Migration `20260628060000`.

![Agent attribution in the activity feed](images/activity-actor-type.png)

*The activity feed attributes each action: "**Lumey Agent · 🤖 agent · commented
on / moved** Sales analytics dashboard". The violet `agent` chip is rendered from
the immutable `actorType`, so the audit trail says "this was an agent action" even
if the user is later changed or removed.*

## PR4 — Governance completion (keyring, versioning, attestation, admin UI)

The enterprise-plan slice that closes the three "Not yet built" gaps: rotatable
receipt signing keys, an immutable policy change history, an append-only
attestation export ledger, and the **Governance** admin page.

### Receipt signing keyring (`receiptKeyring.service.ts`)

The trust model: `ReceiptSigningKey` rows carry key **metadata only** — a `kid`,
status (ACTIVE/RETIRED), algorithm tag, timestamps. The HMAC secret for a kid is
**derived on demand** with HKDF-SHA256 over the server master secret
(`LUMEY_RECEIPT_SECRET`, falling back to `JWT_ACCESS_SECRET` — always present) +
the kid. Consequences:

- a database dump can never re-sign a tampered receipt — signing material only
  exists in the environment;
- **rotation never invalidates history**: each receipt stamps the `kid` that
  signed it (`run_receipts.kid`), and verification derives *that* key — retired
  kids verify forever. An **unknown** kid (one this server never minted) is a
  tamper signal → `verified: false`, never a 500;
- kid-signed receipts use `algo: hmac-sha256-hkdf`; **legacy receipts**
  (`kid: null`, issued pre-keyring) keep verifying through the old static path
  (`hmac-sha256` / `sha256`) verbatim.

`GET /api/v1/organization/receipt-keys` lists the keyring;
`POST /api/v1/organization/receipt-keys/rotate` retires the active key and mints
a fresh kid (SUPER_ADMIN, audited as `rotated_receipt_key`). The first receipt
(or rotation) on a fresh install auto-mints the first key.

### Attestation export (append-only)

`POST /api/v1/tasks/:id/runs/:runId/receipt/attestations` verifies the receipt
(refusing to attest tampered content), **INSERTs** a `ReceiptAttestation` ledger
row (digest, kid, target, exportedAt), and returns a portable
`lumey-receipt-attestation/v1` document — everything an auditor needs to
re-verify offline. The receipt row itself is never mutated. `GET` on the same
path reads the export ledger.

### Policy versioning (`AgentPolicyVersion`)

Every `PUT /agents/:id/policy` now writes, in the **same transaction**, an
immutable snapshot of the *resulting* policy state — version n+1, attributed via
`changedById` — and mirrors to the activity feed (`updated_agent_policy`).
`GET /agents/:id/policy/versions` returns the history newest-first with changer
names resolved. An auditor reads any row as a complete policy, no replaying
partial updates.

### Governance page (`/governance`, System nav, SUPER_ADMIN)

The admin editor the plan required: pick an agent → edit its policy (kill-switch
pill, tool allowlist, token/step ceilings, model pin) → **Save policy** appends
the next version, rendered in the **Change history** list below (`v3 · enabled ·
3 tools · ≤80,000 tok · ≤24 steps · qwen2.5-coder:14b · Exargen · just now`).
The **Receipt signing keys** card lists the keyring and carries the **Rotate
key** action (confirm-gated). The run card's receipt panel now shows the signing
`kid` beside the algorithm and offers **Export attestation** (downloads the
portable JSON; recorded in the ledger).

### Data model (migration `20260704110000`)

| Model | Purpose |
|---|---|
| `AgentPolicyVersion` | immutable per-change snapshot: `version` (unique per policy), `snapshot`, `changedById` |
| `ReceiptSigningKey` | kid + status + algorithm + timestamps — never key material |
| `ReceiptAttestation` | append-only export ledger: receipt, digest, kid, target |
| `RunReceipt.kid` | which key signed the digest; `null` = legacy static path |

### Verified live

Two policy PUTs produced attributed v1/v2 snapshots (v3 added from the UI); a
receipt re-issued under `rk-ed46d7966fea` verified `true`, the key was rotated
(`rk-bdf76eb5c49d` now active), and the old receipt **still verified `true`** via
its retired kid; the attestation export returned a verified document, appended
one ledger row, and left the receipt digest byte-identical; a remaining legacy
(`kid: null`, `sha256`) receipt also still verified.

## Not yet built (Phase 4 remainder)

A standalone cumulative `Budget` model with windows (today the ceiling is
per-run) — deliberately deferred until a client asks for cross-run budget
accounting.
