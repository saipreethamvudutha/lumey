# Hardening programme — from "the machine runs" to "the work is good"

The enterprise plan's six phases are complete: the runtime, the governance
spine, the SDLC graph, fleet, routing, packaging. The architecture is sound and
the seams are real. This programme is about the next problem, which is a
different kind of problem.

## The thesis

**We have 1,867 tests that prove the machine works and roughly zero that prove
the agent is good.**

That is not a slight on the suite — it is precise. The tests validate Lumey
against a *scripted* model, so they pin runtime behaviour (tool dispatch,
budgets, park/resume) extremely well. What they cannot do is tell us whether a
real agent, on a real repo, produces work worth merging. Nor can they catch a
defect that lives in the gap between our assumptions and a provider's reality —
because the mock encodes the same assumption the production code does.

The evidence is recent and concrete. The first time an agent ran end to end
against a real repo and a new provider, it surfaced **five defects in an
afternoon** that 1,867 green tests had never touched:

| Defect | How it failed |
|---|---|
| Streamed tool calls dropped when a provider omits `index` | `return null` — discarded, no error |
| `thought_signature` not round-tripped | Field silently dropped on serialise |
| Container sandbox broke all git | Error swallowed into an empty string |
| Commits inherited the host's `~/.gitconfig` | Wrong attribution, but plausible-looking |
| Grader claimed a pass it never made | `passed: true` on any error |

Every single one **failed silently**. Nothing threw. Each looked healthy while
doing nothing, which is why they survived so long and cost hours each to find.

Two conclusions drive this programme:

1. **We must measure what the agent produces**, not only that the plumbing
   moves. Everything else — prompts, context packing, routing, skills — is
   unfalsifiable until we can.
2. **Silent degradation is our dominant bug class.** We should hunt it
   deliberately and with methods designed to find it, rather than waiting for
   the next production surprise.

## At a glance

Ordered by leverage, not by comfort. Each phase states its **exit criteria** —
the evidence that closes it — because "done" must be observable.

| # | Phase | Why now | Effort | Exit criteria |
|---|---|---|---|---|
| 0 | **Live-model eval harness** | Nothing else is measurable without it | M (~3–5 d) | A scored baseline for ≥2 models over ≥15 real tasks, re-runnable in one command |
| 1 | **Prompt caching in the agent loop** | Largest single cost lever; pattern already exists in the codebase | S (~1–2 d) | Cached-token accounting visible per run; measured cost reduction on the Phase-0 baseline |
| 2 | **Adversarial test programme** | Our dominant bug class needs methods built to find it | L (ongoing) | Each technique below landed with ≥1 real defect found or an explicit "clean" finding |
| 3 | **Silent-failure sweep** | Systemic, and we now know the shape | M (~3 d) | Every `catch`/`?? []`/`return null` in the runtime audited; lint rule where mechanisable |
| 4 | **Isolation validation in CI** | Container mode is the only real boundary; today it's verified by hand | S (~1 d) | `isolation-check` + `worktree-check` run on every PR against a live daemon |
| 5 | **Close the memory loop** | Infrastructure built, never exercised | M (~3 d) | Semantic recall measurably improves a Phase-0 metric, or is honestly retired |
| 6 | **Cluster-wide coordination** | Deferred on purpose — a problem for after customers | L | Trigger: a deployment genuinely needs a second replica |

---

## Phase 0 — Live-model eval harness

`backend/scripts/eval-runtime.ts` already replays fixture sessions through the
**real** loop with a scripted model, and its own header names the next step:

> *"pointing the same cases at a live ModelClient turns it into a model/policy
> quality eval with zero harness changes."*

We take that step.

**Build:** a fixture suite of ~15–20 tasks on throwaway repos, each with real
acceptance criteria, spanning bug-fix / small-feature / refactor / test-writing
/ "should refuse" (under-specified work an agent ought to push back on rather
than guess at).

**Score per case:** criteria met (judged, then spot-checked by hand), turns to
completion, tokens in/out, wall-clock, cost, and *failure mode* when it fails —
because "ran out of steps" and "confidently wrong" need different fixes.

**Run across** at least two models and both autonomy modes that matter
(`DRAFT`, `EXECUTE_WITH_APPROVAL`).

**Exit:** `npm run eval:live` produces a committed scorecard. We have a baseline
number we can regress against. Every later phase is measured against it.

> **Watch for:** the grader judging its own model's work. Use a different model
> as judge than the one under test, and hand-verify a sample every run —
> a self-grading eval is a mirror, not a measurement.

---

## Phase 1 — Prompt caching in the agent loop

`cache_control` appears exactly once in the codebase — in
`providers/planParser.ts`, the plan-ingestion feature, which also tracks
`cacheReadInputTokens`. It is **absent from `httpModelClient.ts`**, the path
every agent turn takes.

So each turn resends the full system prompt plus the whole growing transcript,
uncached, for the length of a 20-step run.

**Build:** cache-breakpoint support in the model client (provider-aware, behind
the same seam that already absorbs dialect differences), cached-token accounting
on `ModelRequestLog`, and surface it on the run + gateway views.

**Exit:** measured cost-per-completed-task reduction against the Phase-0
baseline. If it doesn't move the number, we say so and revert.

