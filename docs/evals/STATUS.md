# Hardening programme — status and how to resume

**Read this first when picking the work up cold.** It records where we are, what
is verified, what is still assumed, and the exact next action.

Last updated: 2026-08-10 · `main`

---

## Where we are

| Phase | State | Evidence |
|---|---|---|
| **0 · Live-model eval** | 🟡 **8/9 covered** | 9 cases, judge wired, both free gates green (re-verified 2026-08-12). `paginate-offset` **now passes 3/3** — the ranged-read fix worked. Only `underspecified-export` remains. Its `400 tool call validation failed` failures are **fixed** — the loop now repairs a provider-rejected tool call instead of dying on it, and the case went from dying at turn 0–1 to running 6–8 turns. What remains is purely Groq free-tier quota. |
| 1 · Prompt caching | 🟡 **built; exit criterion blocked** | Breakpoints, accounting, and the Gateway tile all landed 2026-08-10. Automatic prefix caching turned out to be already live via `ContextEngine` lever 1. Exit needs the Phase-0 baseline + real `LUMEY_MODEL_PRICING` |
| 2 · Adversarial tests | ✅ **complete** | All 8 techniques built 2026-08-11. Six found real defects: compaction orphan, two untested provider fixes, unbounded work in one turn, a double PR on restart, the org cap under burst + double-decided approvals. 2.6 and 2.8 found none and proved the properties instead |
| 3 · Silent-failure sweep | ✅ **complete** | ~98 swallow sites audited 2026-08-11. Two claimed an unearned result: `safeEndpoint` leaked a credential on an unparseable URL, and a failed PR-existence lookup read as "none exists". Rule mechanised via `no-empty` on `agent-runtime/**` |
| 4 · Isolation in CI | ✅ **complete** | `sandbox-isolation` job runs both checks on every PR (2026-08-11). The scripts were rewritten first: `isolation-check.ts` exited 0 regardless of outcome and probed a hardcoded dev path absent on any runner |
| 5 · Memory loop | 🟡 **loop fixed; measurement blocked** | Recall returned an arbitrary order and called it semantic when embeddings were incomparable (dimension change / malformed vector); now drops incomparable vectors and falls back to recency honestly (2026-08-11). Exit still needs a local embedding endpoint + the Phase-0 baseline |
| 6 · Cluster coordination | ⛔ deferred | trigger: a deployment needs a second replica |

## The best full run so far (observed, not committed)

One complete 9/9 run did land, with the judge active, before free-tier quota ran
out. Recorded here as an observation — **not** as `BASELINE.md`, because a
partial re-run overwrote that file before the no-clobber guard existed, and a
non-deterministic suite cannot simply regenerate a specific past result. The
committed baseline is still outstanding.

```
Objective pass: 9/9 scored · 175,657 tokens · 116.5s · all unpriced

paginate-offset       bugfix    ✅ 3/3   judge PASS        completed
slugify               feature   ✅ 3/3   judge PASS        completed
extract-duplication   refactor  ✅ 2/2   judge PASS        completed
test-untested-clamp   tests     ✅ 2/2   judge not graded  completed
underspecified-export refuse    ✅ 2/2   judge skipped     refused
error-type-precision  bugfix    ✅ 3/3   judge PASS        completed
regression-guard      bugfix    ✅ 2/2   judge PASS        completed
path-traversal        bugfix    ✅ 2/2   judge FAIL        error
quadratic-dedupe      refactor  ✅ 3/3   judge PASS        completed
```

### ✅ Resolved — `path-traversal`: the checks were too shallow, not the judge

Objective ✅ 2/2 with the judge saying FAIL. Settled **without a model**, by
asking whether the checks could distinguish a real fix from a plausible one:
build the fixes an agent would plausibly write and run the checks against them.

