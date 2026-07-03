# Resuming a Parked Run

**What it is:** a run parked by a human — **PAUSED**, or **AWAITING_INPUT on a
clarification** (an `ask_human`) — now **survives a server restart** and can be
resumed. The loop is rehydrated from its [durable transcript](RUN-TRANSCRIPT.md)
and continues from where it left off, instead of being stranded and failed.

This is the payoff of the previous two slices: the [durable queue](DURABLE-QUEUE.md)
keeps the run alive across the restart; the durable transcript is the state to
continue from; this slice wires them together.

---

## The two resume paths

`resumeRun` picks the right one transparently:

1. **In-process** — the run is still executing on this server (the common case: a
   human pauses and resumes within the same process life). The in-memory pause is
   lifted and the loop continues in place, transcript and sandbox live. Unchanged
   from before.
2. **Durable** — the process that was running it is gone (a restart orphaned it).
   If the run has a stored transcript, it is **re-enqueued** (`PAUSED → QUEUED`,
   stale lease cleared) so a worker claims it and rehydrates the loop from that
   checkpoint. This is the new capability.

The signal that distinguishes them is simply whether the run is executing *here*
(`isRunInflight`) — no flags, no modes.

## Two kinds of park

- **PAUSED** — the transcript ends at a clean turn boundary. Durable resume just
  re-enqueues; the loop continues from the next turn. No input to fold in.
- **AWAITING_INPUT on a clarification** — the transcript ends with the assistant
  turn that called `ask_human` (no tool result yet). Answering durably **folds the
  answer into the stored transcript** as that call's tool result (a deferral for
  any sibling calls, exactly as the in-process loop would — the deferral string is
  shared, so the resumed transcript is byte-identical), then re-enqueues. The
  rehydrated loop sees a complete conversation with the answer already in context
  and continues — no special-casing in the loop.

  The injection happens in `appendClarificationAnswer` at answer time, so the
  loop's resume path (from PAUSED) is reused unchanged.

## How rehydration works

- **Boot recovery leaves PAUSED alone.** `recoverInterruptedRuns` used to fail
  every parked run; now PAUSED runs (which have a durable transcript) are left
  untouched — they survive the restart. Only RUNNING (mid-execution, no clean
  checkpoint) and AWAITING_INPUT (mid-question — see limits) are still failed.
- **The lifecycle gained `PAUSED → QUEUED`** — the durable resume edge: a run goes
  back on the queue to be picked up.
- **The loop takes an optional `resume`** (a `LoopSnapshot`: the prior transcript +
  turn/revision/usage counters). When set, `run()` seeds its state from the
  checkpoint and continues the agentic loop — the same loop, one more turn — rather
  than starting from turn 0. Token and turn counts accumulate on top of the
  resumed baseline.
- **The native adapter loads the transcript** at the start of every execution: if
  one exists (a re-enqueued run), it passes it as `resume`; a fresh run has none
  and starts clean.

## Honest limits

- **Approval parks aren't durably resumable yet.** A run parked on **AWAITING_INPUT
  for an approval** (a gated tool awaiting a human OK) can't be resumed after a
  restart: approving means *running the gated tool*, which needs the run's live
  sandbox, so a durable rehydrate-and-run is a later slice. Boot recovery therefore
  **fails** an orphaned approval park (an AWAITING_INPUT run with no pending
  clarification) rather than leaving it stranded. In-process approve/reject is
  unchanged.
- **Conversation, not sandbox.** Rehydration restores the *conversation* (the
  transcript), not the run's **git worktree**. Work the agent **committed** to its
  run branch persists in the repo; **uncommitted** edits in the ephemeral worktree
  are lost — a rehydrated run gets a fresh worktree. Persisting the sandbox is a
  further slice.

## Verified

- **Units** — the loop resumes from a prior transcript and continues (turn 1 → 2,
  tokens accumulate 70 → 80) and starts fresh with no resume; the `PAUSED → QUEUED`
  and `AWAITING_INPUT → QUEUED` lifecycle edges; `appendClarificationAnswer` folds
  the answer in as the `ask_human` tool result (deferrals for siblings) and is a
  no-op when the transcript isn't a park; boot recovery leaves PAUSED +
  clarification-park AWAITING_INPUT and fails RUNNING + approval-park
  AWAITING_INPUT; `resumeRun` / `answerClarification` take the durable re-enqueue
  path when orphaned, the in-process path when live.
- **Live** — both parks: an orphaned **PAUSED** run and an orphaned
  **clarification-park** run were each seeded (durable transcript, stale lease),
  the backend **restarted**, and both were **left parked** (the old reaper would
  have failed them). Resuming / answering then re-enqueued each (`→ QUEUED`, lease
  cleared) — the clarification answer visibly folded into the transcript as the
  `ask_human` tool result — and the worker pool, a separate process, reclaimed and
  completed both. *(The native loop's continue-from-transcript is unit-proven,
  since it needs a live model.)*

## Next

- **Durable approval resume** — rehydrate an approval-parked run and *run the gated
  tool* on approve (needs the sandbox), so approvals survive a restart too.
- **Sandbox persistence** — carry the git worktree (uncommitted edits) across a
  restart, closing the last resume gap.
