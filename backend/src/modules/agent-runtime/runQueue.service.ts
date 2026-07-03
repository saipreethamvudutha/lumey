/**
 * The durable run queue — the storage half of the job queue that replaces
 * in-process, request-time dispatch.
 *
 * A run's life used to be tied to the HTTP request that started it: `startRun`
 * fired `adapter.execute` inline, so a crash lost the work and a burst of starts
 * had no backpressure. Now `startRun` only persists a **QUEUED** run; a
 * background worker pool (see `runWorker.ts`) drains the queue. This module is
 * the concurrency-safe claim/lease protocol underneath that pool.
 *
 * The lease protocol (all state lives on `AgentRun`, no side table):
 *   - **claim** — a worker atomically takes the oldest eligible QUEUED run under
 *     a bounded lease (`FOR UPDATE SKIP LOCKED`, so N workers never collide and a
 *     locked row is skipped rather than waited on). `attempts` increments.
 *   - **renew** — while executing, the worker extends its own lease (heartbeat),
 *     so a long run is never mistaken for a dead one.
 *   - **release** — when the run leaves the worker (terminal, or parked awaiting a
 *     human), the lease is cleared.
 *   - **recover** — at boot, runs a previous process abandoned are made honest:
 *     in-memory-only states (RUNNING / PAUSED / AWAITING_INPUT — no transcript is
 *     persisted yet, so they can't resume) are failed and their open questions
 *     cancelled; QUEUED runs simply have any stale lease cleared and are left for
 *     a worker to pick up. **That last part is the durability win: a submitted
 *     run survives a restart and still executes.**
 */
import { ClarificationStatus, Prisma, RunStatus } from '@prisma/client';
import prisma from '../../config/database';
import { logger } from '../../lib/logger';
import { transitionRun } from '../../services/agentRun.service';
import { cancelOpenClarificationsForRun } from '../../services/runClarification.service';
import { cancelOpenApprovalsForRun } from '../../services/runApproval.service';

/** Everything a worker needs to turn a claimed row into a `RunContext`. */
export interface ClaimedRun {
  readonly runId: string;
  readonly taskId: string;
  readonly agentId: string;
  readonly adapterId: string;
  readonly attempts: number;
  readonly task: {
    readonly title: string;
    readonly description: string | null;
    readonly acceptanceCriteria: Prisma.JsonValue;
  };
}


/**
 * Atomically claim the oldest QUEUED run whose lease is free or expired, take a
 * fresh lease on it, and return the context to execute it — or null if the queue
 * is empty. Concurrency-safe across workers and processes via row-level
 * `FOR UPDATE SKIP LOCKED`: a row another worker is claiming is skipped, so this
 * never blocks and never hands the same run to two workers.
 *
 * Note we do *not* change `status` here — the run stays QUEUED (now leased) until
 * the adapter itself transitions it to RUNNING. The lease is what hides it from
 * other workers in the meantime; the `(status, leaseExpiresAt)` index serves the
 * scan.
 */
