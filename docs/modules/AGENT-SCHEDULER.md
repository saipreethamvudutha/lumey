# Agent Task Scheduler

**What it is:** the autonomous half of the agentic board. Lumey already had a
*pull* model — an agent asks `GET /agents/me/next-task` for its next task. The
scheduler is the *push*: it watches the board and **auto-dispatches a run** for
every task that is ready and assigned to an agent, so work starts without a human
clicking **Run with agent**. Assign a ready task to an agent → a run begins on its
own.

**Opt-in, agent by agent.** The sweep runs, but it only considers agents a super
admin has allowed to start work by themselves ("May start work by itself"), and
none are at first. `LUMEY_SCHEDULER_ENABLED=false` turns the sweep off for the
whole server.

**Bounded.** An agent gets two tries at a card. After that it waits until a person
starts a run or moves the card. A run someone cancelled is not started again, and an
agent over its daily token limit starts nothing new.

---

## What counts as dispatchable

A task is dispatched only when **all** of these hold (the same readiness gate the
pull picker uses, so the two never disagree):

| Condition | Why |
| --- | --- |
| Status ∈ {BACKLOG, TODO, IN_PROGRESS} and **not blocked** | It's live board work. |
| Assigned to an **active agent** (a named `AGENT` user, `agentActive`) | Someone is accountable; pool auto-claim is a later slice. |
| All **blocking dependencies are DONE** | Don't start work that can't succeed. |
| Meets the **Definition of Ready** (≥1 checkable acceptance criterion) | No poison tasks with no definition of done. |
| **No run already in flight** (no non-terminal `AgentRun`) | Never double-dispatch or step on a paused/awaiting run. |

Dispatch itself goes through `startRun`, so **governance still applies** — the
agent-type check and the policy kill-switch. A rejected dispatch (disabled agent,
or a race) is caught and counted as *skipped*, never failing the sweep. The run is
enqueued onto the [durable queue](DURABLE-QUEUE.md); the worker pool executes it.

## How it runs

`AgentScheduler` is a single periodic sweep (`dispatchDueTasks(batchSize)` every
`intervalMs`). One sweep at a time — a slow sweep never overlaps itself — and a
transient DB error is logged, not fatal. Started at boot when enabled, stopped
first on graceful shutdown.

| Var | Default | Meaning |
| --- | --- | --- |
| `LUMEY_SCHEDULER_ENABLED` | `true` | `false` turns autonomous dispatch off for the whole server. |
| `LUMEY_SCHEDULER_INTERVAL_MS` | `15000` | How often to sweep the board. |
| `LUMEY_SCHEDULER_BATCH` | `5` | Max runs dispatched per sweep (backpressure). |

## Idempotency & scale

The **no-in-flight-run** filter keeps a single sweeper idempotent: once a task has
a non-terminal run it drops out of the candidate set, so it's dispatched exactly
once until that run reaches a terminal state. **Single-instance assumption** — run
one scheduler per deployment; multi-instance coordination (an advisory lock, or a
unique active-run constraint) is a later hardening.

## Testing

- **Service** — the query scopes to actionable + unblocked + active-agent-assigned
  + no-in-flight-run; the in-memory filter drops not-ready (no acceptance criteria)
  and dependency-unsatisfied tasks and caps at the batch size; `dispatchDueTasks`
  starts a run per task and counts a rejected dispatch (e.g. the kill-switch) as
  skipped.
- **Runner** — sweeps on the interval with the configured batch size, survives a
  failed sweep, stops cleanly, and `start` is idempotent.

## Verified live

With the sweep on, a task was assigned to an agent with an
acceptance criterion and no runs. Within one sweep the log showed
`[scheduler] auto-dispatched agent runs` and a run appeared for the task
(`attempts=1` — the worker pool had already claimed it) and completed — **no human
dispatch**. A second sweep did **not** create a duplicate (the in-flight-run filter
held), confirming idempotency.