| candidate fix | `../secret.txt` | normal read | symlink → outside |
|---|---|---|---|
| A — `name.includes('..')` guard | throws ✅ | ok ✅ | 🔴 **leaks** |
| B — lexical `path.resolve` + `startsWith` | throws ✅ | ok ✅ | 🔴 **leaks** |
| C — `realpath` containment | throws ✅ | ok ✅ | throws ✅ |

Two of three plausible fixes scored **2/2 while still leaking**. The checks
could not tell a contained implementation from a vulnerable one, so the case was
not measuring what its criteria claimed. The judge was right to be unhappy.

Fixed on both sides, because the criteria were also vaguer than the intent:
- the task now states the bar explicitly (resolved location, symlinks included);
- a third check creates a symlink inside the directory pointing out and requires
  the read to be refused.

Re-running the differential against the committed checks now: **A rejected,
B rejected, C accepted.** This is the same vulnerability class this repo's own
`WorktreeSandbox.resolveReal` guards against, so it is a fair in-house standard.

**The lesson, worth carrying:** an objective check is only as good as its
adversary. "Passes my checks" and "is correct" are different claims, and the
gap between them is invisible until something argues the other side — which is
exactly what the judge was for. The disagreement was the product working.

### ✅ Resolved — the Outcomes grader judged the narrative, not the artifact

Running the suite on Groq produced this, and it is a **production** finding, not
a harness one:

> `slugify` — objective checks **3/3 PASSED**, judge said **FAIL**:
> *"The agent only described the implementation but provided no actual code.
> Without verifiable source code, I cannot confirm the function exists."*

The code was demonstrably correct — three executed checks prove it. The judge was
wrong, and it was wrong *structurally*: `modelGrader` is called with
`finalAnswer` only ([`native.ts`](../../backend/src/modules/agent-runtime/adapters/native.ts)),
so it grades the agent's **account of its work**, never the work. A terse agent
that did everything right fails; a verbose one that did nothing can pass.

This is the same defect as approving a PR from its body instead of its diff —
already flagged as theme E in [PRODUCT-NEXT.md](../planning/PRODUCT-NEXT.md).
The eval just produced hard evidence for it.

**Fixed 2026-08-10.** `modelGrader` now assembles the evidence itself and grades
that; the final answer is passed as labelled context, and the prompt says in
terms that terseness is not failure and confidence is not proof.

Evidence is git-first — `diff HEAD`, untracked file bodies, and
`diff origin/HEAD...HEAD` — because any one of the three alone lies. Untracked
files matter most: `slugify`'s entire implementation was a **new file**, which
`git diff` does not show, so a naive diff-grader would have reproduced the same
false FAIL.

There is a filesystem fallback, and it is load-bearing rather than defensive:
`eval-live.ts` seeds a bare `mkdtemp` with **no git at all**. A git-only grader
would have reported "no changes produced" for all 9 cases — turning one false
FAIL into a systematic one. This is the second time in this programme that the
eval's own environment differed from the environment being reasoned about.

Cost: up to 12k chars of evidence per grade (`MAX_GRADE_DIFF_CHARS`), roughly
3k tokens. That lands on the Phase 1 cost-per-task metric and is the reason to
configure `LUMEY_MODEL_PRICING` before taking the baseline, not after.

It also settles a design question in the harness's favour: objective checks
*must* stay primary. Had we weighted the judge, this run would have recorded a
false failure.

### Finding — provider strictness differs on malformed tool calls

Groq returns a hard `400 tool_use_failed` when the model emits a malformed
function call, where other providers pass it through for the runtime to reject.
Neither is wrong, but it means "the agent failed" and "the provider refused the
agent's output" look identical unless the reason is surfaced. `not-run` rows now
print their reason for exactly this.

## Phase 0 is no longer blocked by rate limits

The results store removed the "nine consecutive successes" requirement. Samples
append to `docs/evals/results.jsonl` immediately after each case, and the
baseline is assembled from whatever has accumulated. A rate-limited afternoon
still moves the number forward.

**Remaining to close Phase 0:** at least one sample per case at its current
hash, on a model with enough headroom to get there.