export async function claimNextRun(
  workerId: string,
  opts: { leaseMs: number; now?: Date },
): Promise<ClaimedRun | null> {
  const now = opts.now ?? new Date();
  const leaseExpiresAt = new Date(now.getTime() + opts.leaseMs);

  return prisma.$transaction(async (tx) => {
    // Pick + lock a single eligible row. SKIP LOCKED makes concurrent claims
    // disjoint instead of serialized.
    const rows = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT "id" FROM "agent_runs"
      WHERE "status" = ${RunStatus.QUEUED}::"RunStatus"
        AND ("leaseExpiresAt" IS NULL OR "leaseExpiresAt" < ${now})
      ORDER BY "createdAt" ASC
      LIMIT 1
      FOR UPDATE SKIP LOCKED
    `);
    const picked = rows[0];
    if (!picked) return null;

    const run = await tx.agentRun.update({
      where: { id: picked.id },
      data: {
        claimedBy: workerId,
        claimedAt: now,
        leaseExpiresAt,
        attempts: { increment: 1 },
      },
      select: {
        id: true,
        taskId: true,
        agentId: true,
        adapterId: true,
        attempts: true,
        task: { select: { title: true, description: true, acceptanceCriteria: true } },
      },
    });

    return {
      runId: run.id,
      taskId: run.taskId,
      agentId: run.agentId,
      adapterId: run.adapterId,
      attempts: run.attempts,
      task: {
        title: run.task.title,
        description: run.task.description,
        acceptanceCriteria: run.task.acceptanceCriteria,
      },
    };
  });
}

/**
 * Extend this worker's lease on a run it is executing (the heartbeat). Guarded by
 * `claimedBy` so a worker can only renew its *own* lease — if the run was already
 * reclaimed (this worker was presumed dead), the update matches nothing and we
 * return false, the caller's signal to stop. Returns whether the lease is still held.
 */
export async function renewLease(runId: string, workerId: string, leaseMs: number, now: Date = new Date()): Promise<boolean> {
  const { count } = await prisma.agentRun.updateMany({
    where: { id: runId, claimedBy: workerId },
    data: { leaseExpiresAt: new Date(now.getTime() + leaseMs) },
  });
  return count > 0;
}

/**
 * Clear the lease when a run leaves the worker (finished, or parked awaiting a
 * human). Scoped to this worker so we never wipe a lease another worker has since
 * taken. Idempotent.
 */
export async function releaseRun(runId: string, workerId: string): Promise<void> {
  await prisma.agentRun.updateMany({
    where: { id: runId, claimedBy: workerId },
    data: { claimedBy: null, claimedAt: null, leaseExpiresAt: null },
  });
}

/**
 * Boot recovery — make runs a dead process abandoned honest. What survives:
 *   - **PAUSED** — durable transcript; stays paused, a human resume re-enqueues it.
 *   - **AWAITING_INPUT on a clarification** (a PENDING clarification) — the human's
 *     answer folds into the transcript and re-enqueues it (durable resume).
 *   - **QUEUED** — just drop any orphaned lease so a worker re-claims it.
 * What's failed (we can't continue it): **RUNNING** (mid-execution, no clean
 * checkpoint) and **AWAITING_INPUT without a pending clarification** (an approval
 * park — resuming that means re-running a gated tool, which needs the live
 * sandbox: a later slice). Open questions on failed runs are cancelled. Call once
 * at startup, before the pool starts. Returns the counts.
 */
export async function recoverInterruptedRuns(): Promise<{ failed: number; requeued: number }> {
  // QUEUED survivors: just drop any orphaned lease — a worker will drain them.
  const { count: requeued } = await prisma.agentRun.updateMany({
    where: { status: RunStatus.QUEUED, NOT: { claimedBy: null } },
    data: { claimedBy: null, claimedAt: null, leaseExpiresAt: null },
  });

  const stale = await prisma.agentRun.findMany({
    where: {
      OR: [
        { status: RunStatus.RUNNING },
        // AWAITING_INPUT is resumable only as a clarification (a pending one);
        // without one it's an approval park we can't yet continue → fail it.
        { status: RunStatus.AWAITING_INPUT, clarifications: { none: { status: ClarificationStatus.PENDING } } },
      ],
    },
    select: { id: true },
  });
  let failed = 0;
  for (const run of stale) {
    await transitionRun(run.id, RunStatus.FAILED, { error: 'Run interrupted by a server restart.' }).catch(() => undefined);
    await cancelOpenClarificationsForRun(run.id).catch(() => undefined);
    await cancelOpenApprovalsForRun(run.id).catch(() => undefined);
    failed += 1;
  }

  if (failed > 0 || requeued > 0) {
    logger.warn({ failed, requeued }, '[run-queue] recovered interrupted runs at startup');
  }
  return { failed, requeued };
}