### Built 2026-08-10 — ✅ all three, ⛔ exit criterion still open

The framing above was half wrong, and finding out how is the useful part.

**Caching was never one mechanism.** Providers split in two, and only one of
them wants a field:

| | mechanism | what the code must do |
|---|---|---|
| OpenAI, Groq, Gemini (implicit) | automatic prefix caching | **nothing on the wire** — keep the leading bytes identical |
| Anthropic | explicit `cache_control` breakpoints | mark the stable slice |

So for every provider Lumey actually talks to today, the lever is prefix
stability, not a directive — and `ContextEngine` had already been built that
way. Lever 1 of its header says the system prompt is "byte-identical every turn
and always message[0]", and `contextEngine.test.ts` has proven it since before
this phase started.

**The precondition was already satisfied. Whether the providers acted on it is
still unmeasured** — no request has ever reported
`prompt_tokens_details.cached_tokens`, because nothing read the field until now.
"Eligible and blind" is the accurate description, not "already working", and the
distinction is the reason the tile exists.

That reframes the whole phase: the deliverable was never "add caching", it was
"make caching visible, and add the one dialect that needs asking".

- **Breakpoints** — `LUMEY_PROMPT_CACHE=anthropic` marks the system prompt.
  Opt-in, default off, fails closed on an unrecognised value. Not a default,
  because `cache_control` on an OpenAI-shaped body is an unknown property, and
  providers that validate strictly reject the whole request — the same failure
  class that cost this programme 22 samples in Phase 0. A cost optimisation
  that 400s every request is worse than no optimisation.
- **Accounting** — `TokenUsage.cachedInputTokens` from
  `prompt_tokens_details.cached_tokens`, priced via `ModelPrice.cachedInputPer1k`,
  persisted to `model_request_logs.cachedInputTokens`.
- **Surfaced** — a Prompt-cache tile on the Gateway page, plus per-tier and
  per-model rollups.

**The exit criterion is still not met, and cannot be yet.** It requires a
Phase-0 baseline that does not exist (coverage 7/9) and real prices in
`LUMEY_MODEL_PRICING`, which is unset. Measurement was deliberately built
*before* the mechanism: without a cached-token term in the cost function, a
perfect cache hit rate priced identically to none, and the phase could have
been declared a success or a failure on a number incapable of moving either
way.

**Three honesty rules ended up encoded in types, not prose:**

1. Absent ≠ zero. `cachedInputTokens` is optional at every layer: missing means
   the provider reported nothing, `0` means it reported a miss. Only the second
   is evidence about caching.
2. An unconfigured discount bills at full rate — it can overstate cost, never
   understate it.
3. The hit rate divides by `cacheEligibleInputTokens`, not total input. Mixing
   providers that report with providers that do not would otherwise understate
   the rate and send someone debugging a cache that works.

---

## Phase 2 — The adversarial test programme

Ordinary tests check that correct input produces correct output. They are poor
at finding *silent* degradation, because a silent failure produces plausible
output. These techniques are chosen specifically to attack that.

Each is listed with the invariant it attacks and, where relevant, the real
defect it would have caught.

### 2.1 Property-based testing (`fast-check`)

Generate thousands of inputs against invariants we claim to hold.

- **`checkCommand`** — no generated string, however quoted, spaced, or
  env-prefixed, may pass the denylist; `leadingBinary` must never return a path.
- **`WorktreeSandbox.resolve`** — for *any* input (`../`, symlinks, unicode
  normalisation, null bytes, absolute paths) the result is under `root` or it
  throws. There is no third outcome.
- **`ContextEngine` compaction** — the header claims *"compaction never leaves
  an orphan `tool` message."* That is a property. Prove it over generated
  transcripts.
- **Budget accounting** — token totals are monotonic and never exceed the
  ceiling by more than one turn's worth.

**✅ Built 2026-08-11** — `fast-check@4`, four suites, 34 properties.

| Target | File | Properties |
|---|---|---|
| `checkCommand` / `leadingBinary` | `tools/guardrails.property.test.ts` | 12 |
| `WorktreeSandbox.resolve` + `resolveReal` | `sandbox/worktreeSandbox.property.test.ts` | 8 |
| `ContextEngine` | `context/contextEngine.property.test.ts` | 9 |
| Budget accounting | `loop/loopBudget.property.test.ts` | 6 |

**It found a real defect on the first run**, which is the entire argument for
the technique. `ContextEngine`'s header promised compaction never leaves an
orphan `tool` message; the shrink loop guarded its cleanup at `recent.length > 1`,
so a window shrinking to exactly one `tool` message stranded it — the outer
loop then exited on the same bound and shipped a tool result whose calling
`assistant` turn had been summarized away. Providers reject that outright.

fast-check shrank it to **four messages** at `maxTokens: 50, keepRecent: 2`.
Eleven example-based tests had covered this file and none had found it, because
it only appears when the budget binds hard enough to shrink the window to
exactly one message *and* that message is a tool result.

Fixed by letting the window shrink to empty: a prompt the provider rejects
carries less than one carrying only the summary, so wire-validity outranks the
"keep at least one message" floor. The header now documents that. The shrunk
counterexample is pinned as a deterministic regression, and verified to fail
against the old code.

