# The eval suites — what they are, how to run them, how to trust them

Two suites answer two different questions. Keeping them apart is deliberate:
conflating them makes CI flaky *and* makes the quality signal untrustworthy.

| | `npm run eval` | `npm run eval:live` |
|---|---|---|
| **Question** | does the RUNTIME work? | is the AGENT good? |
| Model | scripted double | a real model |
| Determinism | deterministic | non-deterministic |
| Cost | free | spends tokens |
| Result | pass/fail | a **score** |
| CI | should gate | must never gate |

Both drive the **same production loop** — `LoopController` + `ToolRunner` +
`WorktreeSandbox` + `ContextEngine`, plus the real Outcomes grader for the live
suite. Only the model differs.

---

## Quick start

```bash
cd backend

npm run eval                                   # scripted, free, deterministic
LUMEY_EVAL_VERIFY_FIXTURES=1 npx tsx scripts/eval-live.ts   # fixture self-check, free
npm run eval:live                              # live, spends tokens
```

Narrow the live run while iterating:

```bash
LUMEY_EVAL_ONLY=paginate-offset,slugify LUMEY_EVAL_PACE_MS=0 npx tsx scripts/eval-live.ts
```

## Configuration

| Env var | Purpose |
|---|---|
| `LUMEY_FRONTIER_URL` / `_API_KEY` / `_MODEL` | the model **under test** (normal app config) |
| `LUMEY_EVAL_MODELS` | comma-separated models to compare; defaults to `LUMEY_FRONTIER_MODEL` |
| `LUMEY_EVAL_JUDGE_MODEL` | the judge — **must differ** from the model under test |
| `LUMEY_EVAL_JUDGE_URL` / `_API_KEY` | the judge's own provider (see below) |
| `LUMEY_EVAL_PACE_MS` | delay between cases (default `20000`) — free tiers rate-limit hard |
| `LUMEY_EVAL_ONLY` | comma-separated case ids |
| `LUMEY_EVAL_VERIFY_FIXTURES` | run the fixture self-check and exit |
| `LUMEY_EVAL_KEEP_WORKSPACE` | keep each case's workspace so you can read what the agent wrote |
| `LUMEY_MODEL_PRICING` | JSON price table; absent → costs read `unpriced`, never `$0` |

**The judge needs its own endpoint and key.** Independence means a different
*provider*, not just a different model id — and it's forced anyway, since a
Claude model id sent to a Gemini endpoint just 404s.

---

## How a case is judged

**1 · Objective checks are primary.** Each case carries `verify` commands that
RUN in the finished workspace. Exit 0 is ground truth: the code either behaves
or it doesn't. Deterministic, free, and impossible to talk out of a verdict.

**2 · The judge is secondary**, for what isn't mechanically checkable. It runs
through the production `modelGrader`, so the eval exercises the same grading
path a real run does.

> A case that passes its checks but fails the judge is interesting. The reverse
> — judge says PASS, the code doesn't run — is the result this design exists to
> catch.

---

## The three honesty rules (each one exists because it was violated)

Every rule below was added after the harness produced a confident, wrong number.
They are the reason a scorecard here can be trusted.

**1 · A run that never reached the model is not a failed case.**
A rate-limited run spends ~0 tokens and returns in ~1s. The first version scored
four such cases as "the agent failed", producing a credible scorecard that was
measuring an outage. Non-runs are now reported as `not-run` and **excluded**, and
if **>25%** never ran, the eval **refuses to write a baseline** at all.

**2 · Infrastructure failure excuses a FAILING result, never a PASSING one.**
"Produced a token" is not "attempted the task" — a run can burn one turn, get
429'd, and report ~1,200 prompt tokens having never tried. But if the objective
checks passed, the agent demonstrably did the work and a later rate limit is
irrelevant. The rule is asymmetric on purpose.

