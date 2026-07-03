# Resuming a Parked Run

**What it is:** a run parked by a human — **PAUSED**, or **AWAITING_INPUT** on a
clarification (`ask_human`) or an approval (a gated tool) — now **survives a server
restart** and can be resumed. The loop is rehydrated from its [durable
transcript](RUN-TRANSCRIPT.md) and continues from where it left off, instead of
being stranded and failed. **Boot recovery now fails only RUNNING runs** (mid-
execution, no clean checkpoint); every parked state survives.

This is the payoff of the queue + transcript slices: the [durable
queue](DURABLE-QUEUE.md) keeps the run alive across the restart; the durable
transcript is the state to continue from; these slices wire them together.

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
  rehydrated loop sees a complete conversation and continues — no special-casing.
  The injection happens in `appendClarificationAnswer` at answer time, so the
  loop's PAUSED resume path is reused unchanged.
- **AWAITING_INPUT on an approval** — the transcript ends with the assistant turn
  that made the gated call. Unlike a clarification (pure data), applying the
  decision means **running the gated tool** on approve — which needs the run's live
  sandbox — so it can't be folded in at decide time. Instead `decideApproval`
  records the verdict and re-enqueues, and the rehydrated loop resolves the call
  (`applyPendingApproval`): runs the tool on approve, injects the same refusal an
  in-process reject would on reject, then continues.

  Because approve re-runs a tool, durable approval resume is restricted to a park
  on **exactly one** gated call (the common case — a lone `open_pr` / `git_commit`).
  A turn that made other tool calls alongside the gated one can't be safely
  re-driven (their results weren't persisted), so `decideApproval` refuses it and
  the run can be cancelled.

## How rehydration works

- **Boot recovery leaves every parked run alone.** `recoverInterruptedRuns` used to
  fail every parked run; now PAUSED and AWAITING_INPUT runs (all with a durable
  transcript) survive the restart. Only RUNNING (mid-execution, no clean
  checkpoint) is still failed.
- **The lifecycle gained `PAUSED → QUEUED` and `AWAITING_INPUT → QUEUED`** — the
  durable resume edges: a run goes back on the queue to be picked up.
- **The loop takes an optional `resume`** (a `LoopResume`: the prior transcript +
  counters, plus an optional pending approval verdict). When set, `run()` seeds its
  state from the checkpoint and continues the agentic loop — the same loop, one more
  turn — rather than starting from turn 0. Token and turn counts accumulate on top
  of the resumed baseline. If a pending approval is present, the loop resolves the
  gated call first (`applyPendingApproval`).
- **The native adapter loads the transcript** at the start of every execution: if
  one exists (a re-enqueued run), it passes it as `resume` — and, when the
  transcript is parked on a single gated call that has since been decided, attaches
  the verdict. A fresh run has none and starts clean.

## Honest limits

- **Multi-tool-call approval parks.** Durable approval resume covers a park on
  exactly one gated call (the common case). A turn that called other tools
  alongside the gated one can't be safely re-driven, so `decideApproval` refuses it
  after a restart (cancel to clear). In-process approve/reject is unaffected.
- **Conversation, not sandbox.** Rehydration restores the *conversation* (the
  transcript), not the run's **git worktree**. Work the agent **committed** to its
  run branch persists in the repo; **uncommitted** edits in the ephemeral worktree
  are lost — a rehydrated run gets a fresh worktree. (For approve, this is why the
  gated tool must operate on committed state — `open_pr` / `git_commit` do.)
  Persisting the sandbox is the last resume slice.

## Verified

- **Units** — the loop resumes from a prior transcript and continues (turn 1 → 2,
  tokens 70 → 80) and starts fresh with no resume; the approval-resume path runs the
  approved gated tool against the sandbox / injects the refusal on reject; the
  `PAUSED → QUEUED` and `AWAITING_INPUT → QUEUED` edges; `pendingParkCalls` +
  `appendClarificationAnswer` fold logic; `getResumableApproval`; boot recovery
  fails only RUNNING; `resumeRun` / `answerClarification` / `decideApproval` take
  the durable re-enqueue path when orphaned (with `decideApproval` refusing a
  multi-call park), the in-process path when live.
- **Live** — all three parks: an orphaned **PAUSED**, **clarification**, and
  **approval** run were each seeded (durable transcript, stale lease), the backend
  **restarted**, and each was **left parked** (the old reaper would have failed
  them). The human action then re-enqueued each (`→ QUEUED`, lease cleared) — the
  clarification answer visibly folded into the transcript, the approval flipped to
  APPROVED — and the worker pool, a separate process, reclaimed and completed each.
  *(The native loop's continue-from-transcript + run-the-approved-tool is
  unit-proven, since it needs a live model.)*

## Next

- **Sandbox persistence** — carry the git worktree (uncommitted edits) across a
  restart, closing the last resume gap. All park types now resume the
  *conversation*; this would resume the *filesystem* too.