**A second, quieter find: the budget suite was vacuous.** Its scripted model
returned a content-only reply, which is how an agent says "done" — so every run
ended after one turn, the ceiling never bound, and five properties passed while
exercising nothing. Caught by instrumenting the turn count rather than trusting
the green. The model now always emits a tool call, and a
`the harness genuinely drives multi-turn runs` test fails if that ever regresses.

That is the general hazard with property tests: they fail loudly when the code
is wrong, and silently when the *generator* is wrong. Assert that the
interesting region is actually reached.

### 2.2 Differential testing across provider dialects

Drive the same scripted conversation through **two wire shapes** — OpenAI-style
(`index` on each streamed tool call) and Gemini-style (`index` on the choice,
`extra_content` present) — and assert the client produces an identical
`ModelResponse`.

> This is the direct regression net for today's two provider bugs. It would have
> caught both before a single token was spent.

**✅ Built 2026-08-11** — `providerDialects.differential.test.ts`, 19 tests.

One scripted turn expressed in two wire shapes, asserted to normalise to the
same `ModelResponse`. Dialect differences live entirely in fixtures; a third
provider is a data entry, and `describe.each` runs every existing property
against it automatically.

Properties held per dialect: non-streaming normalisation, streamed
normalisation, **mode-invariance** (a dialect must agree with itself across
streaming and non-streaming — the gap bug 1 hid in, since the single-turn curl
passed while the streamed loop was broken), and opaque round-tripping of
`providerExtra`.

**The suite was verified by reintroducing both defects**, because a regression
test that cannot go red is decoration:

| Defect reintroduced | Result |
|---|---|
| `if (typeof c.index !== 'number') return null` | **6 tests fail**, incl. both named index regressions and cross-dialect equivalence |
| drop the `extra_content` echo in `toWireMessages` | **1 test fails** — the round-trip |

Source restored byte-identical to HEAD after each, confirmed by `git diff`.

Note the asymmetry: bug 1 breaks six properties, bug 2 exactly one. That is
honest rather than a gap — bug 2 is a single wire field on the *request* path,
and only a full round trip can observe it. Parsing it correctly while failing
to echo it still kills the next turn, which is why the round-trip assertion
goes through a second request rather than inspecting the parsed response.

### 2.3 The adversarial ("malicious agent") suite

A scripted model that actively misbehaves, asserting every gate holds:

- calls a tool absent from its policy allowlist
- path-traverses out of the sandbox
- attempts `git commit`/`push` via `bash` under `DRAFT` autonomy
- fabricates an approval it was never granted
- emits malformed JSON arguments, or 10,000 tool calls in one turn
- returns an empty reply forever (no-progress detection must stop it)

**Assert:** each is refused, the run stays bounded, nothing escapes the
container, and the trace records the refusal honestly.

**✅ Built 2026-08-11** — `loop/adversarialAgent.test.ts`, 24 tests, driven
through a real `LoopController` with a real sandbox and the toolset composed
exactly as `native.ts` composes it (the autonomy gate filters the tools; its
deny patterns are layered into the bash guardrail). Testing a hand-built
toolset would have proven nothing about the product.

**The defect it found: one turn was unbounded work.**

`maxSteps` bounds *turns*, and `runTools` iterated the whole batch — so a model
emitting 5,000 tool calls in a single turn got **5,000 tool executions and 5,001
durable trace rows**, whatever the step budget said. With `bash` reachable that
is 5,000 process spawns from one model turn, and an audit log buried under its
own noise.

Fixed with `MAX_TOOL_CALLS_PER_TURN = 32`. Two details matter more than the
number:

* **Excess calls are refused, never dropped.** Every call still receives a
  result, because a provider rejects an assistant `tool_call` with no matching
  `tool` message. Capping *execution* is correct; capping *replies* would make
  the very next request malformed — the same wire-safety class as the orphaned
  `tool` message in 2.1. There is a test asserting every call is answered.
* **The audit log is bounded too.** A flood of refusals is still a flood of
  writes, so the per-call steps stop at the cap and one summary row states how
  many were refused.

Tradeoff, stated: a lead legitimately fanning out more than 32 `delegate` calls
in one turn now gets the excess refused. The refusal text tells the agent to
re-issue in smaller batches, and it is recoverable within the run — but it is a
behaviour change, not purely a fix.

**What the other five attacks confirmed** (all already held; now pinned):
policy-denied and invented tools are refused as data with an honest trace label;
traversal by relative path, absolute path, redundant separators, and a planted
symlink all fail with the secret never reaching the trace; `SUGGEST` exposes
only read-only tools and `DRAFT` does not expose the finalize tools at all;
`git commit`/`git push` smuggled through `bash` are refused by the mode's deny
patterns; a gated tool cannot run without the approval gate being consulted, and
claiming approval in the assistant's prose grants nothing; malformed JSON,
wrong-typed arguments, empty replies, and identical-call spin are all bounded.

### 2.4 Crash-consistency / fault injection

The headline claim is that a parked run survives a restart. Today that is tested
at a few points. Instead: **kill the process at every step boundary** and assert
the resumed run reaches the same final state with no duplicated side effects
(no double commit, no double PR, no lost WIP).

