# Resuming a Parked Run

**What it is:** a run parked by a human (PAUSED) now **survives a server restart**
and can be resumed — the loop is rehydrated from its [durable
transcript](RUN-TRANSCRIPT.md) and continues from where it left off, instead of
being stranded and failed.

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

## Honest limits (this slice)

- **PAUSED only.** A run parked on **AWAITING_INPUT** (a clarification or approval)
  is not yet durably resumable — continuing it means re-injecting the human's
  answer/decision at the exact pending tool call, which is the next slice. For now
  those are still failed on restart.
- **Conversation, not sandbox.** Rehydration restores the *conversation* (the
  transcript), not the run's **git worktree**. Work the agent **committed** to its
  run branch persists in the repo; **uncommitted** edits in the ephemeral worktree
  are lost — a rehydrated run gets a fresh worktree. Persisting the sandbox is a
  further slice.

## Verified

- **Units** — the loop resumes from a prior transcript and continues (turn 1 → 2,
  tokens accumulate 70 → 80) and starts fresh with no resume; the `PAUSED → QUEUED`
  lifecycle edge; boot recovery leaves PAUSED (fails only RUNNING/AWAITING_INPUT);
  `resumeRun` re-enqueues an orphaned paused run with a transcript and refuses one
  without.
- **Live** — an orphaned PAUSED run (durable transcript, stale lease) was seeded,
  the backend **restarted**, and the run was **still PAUSED** (boot recovery left
  it — the old reaper would have failed it). A human resume then re-enqueued it
  (`PAUSED → QUEUED`, lease cleared) and the worker pool — a separate process —
  reclaimed and completed it. *(The native loop's continue-from-transcript is
  unit-proven, since it needs a live model.)*

## Next

Sub-slice 2 — **resume an AWAITING_INPUT run**: on the human's answer/approval,
re-enqueue and rehydrate, then inject the answer at the pending `ask_human` /
gated-tool call before continuing. After that, sandbox persistence closes the last
gap (uncommitted worktree state across a restart).
