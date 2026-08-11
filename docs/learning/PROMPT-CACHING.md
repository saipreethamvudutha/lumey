# Prompt caching — what it is, and why most of it was already done

> Written 2026-08-10, closing the build half of Phase 1. Read
> [HARDENING-PROGRAMME.md](../planning/HARDENING-PROGRAMME.md) for the phase it
> belongs to, and [evals/STATUS.md](../evals/STATUS.md) for where the programme
> stands.

## The problem

An agent run is not one request. A 20-step run is 20 requests, and each one
resends everything: the system prompt, the tool list, the operating rules, and
the entire transcript so far. By step 20 the model has re-read the same persona
twenty times.

The cost is real but the shape is unintuitive. Input tokens grow roughly
quadratically over a run — every turn resends every previous turn — so the last
few steps of a long run cost far more than the first few, for the same work.

## What caching actually is

The provider keeps the encoded form of a prefix it has seen before. If your next
request starts with the same bytes, it charges you a fraction for that slice
instead of re-encoding it.

The critical word is **prefix**. Caching is not content-addressed storage; it is
a longest-common-prefix match from byte zero. Change one character near the
start and everything after it misses.

```
turn 1:  [system][tools][msg1]
turn 2:  [system][tools][msg1][msg2]        ← prefix through msg1 can hit
turn 3:  [system][tools][msg1][msg2][msg3]  ← prefix through msg2 can hit
```

Now insert a timestamp into the system prompt:

```
turn 1:  [system @10:00][tools][msg1]
turn 2:  [system @10:01][tools][msg1][msg2] ← byte 40 differs → NOTHING hits
```

One clock reading in the prefix costs you the entire cache, every turn, for the
whole run. This is the single most common way teams accidentally disable caching
while believing it is on.

## Two mechanisms, and only one needs a field

This is the part the programme doc originally got wrong, and it matters.

| Providers | Mechanism | What your code sends |
|---|---|---|
| OpenAI, Groq, Gemini (implicit) | **Automatic** — the provider notices a repeated prefix and caches it | **Nothing.** No field, no flag |
| Anthropic | **Explicit** — only what a `cache_control` block marks is cached | A marker on the stable slice |

So "add prompt caching" is two unrelated tasks. For the automatic providers there
is no feature to add — there is only a property to preserve. For Anthropic there
is a field, and sending that field to the *wrong* provider is actively dangerous
(below).

## What Lumey already had

`ContextEngine` was built cache-aware before this phase existed. Its header,
lever 1:

> **Prefix-stable assembly** — the system prompt is byte-identical every turn and
> always message[0]; new material is *appended* to the transcript, never folded
> into the prefix.

And `contextEngine.test.ts` proves it: *"keeps message[0] byte-identical as the
transcript grows (prefix stability)"*.

So the **precondition** for automatic caching was already satisfied, and proven
by test. Whether Groq and Gemini were in fact caching is a different claim, and
one this repo cannot yet make: no request has ever reported
`prompt_tokens_details.cached_tokens`, because until now nothing read the field.
The honest statement is *"we were eligible and blind"*, not *"it was working"* —
and telling those apart is exactly what the new tile is for.

The gap Phase 1 closed was visibility, not capability.

The lesson generalises past caching: a system can already have a property, have
it tested, and still get no credit for it, because the property was never
instrumented. "Is it built?" and "can we see it?" are separate questions, and
the second one is what lets you defend the first.

## What we added

**1. The dialect that asks (`LUMEY_PROMPT_CACHE=anthropic`).** Marks the system
prompt with `cache_control: {type:'ephemeral'}`. Anthropic caches everything up
to and including a marked block, so one breakpoint on message[0] covers persona,
task, criteria, tool list, and rules.

**Off by default, and that is not timidity.** `cache_control` is an Anthropic
field on an OpenAI-shaped body. Providers that validate unknown properties
strictly reject the *entire request* — Groq already does this for unknown tool
parameters, and it cost Phase 0 twenty-two samples before anyone noticed. A
caching feature that 400s every request is far worse than no caching. An
unrecognised value fails closed to `off` rather than guessing a dialect.

**2. Accounting.** `prompt_tokens_details.cached_tokens` → `TokenUsage` →
`model_request_logs.cachedInputTokens`, priced through
`ModelPrice.cachedInputPer1k`.

**3. A Gateway tile** showing hit rate, with per-tier and per-model rollups.

## Three traps, and the rules that came out of them

### Absent is not zero

A provider that reports no cache detail and a provider that reports a miss look
identical if you store both as `0`. They are opposite facts: the first says *we
cannot see*, the second says *the cache did not help*.

`cachedInputTokens` is therefore optional at every layer — nullable in the
database, optional in `TokenUsage`, `—` rather than `0%` in the UI. A confident
"0% hit rate" would send someone debugging a cache that is working fine.

### An unconfigured discount must not look like savings

If `cachedInputPer1k` is unset, cached tokens bill at the **full input rate**.
The asymmetry is deliberate: the error can only ever overstate cost. A missing
config line must not be able to make caching *appear* to save money the contract
does not actually save.

### Divide by the right denominator

Hit rate is `cachedInputTokens / cacheEligibleInputTokens` — input tokens on the
requests that reported cache detail — not over total input tokens. With mixed
providers, the naive denominator silently understates the rate, because requests
that could never report are counted as misses.

All three are the same rule wearing different clothes: **a measurement may be
unavailable, but it may never be quietly wrong.** It is the same principle as the
Outcomes grader's three-valued `PASS / FAIL / inconclusive`, and the eval's
`not-run` classification. Not knowing is a state worth modelling.

## Measurement before mechanism

The cost function took only input and output tokens. A run with a perfect hit
rate priced identically to one with none.

Phase 1's exit criterion is *a measured cost-per-task reduction*. Had we built
the caching first, we would have shipped it, looked at a flat cost line, and
drawn a confident conclusion — success or failure — from a number structurally
incapable of moving. So the accounting landed first, in its own commit, before
any caching existed.

Generalised: **before optimising against a metric, verify the metric can observe
the thing you are about to change.** A metric that cannot move is worse than no
metric, because it looks like evidence.

## How to verify it is working

```bash
# 1. Prefix stability — the whole mechanism on automatic providers
cd backend && npx vitest run src/modules/agent-runtime/runtime/context/contextEngine.test.ts

# 2. Wire shape — default sends nothing, opt-in marks only the system message
npx vitest run src/modules/agent-runtime/runtime/model/httpModelClient.test.ts

# 3. Pricing math, including the clamp and the full-rate default
npx vitest run src/modules/agent-runtime/runtime/model/modelPricing.test.ts
```

Then read the Gateway page's Prompt-cache tile. `—` means the provider reports
nothing; a percentage means it does. A hit rate that *falls* across a run is the
signature of prefix instability — something is mutating the leading bytes.

## What is still open

The exit criterion. It needs a Phase-0 baseline (coverage is 7/9) and real
prices in `LUMEY_MODEL_PRICING`, which is unset — so cost currently reads
`unpriced` and cost-per-task is not computed at all. Until both exist, Phase 1
is *built* but not *proven*, and the programme's own rule applies: if it does
not move the number, say so.