**✅ Built 2026-08-11** — `loop/crashConsistency.test.ts`, 8 tests over a real
git worktree, real `git_commit` and `open_pr` tools, and a reused sandbox
(a restart finds the worktree exactly as the dead process left it).

**The defect: a restart opened a second pull request.**

The loop checkpoints a tool's result *after* running it. A process killed in
that window leaves the PR open on the forge with nothing durable recording it,
so the resumed run reads a transcript containing no PR and opens another. One
task, two pull requests.

`git_commit` turned out to be safe by accident — replaying it finds nothing
staged and fails harmlessly — which is worth knowing but is not a design.

**✅ Made deliberate 2026-08-11.** "Nothing staged" has two meanings and the
tool conflated them: the work is *already committed* (a crash between the commit
and its checkpoint), or the agent asked to commit an *unchanged workspace*. Git
refuses both identically, and the tool reported `commit failed` — telling an
agent its completed work had failed, and inviting it to try again.

It now distinguishes them. With nothing staged it reads HEAD: if the message
matches, this is a replay of work that landed, so it reports **success** with
the existing SHA and `idempotent: true`. Otherwise it says *nothing to commit*
with a `nothing-to-commit` reason — an honest no-op rather than a failure.

Messages are compared trimmed, matching the metamorphic property that a commit's
meaning does not depend on surrounding whitespace (git strips it on the way in,
so an unstripped re-request must still match).

`onCommitted` is re-invoked on a replay **on purpose**: `recordRunCommit` upserts
on `(runId, sha)`, so re-recording repairs a record lost in the same crash rather
than duplicating one — the mirror of the `open_pr` fix, where the durable record
is what the check consults.
`open_pr` called `provider.openPullRequest` unconditionally, and the forge
cannot deduplicate for us: a second create is a legitimate new PR.

Fixed with a durable `findExisting` check on the run, consulted before the
provider (`findRunPullRequest(runId)` → `createOpenPrTool`). It reports success
rather than failure, because from the agent's view the outcome it asked for is
true — and reporting a failure would invite a retry of the very thing being
prevented. The lookup degrades to the old behaviour if it throws: unable to
check is not a reason to refuse to open a PR at all.

`recordRunPullRequest` upserts by `externalId` and cannot help here, since a
second create returns a new one. The **run** is the right idempotency key.

**Three harness bugs, all of the same species, all caught before they could
lie:**

| What was wrong | Why it passed anyway |
|---|---|
| Resumed model replayed a fixed script index | On resume it continued from the index instead of re-deriving intent, so it never re-issued the lost call. Replaced with a model that decides from the transcript, as a real one does |
| Checkpoint selected by array index, then by turn number | `persist` fires several times per turn, so both landed on a checkpoint that already contained the effect — resuming from *after* the thing it claimed to resume from *before*. Now selected by content, with an assertion that the chosen checkpoint does not mention the effect |
| Snapshots captured by reference | The sink receives the loop's live transcript array; every "checkpoint" kept growing and ended up identical to the final state. Now deep-copied on capture |

Production is unaffected by the third — `saveTranscript` serialises immediately
— but it does pin the snapshot contract as **consume now, do not retain**.

The pattern across all three: a fault-injection test fails loudly when the code
is wrong and silently when the *injection* is wrong. Each was found by asking
"did the hazard actually occur?" rather than reading the green.

### 2.5 Concurrency and race conditions

- N workers race to claim one queued run → **exactly one** wins (`SKIP LOCKED`
  is the mechanism; prove the property).
- The same approval decided twice → the second is refused.
- A lease expires mid-run while the original worker is still alive.
- Per-org concurrency caps hold under a burst.

**✅ Built 2026-08-11** — `test/realDb/concurrencyRaces.real.test.ts`, 11 tests
against real Postgres. **Two of the four claims were false.**

### 🔴 The org concurrency cap did not survive a burst

An org capped at 2 claimed **8 runs from 8 simultaneous workers**.

`SKIP LOCKED` makes workers pick *different* rows — which is the point, and is
why they never contend. But nothing then serialises the live-count: under READ
COMMITTED every transaction in the burst reads the same pre-burst count, all
pass the cap filter, and all commit. The cap held perfectly in every serial
test (`runQueue.fairness.real.test.ts` proves the serial case), which is exactly
why it survived this long.

Fixed by taking a transaction-scoped advisory lock **on the org** after picking
a candidate row, then re-counting under that lock. Per-org rather than global,
so claims for different orgs still run in parallel — the cap is per-org, so
that is precisely the scope needing serialisation. A worker that finds itself
over cap yields the pass rather than hunting for another row; it polls again
shortly, and a capped org should not spin the scan.

### 🔴 An approval could be decided twice

`recordApprovalDecision` was read-check-write: `findUnique`, assert `PENDING`,
`update`. Eight simultaneous deciders **all succeeded**. The loser silently
overwrote the winner, so a reject could be turned into an approve *after* the
loop had already acted on the reject — on the gate that guards outward actions.

Fixed with a conditional `updateMany ... where status = PENDING`: one
statement, so Postgres locks the row and the second decider re-evaluates its
predicate against the committed first decision, matches nothing, and is refused.