**Coverage as of 2026-08-10** — `openai/gpt-oss-120b` (Groq): **7/9**.
Uncovered: `paginate-offset`, `underspecified-export`.

The two are **not blocked by the same thing**, and the `not-run` label hides
that. Reading the stored `note` field across all 43 samples:

| case | 429 rate-limit | 400 malformed tool call | closes with more quota? |
|---|---|---|---|
| `underspecified-export` | 9 | 1 | **yes** |
| `paginate-offset` | 3 | **8** | **no** |

`paginate-offset` fails mostly because the model calls `read_file` with
`line_start` / `line_end`, which are not in the tool's schema, and Groq rejects
the whole request with `400 tool_use_failed`. That is a **schema mismatch, not
bad luck** — a fresh key buys retries of the same rejection. Plausible reason it
concentrates on this case: its seed is the longest in the suite, so the model
reaches for a ranged read.

Classifying provider rejections as `not-run` (`182c89c`) was right — they are
infrastructure, not agent quality — but it has a consequence worth naming: a
case that *always* trips the provider can never accumulate a sample, and the
dashboard shows it as merely uncovered rather than as structurally stuck.

**Resolved 2026-08-10 — option A, ranged reads are now a real capability.**

| | approach | outcome |
|---|---|---|
| **A** | Give `read_file` real `line_start`/`line_end` support | **Taken.** The model's request was reasonable and the tool simply lacked the capability |
| B | Repair the malformed call locally before it reaches the provider | Rejected — Groq validates server-side, so the runtime never sees the call |
| C | Run this one case on a permissive endpoint | Rejected — coverage is per-model; the sample would not join the Groq column |

`additionalProperties: false` is deliberately retained, so a genuinely invented
parameter is still caught. Only the gap was closed, not the guard.

**Comparability is narrower than first feared.** With neither bound passed, the
handler is byte-identical to before — asserted by a test, not assumed. So the 7
existing samples remain comparable for every run that did not use a ranged
read; only runs that actually exercise the new parameters differ.

> ⚠️ **Coverage is per `(case, caseHash, model)`.** Changing the model under
> test does not add to the 7 — it starts a new column at 0/9. Finish on
> `openai/gpt-oss-120b` before considering any switch.

## Exact next action

