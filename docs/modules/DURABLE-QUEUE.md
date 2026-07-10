# Durable Run Queue

**What it is:** the job queue that decouples *submitting* a run from *executing*
it. Starting a run no longer fires the agent loop inline on the request thread —
it persists a **QUEUED** row and returns. A background **worker pool** drains the
queue: each worker claims a run under a lease, executes it, and releases it.

> **Scheduling & fairness** — which QUEUED run a free worker claims next (org +
> per-project caps, least-loaded-first anti-starvation ordering) — is documented
> in [CONCURRENCY.md](CONCURRENCY.md). This page covers the lease/durability
> protocol underneath it.

**Why it matters:** two properties that a demo doesn't need but a production fleet
does.

- **Restart-durability** — a submitted run lives in the database, not in the
  request that created it. Kill the process and a QUEUED run is still there; a
  worker picks it up after reboot instead of the work vanishing with the socket.
- **Backpressure** — at most *N* runs execute at once (one per worker), no matter
  how many are submitted in a burst. The rest wait in the queue rather than
  stampeding the box with unbounded concurrent agent loops.

---

## The lease protocol

All queue state lives on `AgentRun` — no side table. Four columns carry it:
`claimedBy`, `claimedAt`, `leaseExpiresAt`, `attempts`.

| Step | What happens |
| --- | --- |
| **claim** | A worker atomically takes the oldest eligible QUEUED run under a bounded lease and bumps `attempts`. Eligible = QUEUED **and** (no lease **or** lease expired). |
| **renew** | While executing, the worker extends *its own* lease at half the lease interval (a heartbeat) — a long run is never mistaken for a dead one. |
| **release** | When the run leaves the worker (terminal, or parked awaiting a human), the lease is cleared. |
| **recover** | At boot, runs a dead process abandoned are made honest (see below). |

The claim is concurrency-safe across workers **and** processes via Postgres
row-level locking:

```sql
SELECT "id" FROM "agent_runs"
WHERE "status" = 'QUEUED'
  AND ("leaseExpiresAt" IS NULL OR "leaseExpiresAt" < now)
  -- …plus org/project cap fences and least-loaded-first ordering (CONCURRENCY.md)
ORDER BY "createdAt" ASC   -- simplified; the live query orders by fair-share first
LIMIT 1
FOR UPDATE SKIP LOCKED   -- a row another worker is claiming is skipped, not waited on
```

The `WHERE`/`ORDER BY` above is the durability core, trimmed for clarity. The
live claim also skips runs whose org or project is at its concurrency cap and
orders least-loaded-project-first — the fairness half, documented in
[CONCURRENCY.md](CONCURRENCY.md).

`SKIP LOCKED` is the crux: two workers scanning at once take *different* rows
instead of serializing on the same one, so the pool scales without a coordinator.
The claim doesn't change `status` — the run stays QUEUED (now leased, so hidden
from other workers) until the adapter itself transitions it to RUNNING. The
`(status, leaseExpiresAt)` index serves the scan.

## Boot recovery

`recoverInterruptedRuns()` runs once at startup, before the pool starts:

- **QUEUED survivors** — any *expired* orphaned lease is cleared and the run is
  left for a worker to drain (a *live* lease means another replica just claimed
  it, so it's left alone). **This is the durability win: a submitted run survives
  the restart and still executes.** A QUEUED run that keeps crash-looping the
  claim/setup phase (`attempts ≥ 5`) is dead-lettered rather than re-claimed forever.
- **Parked by a human** (PAUSED / AWAITING_INPUT) — these **survive** and resume.
  Each carries a [durable transcript](RUN-TRANSCRIPT.md) and a git-ref
  [worktree snapshot](RUN-RESUME.md), so a human resume/answer/approval re-enqueues
  it (`→ QUEUED`) and a worker rehydrates the loop — conversation *and* workspace,
  committed *and* uncommitted, intact. The one exception failed here is an
  **AWAITING_INPUT run with no pending question/approval** — an invisible dead end
  (the park crashed mid-write), failed honestly so it isn't stuck forever.
- **Interrupted mid-execution** (RUNNING with an expired/absent lease) — a live
  loop with no clean checkpoint, so it's failed and its open human questions
  cancelled. A RUNNING run with a *live* lease is healthy on another replica and
  left alone. The trace never lies about a run that can't continue.

> **Now durable (was a known limit):** every human park — PAUSED, clarification,
> **and** approval — resumes after a restart, and the **git worktree** is restored
> with committed *and* uncommitted edits. The full mechanism and its one residual
> bound (a multi-tool-call approval park) are in
> [Resuming a Parked Run](RUN-RESUME.md).

## Configuration

Tunable via env, with production-safe defaults:

| Var | Default | Meaning |
| --- | --- | --- |
| `LUMEY_RUN_WORKERS` | `2` | Max runs executing at once (pool size). |
| `LUMEY_RUN_LEASE_MS` | `60000` | Lease duration; renewed at half this while a run runs. |
| `LUMEY_RUN_POLL_MS` | `1000` | How long a worker sleeps when the queue is empty. |

## Graceful shutdown

On `SIGTERM`/`SIGINT` the pool stops claiming new work and lets in-flight runs
drain, bounded to 5s so a long run can't block a deploy. Anything still executing
when the process exits is recovered (failed) on the next boot — no lie left behind.

## Where it lives

- `runQueue.service.ts` — the claim/renew/release/recover protocol (the storage half).
- `runWorker.ts` — the `RunWorkerPool` that drains the queue (the execution half).
- `runOrchestrator.ts` — `startRun` now *enqueues only*.
- `runExecutor.ts` — `dispatchRun` (error-isolated execution) is unchanged; the
  pool decides *when* it runs.
- Migration `20260703120000_add_run_queue_lease`.

## Testing

Unit-covered end to end: the claim (returns null on empty queue; on a pick, takes
the lease + bumps `attempts` + returns task context — all under one transaction),
lease renewal (extends only while this worker still holds it; false once stolen),
release (scoped to the holder), and recovery (fails the unresumable states + their
questions, only un-leases QUEUED). The worker pool: dispatches to the claimed run's
adapter and releases the lease in a `finally` (even when dispatch throws), fails a
run whose adapter is unknown, drains a queued run then idles, stops claiming on
`stop()`, and runs at most `concurrency` loops.

## Verified live (cross-process hand-off)

The clearest proof is two processes: a **separate** client enqueues a run
(`startRun` → QUEUED), and the backend's worker pool — a different process
entirely — claims and executes it. Polling the run's status + lease shows the
hand-off:

```
[20:54:58.549] enqueue → startRun (reference adapter)
[20:54:58.648] startRun returned run 225de44c status=QUEUED (submission only — NOT executed here)
[20:54:58.649] status=QUEUED         claimedBy=—        attempts=0  lease=—
[20:54:59.255] status=AWAITING_REVIEW claimedBy=—        attempts=1  lease=—
```

The submitting process only ever saw QUEUED. ~600ms later the backend worker had
claimed it (`attempts=1`) and driven it to `AWAITING_REVIEW`, then released the
lease — exactly the decoupling the queue exists to provide. The run then appears
in the [Fleet dashboard](FLEET.md) like any other.