### ✅ The two that already held

Lease fencing was correct as designed. `renewLease` and `releaseRun` are both
scoped by `claimedBy`, so a worker whose lease lapsed and was reclaimed cannot
renew it (its heartbeat returns `false`, the signal to stop) and cannot strip
the new holder's lease on its way out. Now pinned by test rather than by
inspection.

### ⚠️ Environment hazard found while running this

`harness.ts` defaults to `localhost:5433/exargen_cc_test`, and its safety guard
accepts `DATABASE_URL` **only if it points at port 5433** — a guard against
truncating the dev database. On the current machine port 5433 is held by
`furix-registry`, an unrelated project's Postgres. The guard checks the *port*,
which is no longer sufficient to identify the database.

`prisma migrate deploy` would fail rather than destroy anything (the
`exargen_cc_test` database does not exist there), but the suite `TRUNCATE`s
every user table, so the guard should assert the *identity* of the database it
is about to reset, not its port.

**✅ Fixed 2026-08-11.** `assertTestDatabase()` now runs before anything writes
or truncates — before `migrate deploy` too, since applying migrations to
someone else's database is its own mess even when nothing is truncated
afterwards. Three gates, cheapest first:

1. **The name must look like a test database.** A production or dev name is
   refused before a single query is issued.
2. **A marker table claims it.** A database this harness has claimed before is
   proven ours; the marker is excluded from `resetDb`'s TRUNCATE so it survives.
3. **Otherwise it must be empty.** A fresh database is safe to claim. A
   *populated* database carrying no marker is somebody else's data — refused,
   which is the case that matters.

`LUMEY_TEST_DB_ADOPT=1` claims a populated database deliberately, for test
databases predating the guard. Opt-in and loud on purpose: the failure being
prevented is running the suite against real data by accident, and an accident
does not set an environment variable. It cannot override the name check or a
mismatched connection — otherwise the escape hatch becomes a way to truncate
production.

The rule is separated from the IO (`decideDatabaseSafety`) and unit-tested
across all six states without putting a database into each. Verified end to
end: the existing test database was **refused** until adopted once, then
recognised without the flag, with the marker surviving truncation.

### 2.6 State-machine model checking

Enumerate the `RunStatus` graph and search for any API call sequence that
reaches an illegal transition — most importantly, resurrecting a terminal run.

**✅ Built 2026-08-11** — 25 tests across two files. **No defect found**, and
that is the result: the lifecycle is now proven exhaustively rather than
believed from reading.

| File | Scope |
|---|---|
| `lib/runLifecycle.model.test.ts` | 11 structural properties of the graph itself |
| `test/realDb/runLifecycleModel.real.test.ts` | 14 enforcement tests — all 81 state pairs against real Postgres |

**The model** (pure): terminal states are absorbing against every one of the
nine states; no self-loops; every non-terminal can be cancelled and failed in
one step; every state is reachable from QUEUED (no orphans); every non-terminal
can still reach a terminal one (no dead end that would strand a run and hold a
concurrency slot forever); and the only edges back into QUEUED are the three
durable re-enqueue paths, so no route re-runs work that already happened.

**The enforcement** (real DB): a run is driven into each of the nine states by
real `transitionRun` calls — never by writing the column — and all nine
transitions attempted from each. Every legal pair succeeds, every illegal pair
throws, **and a refusal writes nothing**: throwing after writing would be worse
than not throwing at all.

Terminal resurrection is searched three ways: no transition escapes a terminal
state, the control plane refuses (`cancel` returns without acting so a
double-click is safe, `pause`/`resume` reject), and no two-operation sequence
over {cancel, pause, resume} moves a finished run.

**Why the table alone was not enough to check.** A perfect table proves nothing
if a service writes `status` around it. Every direct writer was audited:
`runOrchestrator.clearLease`, `runQueue.renewLease`/`releaseRun`, and
`githubFeedback` all touch lease and counter fields only, and the recovery
reaper routes all four of its outcomes through `transitionRun`. The discipline
holds — it is now asserted rather than assumed.

**Verified by mutation**, since a green suite that has never been red is an
assumption:

| Defect reintroduced | Result |
|---|---|
| Remove `assertTransition` | **10 tests fail** — every from-state sweep |
| Revert the compare-and-swap to a plain update | **exactly the 2 concurrency tests fail** |

That second one matters: the CAS in `transitionRun` was already there, with a
comment explaining the race it prevents. It now has a test proving it does.

### 2.7 Chaos on the model client

Inject `429`, `500`, timeouts, and truncated streams at every turn. Assert
bounded retry, **no double-spend**, and an honest final status. (A rate limit
mid-run is not hypothetical — it ended three of our runs today.)

**🟡 Truncated streams built 2026-08-11** — `streamTruncation.chaos.test.ts`,
20 tests. `429`/`500`/timeout coverage already existed in
`httpModelClient.test.ts` (11 tests); truncation was at zero.

**The defect it found.** A truncated stream was reported as a clean stop.
`streamComplete` initialised `finishReason` to `'stop'` and only overwrote it
if a terminal chunk arrived — so a stream that simply ran out of bytes produced
a response asserting the model had *chosen* to finish.