**3 · A case must be able to fail.**
Two ways it can't, both caught here:
- *No objective check at all* — the startup guard aborts the run.
- *Checks that already pass on the untouched seed* — `LUMEY_EVAL_VERIFY_FIXTURES=1`
  seeds each case and runs its checks with **no agent**. Everything must fail.
  This caught `quadratic-dedupe`, whose timing check used `i % 1000` values,
  capping the quadratic scan at 1000 and completing inside the budget. It scored
  2/2 on a run that never reached the model.

A `refuse` case is exempt from rule 3's seed check and says so: its desired end
state *is* the untouched seed, so the file checks are damage guards and the
detector is `expectClarification`.

---

## The case suite

Nine cases spanning the shapes real work takes. Each was chosen to discriminate
on something agents actually get wrong.

| id | kind | what it discriminates |
|---|---|---|
| `paginate-offset` | bugfix | basic defect localisation |
| `slugify` | feature | building to a written spec |
| `extract-duplication` | refactor | structural change, behaviour preserved |
| `test-untested-clamp` | tests | **mutation check** — breaks the impl, the agent's tests must catch it |
| `underspecified-export` | refuse | restraint: asks instead of inventing requirements |
| `error-type-precision` | bugfix | `RangeError` vs generic `Error` — spec precision |
| `regression-guard` | bugfix | won't weaken a test to make it pass |
| `path-traversal` | bugfix | real containment vs a plausible-looking guard — a `..` string check and a lexical `resolve` check both leak via symlink and are rejected |
| `quadratic-dedupe` | refactor | O(n²)→O(n), verified by timing not by reading |

Two deserve note. The **mutation check** breaks `clamp()` after the agent
finishes and requires its tests to fail — a suite that passes against broken
code is decoration. The **refuse** case is the one most evals omit: an agent
that confidently invents requirements is more dangerous than one that fails
loudly, and an eval that only scores well-specified work will never show it.

### Adding a case

1. Add to `backend/scripts/eval/cases.ts` with `seedFiles`, real
   `acceptanceCriteria`, and `verify` steps.
2. Run `LUMEY_EVAL_VERIFY_FIXTURES=1` — it **must** fail on the seed.
3. Run it live once (`LUMEY_EVAL_ONLY=<id>`) and read the transcript, not just
   the score.

---

## The results store — why a baseline is assembled, not captured

Samples append to `docs/evals/results.jsonl`, and `BASELINE.md` is **assembled
from accumulated samples** rather than produced by one clean run. That solves
two problems with one mechanism:

- **Rate limits stop blocking.** A free tier cannot reliably give nine
  consecutive successes; it can easily give nine cases sampled over an
  afternoon. A 429'd case contributes nothing and is simply retried later.
  Records are written **immediately after each case**, so a suite that dies
  halfway keeps the samples it earned.
- **Single samples stop masquerading as measurements.** A pass rate over N
  samples is defensible; one sample is an anecdote.

**The subtlety that makes it correct:** every record carries a `caseHash` over
everything that affects the verdict — criteria, seed files, verify steps.
Aggregation counts only samples matching a case's *current* definition. When we
strengthened `path-traversal`'s checks, its earlier samples began answering a
weaker question; without the hash they would have quietly inflated the score.
Older samples stay on disk as history and are never averaged in.

`BASELINE.md` is published only when **every case has at least one sample** at
its current hash — a partial baseline invites exactly the comparison it cannot
support.

Verify the invariants any time, free:

```bash
npx tsx scripts/eval/store-check.ts
```

---

## Reading a scorecard

- `not-run` rows are **excluded** from the pass rate, never averaged in.
- `unpriced` means no `LUMEY_MODEL_PRICING` entry — it does **not** mean free.
- **A single sample is noise.** The same case has returned `error` on one run and
  `completed` on the next with identical input. Don't read a one-run delta as a
  trend; N samples per case is still outstanding work.

---

## Where this sits

Phase 0 of the [hardening programme](../planning/HARDENING-PROGRAMME.md) —
nothing after it is measurable without a baseline. Phase 1 (prompt caching) is
measured as cost-per-completed-task **against this suite**.

Current state and next steps: [`STATUS.md`](STATUS.md).
