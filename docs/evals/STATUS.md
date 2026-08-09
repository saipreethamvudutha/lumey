# Hardening programme — status and how to resume

**Read this first when picking the work up cold.** It records where we are, what
is verified, what is still assumed, and the exact next action.

Last updated: 2026-08-09 · `main`

---

## Where we are

| Phase | State | Evidence |
|---|---|---|
| **0 · Live-model eval** | 🟡 **built, samples accumulating** | 9 cases, judge wired, fixture + store self-checks green. Baseline assembles from `results.jsonl` once every case has a sample. |
| 1 · Prompt caching | ⚪ not started | `cache_control` exists only in `planParser.ts`, absent from `httpModelClient.ts` |
| 2 · Adversarial tests | ⚪ not started | 8 techniques scoped in the programme doc |
| 3 · Silent-failure sweep | ⚪ not started | |
| 4 · Isolation in CI | ⚪ not started | scripts exist, run by hand |
| 5 · Memory loop | ⚪ not started | no embedding model configured |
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

## Phase 0 is no longer blocked by rate limits

The results store removed the "nine consecutive successes" requirement. Samples
append to `docs/evals/results.jsonl` immediately after each case, and the
baseline is assembled from whatever has accumulated. A rate-limited afternoon
still moves the number forward.

**Remaining to close Phase 0:** at least one sample per case at its current
hash, on a model with enough headroom to get there.

## Exact next action

Needs a **Groq API key** (free, https://console.groq.com/keys) for
`llama-3.3-70b-versatile` as the model under test — Gemini's preview-model
free tier is the tightest limit we have hit.

```bash
cd backend
npx tsx scripts/eval/store-check.ts                          # free, invariants
LUMEY_EVAL_VERIFY_FIXTURES=1 npx tsx scripts/eval-live.ts    # free, fixtures
npm run eval:live                                            # accumulate samples
```

Re-run `eval:live` until every case has a sample; `BASELINE.md` writes itself
when coverage is complete. Then commit it and move to Phase 1.

---

## Current configuration

| | |
|---|---|
| Model under test | `gemini-3.1-flash-lite` (Google OpenAI-compatible endpoint, free tier) |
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
| Configure `LUMEY_MODEL_PRICING` | Otherwise cost-per-task — the Phase 1 metric — is unmeasurable |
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