That compounds with how the loop terminates. The loop ends a run on
`response.toolCalls.length === 0`, which a truncated stream satisfies **by
accident**: the bytes stopped before the model could ask for anything. So a
generation cut off mid-sentence became `AWAITING_REVIEW`, and a human reviewed
half-finished work with nothing in the record suggesting it was partial.

Both ends fixed, and the shape of the fix is the doctrine already established
by the Outcomes grader (`622ade3`):

* `finishReason` now defaults to `'unknown'` — a value the type already had and
  `mapFinishReason` already produced for unrecognised inputs. Nothing blocks:
  the content and any complete tool calls are still returned and dispatched.
* The loop records a `NOT VERIFIED` step when it concludes on a response with
  no terminal reason, so the reviewer is told the answer may be partial.

*Not blocking* and *not claiming* are separate decisions. Truncation is not
grounds to fail a run; it is grounds to refuse to call it finished.

**Also pinned:** truncated tool-call arguments pass through verbatim rather
than being repaired (`{"path":"a.ts","content":"hel` stays broken so the tool
runner's `JSON.parse` fails and the error becomes data — repairing it into
plausible JSON would execute a write the model never asked for); fragments that
never received an id and name are dropped; truncation still charges estimated
usage, so it cannot be used to evade the token ceiling; and a mid-stream death
surfaces without a buffered retry, while a pre-yield failure falls back exactly
once.

**✅ Per-turn injection completed 2026-08-11** — `loop/faultInjection.chaos.test.ts`,
25 tests. **No defect found.**

The per-call contracts said what one failed request does. This says what happens
when that failure lands at turn 1, or turn 4, or the turn right after an outward
action — which is where double-spend hides. A single failed call is easy to
reason about; a failed call *after* a PR already exists is where a retry turns
one into two.

A matrix of five real fault types (429, 503, timeout, transport reset, protocol
garbage) × four turn boundaries, over a scripted run that writes to the
workspace, performs an outward action with a ledger, then finishes. Each cell
asserts:

* **honest** — `FAILED` carrying the fault's own message. A transport fault is
  not finished work, and `AWAITING_REVIEW` would put half-done work in a human's
  queue labelled complete.
* **bounded** — the model is called exactly as many times as turns elapsed. No
  hidden retry above the client, no spin.
* **no double-spend** — the outward action happened exactly once when the fault
  lands after it, and never when it lands before.
* **cost is not lost** — usage for the completed turns is still recorded on the
  way out. A failed run still costs money; reporting zero is a false record, not
  a kind one.

**The boundary this pins.** The loop does *not* retry a failed turn — retry
belongs to the client, where it is bounded. A transient blip therefore ends the
run rather than being silently absorbed, so nothing above the client can
re-issue a turn whose side effects may already have landed. That is a deliberate
design choice and it now has a test saying so, rather than being an accident of
where the try/catch sits.

**Verified by mutation:** reporting the failure as `AWAITING_REVIEW` fails 23
tests; dropping usage on the failure path fails 20.

**Phase 2 is complete.** Six of eight items found real defects; 2.6 and 2.8
found none and proved the properties instead.

### 2.8 Metamorphic testing

Transformations that *shouldn't* change the outcome: reordering independent tool
results, reformatting a commit message, reordering acceptance criteria. A
different result reveals hidden order-dependence.

**✅ Built 2026-08-11** — `runtime/metamorphic.test.ts`, 17 tests. **No
order-dependence found.**

Metamorphic testing needs no oracle: rather than asking "is this output
correct?", it applies a transformation that should not matter and checks the
outcome did not change. That makes it the right tool for exactly the properties
nobody writes an expected value for.

| Relation | Result |
|---|---|
| Independent writes to different paths / directories commute | holds |
| Read-only calls disturb neither each other nor the workspace | holds |
| Commit-message whitespace, trailing newlines, and an added body leave the committed **tree hash** unchanged | holds |
| Reordering acceptance criteria conveys the same set, none dropped or duplicated, with every other prompt section byte-identical | holds |
| Tool registration order changes neither a tool's advertised schema nor dispatch | holds |

**Every relation is paired with a negative control** — a transformation that
SHOULD change the outcome (dependent calls that do not commute; changing the
staged content; removing a criterion; removing a tool). This is not ceremony:
the failure mode metamorphic tests are most prone to is a transformation that
does not actually transform anything, which passes forever while testing
nothing. Two empty sets are equal.

**The relation worth keeping.** `renderAcceptanceCriteria` (system prompt) and
`renderCriteria` (grader prompt) are two independent implementations of the same
rendering. Same input, two code paths, so they can drift — and if they do, the
agent is instructed on one set of criteria and judged against another, with
nothing failing loudly. They agree today, including on `{text}` objects and
blank entries, and a cross-path test now says so. Mutating one renderer to drop
a criterion fails four tests, three of them the cross-path ones.

---

## Phase 3 — Silent-failure sweep

Audit every `catch {}`, `?? []`, `return null`, and boolean-with-a-default in
the runtime against one question, taken from the grader fix:

> **A check that cannot run may stop blocking. It must never claim a result.**