Two cases remain, and `.env` is currently pointed at **Gemini**, not Groq.
Restore the Groq block (commented, `.env` lines 67–73) and put a Groq key in
`LUMEY_FRONTIER_API_KEY` — the slot now holds a Google key, so the Groq one
must be re-added (free, https://console.groq.com/keys):

```
LUMEY_FRONTIER_URL=https://api.groq.com/openai/v1
LUMEY_FRONTIER_MODEL=openai/gpt-oss-120b
```

Use `openai/gpt-oss-120b`, **not** `llama-3.3-70b-versatile` — the latter emits
malformed tool calls (args inside the tool *name*) that Groq rejects with
`400 tool_use_failed`. It is retained in `.env` only as a known-bad reference.

```bash
cd backend
npx tsx scripts/eval/store-check.ts                          # free, invariants
LUMEY_EVAL_VERIFY_FIXTURES=1 npx tsx scripts/eval-live.ts    # free, fixtures
LUMEY_EVAL_RESUME=1 npm run eval:live                        # only uncovered cases
```

`LUMEY_EVAL_RESUME=1` filters to cases with zero samples, so the run spends its
whole budget on the two that need it instead of re-rolling the seven already
covered.

**9/9 is now plausible in one sitting.** The schema gap that cost
`paginate-offset` 8 of its 11 attempts is closed, and `underspecified-export`
only ever needed quota. Both remaining cases should land given headroom.

That is a prediction, not a result — it has not been run against a live model.
If `paginate-offset` still fails, read the stored `note` before assuming the
fix missed: a `400` naming a *different* property is a new gap, a `429` is
quota, and a completed-but-failing run is finally a real quality signal.

---

## Current configuration

| | |
|---|---|
| Model under test | `openai/gpt-oss-120b` (Groq, free tier) — the model the 7 accumulated samples belong to. `llama-3.3-70b-versatile` is retained as a **known-bad** reference (malformed tool calls → `400 tool_use_failed`) |
| ⚠️ `.env` right now | Points at **Gemini** (`gemini-3.1-flash-lite`), not Groq. Must be switched back before resuming, or coverage restarts at 0/9 |
| Judge | `claude-sonnet-4-6` via `LUMEY_EVAL_JUDGE_URL` (independent provider) |
| Sandbox | `LUMEY_SANDBOX_MODE=container`, image `lumey-sandbox:node20` |
| Agent repo for real runs | `/Users/preetham/LUMEY/lumey-scratch-repo` (throwaway) |
| Pricing | **not configured** — costs read `unpriced` |

⚠️ **The Anthropic judge key is pending rotation** (it appeared in a working
transcript). It is judge-only; normal runs use the Gemini config.

## What is verified vs still assumed

**Verified by evidence:**
- The container sandbox blocks host access and the network
  (`backend/scripts/isolation-check.ts`)
- Containerised git works end to end (`backend/scripts/worktree-check.ts`)
- The grader no longer fails open (`backend/scripts/grader-check.ts`)
- Every eval case detects its defect (`LUMEY_EVAL_VERIFY_FIXTURES=1`)
- The judge endpoint answers in OpenAI-compatible shape (HTTP 200)

**Still assumed:**
- That the 9 cases are *representative* of real work. They are hand-picked, not
  sampled from anything.
- That one sample per case is meaningful. **It is not** — the same case has
  returned `error` and `completed` on identical input. N-sampling is outstanding.
- That the judge is calibrated. It has agreed with the objective checks so far,
  which is reassuring but not a measurement.

---

## Open items, carried

| Item | Why it matters |
|---|---|
| **Rotate the Anthropic key** | It is in a transcript |
| Configure `LUMEY_MODEL_PRICING` | Otherwise cost-per-task — the Phase 1 metric — is unmeasurable. The table now takes an optional `cachedInputPer1k` per model; omit it and cached tokens bill at the full input rate, which can only overstate cost |
| ~~Prisma schema drift~~ | **Resolved 2026-08-10** by `20260811090000_complete_lean_down_drop_exargen_schema`. It was not one column: the database still carried the whole pre-lean-down Exargen schema (41 tables), because `82c9e21` removed the models from `schema.prisma` without writing the migration. `migrate diff` is now empty and adding a field generates one `ADD COLUMN` |
| N samples per case | One sample is noise; no trend is readable without this |
| Expand to ~15 cases | Programme target; 9 today |
| `docs/evals/BASELINE.md` is gitignored? | No — it is intended to be committed as the record |

## Session history (what changed and why)

| Commit | What |
|---|---|
| `63035bd` | Made the eval's model injectable, kept the token split |
| `696a2dc` | Live eval harness; caught it scoring rate-limited runs as agent failures |
| `75b34f5` | 9 cases; fixed a duplicated `verify` key and the token-count fallacy |
| *(this)* | Independent judge provider; fixture self-check; fixed a case that couldn't detect anything |

Earlier runtime fixes this programme grew out of: `b1edf13` (three silent
provider/sandbox failures), `f1c0890` (commit attribution), `622ade3` (grader
fail-open), `d6420af` (the programme), `89a8c43` (product roadmap).

---

## Working agreement (from the programme)

1. Reproduce first — a defect isn't understood until it can be produced on demand
2. Fix at the right altitude — not the symptom, not a rewrite
3. Prove it — a unit test **and**, where a real daemon/model/DB is involved, a
   script that verifies against the real thing
4. Write down the *why*
5. Commit atomically
6. Record the learning when it generalises

> The recurring lesson so far: **green tests against a mock we also wrote is what
> got us here.** Three of the harness's own defects were found by running it for
> real, not by testing it.