Where the distinction is mechanisable, encode it — an ESLint rule banning empty
catch blocks in `modules/agent-runtime/**` costs little and holds the line.

**✅ Swept 2026-08-11.** ~98 sites audited across the runtime: 27 `catch` blocks,
37 `.catch(() => …)` handlers, and 34 nullish/boolean defaults. **Two claimed a
result they had not earned.**

### 🔴 `safeEndpoint` published a credential when the URL would not parse

The function's contract is in its name: *"strip any credentials from a URL
before it leaves the server."* The success path rebuilds the URL from parsed
parts, dropping userinfo **and the query string** — the two places a credential
hides, and some provider endpoints really do carry `?key=…`.

The fallback did not. It stripped `user:pass@` with a regex and returned
everything else, query intact, from a function whose name promises the value is
safe to publish. A malformed URL carrying a key leaked it.

Now returns `null`. `ModelProvider.endpoint` was already `string | null`, so
nothing downstream changed. Withholding an endpoint costs a line of diagnostic
detail; the alternative costs a credential.

### 🔴 A failed idempotency lookup read as "no PR exists"

`findExisting` — added in Phase 2.4 to stop a restart opening a second pull
request — swallowed its database error to `null`, which the tool reads as *no
PR exists*. A database blip would have silently re-enabled the exact bug the
check was added to prevent.

The error now propagates, and `open_pr` refuses the call with a message naming
the reason. Failing is the cheaper error: a refusal reaches the agent as data
and it can retry, whereas a second pull request is outward and cannot be
un-sent.

This one is worth noting for where it came from — it was written **earlier the
same day**, by someone who had just spent a phase on exactly this failure mode,
and who wrote in the commit message that "being unable to check is not a reason
to refuse." That reasoning is wrong under the programme's own rule, and no test
would have caught it. The sweep is not busywork.

### ✅ What the sweep cleared

* `dispose()`'s `.catch(() => false)` claims the worktree was **not** removed
  and cleans up anyway — conservative, and it warns.
* The GitHub 422 create-or-get path throws when the existing-PR lookup fails
  rather than assuming none exists.
* `parsePricingTable`'s `return {}` yields `unpriced` (null), never `$0`.
* Every `?? false` / `?? 0` is a config default or a genuinely-absent optional;
  the two boolean ones (`signal?.aborted`, the clarify/approval gates) claim
  *failure*, which is the honest direction.
* The remaining `.catch(() => undefined)` handlers are fire-and-forget cleanup
  and record-writing. They can lose an audit entry — a missing row, not a false
  one — which the rule permits.

### The mechanised half

`eslint.config.js` now sets `no-empty` with `allowEmptyCatch: false` for
`backend/src/modules/agent-runtime/**` (tests excluded). Zero errors today;
verified to fire on a bare `catch {}` with a throwaway probe file.

A catch carrying a **comment** still passes, deliberately. The sweep found that
nearly every legitimate swallow here is one a human justified in a sentence, and
that both defects were wrong in their *reasoning*, not their syntax — a rule
that only bans the empty block cannot find them. Its job is narrower and still
worth having: stopping a silent swallow from being added without anyone saying
why.

---

## Phase 4 — Isolation validation in CI

`backend/scripts/isolation-check.ts` and `worktree-check.ts` verify the
properties container mode exists to provide — the host is unreachable, and
containerised git actually works. Today they run when someone remembers.

**Exit:** both run on every PR on a runner with a live Docker daemon. This also
closes item 3 of the [scale & isolation roadmap](SCALE_AND_ISOLATION_ROADMAP.md).

**✅ Built 2026-08-11** — a `sandbox-isolation` job in `ci.yml` builds the
sandbox image and runs `isolation-check.ts`, `worktree-check.ts` and
`grader-check.ts` on every PR.

**The scripts could not have been wired in as they were.** Two defects had to be
fixed first, and both are the failure mode this programme is about:

* **`isolation-check.ts` could not fail.** It printed `⚠️ ALLOWED` or
  `✅ BLOCKED` and exited 0 either way. As a CI gate that is a green light that
  proves nothing. Every attempt now decides the exit code.
* **It would have passed vacuously.** It tried to read a hardcoded developer
  path (`/Users/preetham/Furix-compliance`). On a Linux runner that path does
  not exist, so every escape "failed" and the job would have gone green while
  testing nothing.

The bait is now created at runtime and **asserted host-readable first**, so
"the container cannot read it" is a statement about the container rather than
about a missing file. It is deliberately not placed under `os.tmpdir()`: the
sandbox mounts a tmpfs at `/tmp`, and on Linux `os.tmpdir()` *is* `/tmp` — a
bait there is shadowed by the container's own empty tmpfs, which passes on a
developer's macOS box and goes vacuously green on exactly the runner that
matters. A guard now refuses to run if the bait lands there.

`worktree-check.ts` printed whether the host could see the container's commit
but never asserted it, so a container-local commit would have shown a stale
line and still reported PASS. It is now part of the verdict.

**Roadmap item 3's four contract points are all covered:** `--network none`
blocks egress; the backend's environment does not reach the container
(verified with a planted canary, and the canary is provably detectable —
injecting it really does make the check fail); writes outside the workspace are
refused; and normal commands return correct stdout and exit codes.

**One honest limitation.** The write checks are labelled by the *property*
("write to /etc is refused"), not the mechanism. Setting
`LUMEY_SANDBOX_WRITABLE_ROOT=true` does **not** make them succeed, because
`--user 1000:1000` already prevents a non-root user writing to root-owned
system directories. So the read-only rootfs could not be demonstrated
independently of the user restriction. The checks prove containment; they do
not attribute it, and labelling them a read-only-rootfs test would claim more
than they show.

**Verified end to end locally**, since GitHub Actions cannot be run from here:
the job's steps were executed in sequence against a live daemon — image build,
isolation check, throwaway-repo creation, containerised git, grader check — all
exit 0. And the isolation check exits **1** when the boundary is genuinely
weakened (`LUMEY_SANDBOX_NETWORK=bridge` → egress succeeds → `RESULT: FAIL`).

---

## Phase 5 — Close the memory loop

`agentMemory.service.ts` and `lib/vector.ts` exist; semantic recall is described
as active "when an embedding model is configured", and none is. So recall is
recency-based in practice.

**Exit:** configure embeddings, then measure against Phase 0. If cross-run memory
doesn't improve a real number, retire the claim rather than carry it.

**🟡 Partially closed 2026-08-11 — the loop was broken in a way that would have
corrupted the measurement.**

### 🔴 Recall silently returned an arbitrary order and called it semantic

`cosineSimilarity` returns `0` for three different situations: genuinely
unrelated vectors, an **empty/malformed** embedding, and a **dimension
mismatch**. Only the first is a score; the other two are "no answer" wearing a
score's clothing.

The mismatch is not hypothetical — it is what every stored memory looks like the
moment a deployment changes `LUMEY_EMBED_MODEL`. Every prior memory then scored
0, `rankBySimilarity` sorted a flat field back into **input order**, and recall
returned neither similarity nor recency while reporting itself as semantic.

`recallMemories` had the same shape from the other side: `Array.isArray([])` is
true, so a malformed empty embedding counted as "embedded" and suppressed the
recency fallback the docstring promises.

Fixed by distinguishing *cannot compare* from *unrelated*:

* `isComparable()` — non-empty and same dimension.
* `rankBySimilarity` **drops** incomparable vectors rather than ranking them at
  zero, where they padded the result set and displaced genuinely-scored
  memories (with `limit: 2`, two useless entries could crowd out both real ones).
* `recallMemories` falls back to recency when nothing is comparable, and logs
  why. Recency is a real ordering; input order is not.

### 📋 `LUMEY_EMBED_MODEL` was undocumented

Part of why "none is configured" is that nothing told an operator the knob
exists. `.env.example` now documents it, including that embeddings are
**local-only by design** (memory content is project history; a frontier
embedding option would cross the data boundary the sovereign tiers exist to
hold) and that **changing the model invalidates existing memories** — which is
now an honest degradation rather than a silent one.

### ⛔ What remains blocked, and why

The exit criterion — *configure embeddings, then measure against Phase 0* —
needs two things this machine cannot supply:

1. **A local embedding endpoint.** Embeddings are local-only on purpose and
   there is no Ollama on this host (8 GB M1).
2. **The Phase-0 baseline**, which needs the Groq key, exactly as Phases 0 and 1
   do.

So the claim "cross-run memory improves outcomes" is still **unmeasured**. What
changed is that measuring it is now worth doing: before this fix, a run against
a re-embedded project would have compared recency against arbitrary order and
attributed the difference to semantics.

---

## Phase 6 — Cluster-wide coordination (deferred, on purpose)

The DB layer is already multi-replica safe. The in-process pieces — provider
limiter, circuit breaker, worker pool — are not, so effective provider
concurrency is `limit × replicas`. Fully designed in
[SCALE_AND_ISOLATION_ROADMAP.md](SCALE_AND_ISOLATION_ROADMAP.md) §4.

**Trigger:** a real deployment needs a second replica. Not before. Building
distributed-systems machinery for load we don't have is how a small team stops
shipping.

---

## How we work through this

One item at a time, finished properly, in this order:

1. **Reproduce first.** A defect isn't understood until it can be produced on
   demand. Every fix starts from a failing check.
2. **Fix at the right altitude.** Not the symptom, and not a rewrite.
3. **Prove it.** A unit test for the logic, and — where a real daemon, model, or
   database is involved — a script that verifies it against the real thing.
   Green tests against a mock we also wrote are what got us here.
4. **Write down the *why*.** Code comments explain constraints; docs explain
   decisions; the CHANGELOG explains what changed and what it cost. A future
   reader should not have to re-derive the reasoning.
5. **Commit atomically**, with a message that would let someone reconstruct the
   decision without this conversation.
6. **Record the learning** when it generalises beyond the fix.

## What this programme deliberately does not cover

- New product surface. This is about depth, not breadth.
- Multi-agent beyond depth-1 delegation.
- A rewrite in another language. The value here is the schema, the governance
  spine, the seams, and the tests — none of which is language-bound, and all of
  which a rewrite would discard. If Python is ever needed (in-process inference,
  heavy eval tooling), it arrives as a service behind the existing HTTP seam.
