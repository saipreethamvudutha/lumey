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
 *   - **recover** — at boot and on a timer, runs a dead process abandoned are
 *     picked up: RUNNING runs whose lease has EXPIRED go back on the queue and
 *     continue from their saved transcript (or fail, if there is none) — a live
 *     lease means another replica owns the run, so it is left alone. PAUSED and
 *     AWAITING_INPUT survive (durable transcript; a human action re-enqueues
 *     them); QUEUED runs have any *expired* lease cleared and are left for a
 *     worker to pick up. **That last part is the durability win: a submitted
 *     run survives a restart and still executes.**
 */
import { Prisma, RunStatus } from '@prisma/client';
import { withSpan } from '../../observability/tracing';
import prisma from '../../config/database';
import { logger } from '../../lib/logger';
import { isTerminal } from '../../lib/runLifecycle';
import { transitionRun } from '../../services/agentRun.service';
import { closeInterruptedTranscript } from '../../services/runTranscript.service';
import { cancelOpenClarificationsForRun } from '../../services/runClarification.service';
import { cancelOpenApprovalsForRun } from '../../services/runApproval.service';

/** Everything a worker needs to turn a claimed row into a `RunContext`. */
export interface ClaimedRun {
  readonly runId: string;
  readonly taskId: string;
  readonly agentId: string;
  readonly adapterId: string;
  readonly attempts: number;
  readonly autonomyMode: import('@prisma/client').AutonomyMode;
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

  // Observability (PR3): the claim is a span (worker id as an attribute) so a
  // trace shows who picked the run up and how the handoff went.
  return withSpan('run.claim', { 'lumey.worker_id': workerId }, () => prisma.$transaction(async (tx) => {
    // Pick + lock a single eligible row. SKIP LOCKED makes concurrent claims
    // disjoint instead of serialized. Scheduling policy (deterministic; see
    // docs/modules/CONCURRENCY.md):
    //   1. **Caps are hard filters.** A run is ineligible this pass if its ORG
    //      is at `organizations.maxConcurrentRuns`, or its PROJECT is at
    //      `projects.maxConcurrentRuns`. "Live" = RUNNING, or QUEUED under a
    //      current lease (already picked, mid-setup). Capped work simply isn't
    //      claimed until a live run of that org/project finishes.
    //   2. **Fair-share ordering.** Among eligible runs, pick from the
    //      *least-loaded project first* (fewest live runs), so a project that
    //      floods the queue can't starve a quieter one — as slots free up they
    //      alternate toward balance. Priority DESC then FIFO break ties within
    //      the same load level. `live_by_project` is computed once per claim, so
    //      the decision is a pure function of the current table state.
    const rows = await tx.$queryRaw<{ id: string; organizationId: string; projectId: string | null }[]>(Prisma.sql`
      WITH live_by_project AS (
        SELECT "projectId", COUNT(*)::int AS live
        FROM "agent_runs"
        WHERE "projectId" IS NOT NULL
          AND (
            "status" = 'RUNNING'::"RunStatus"
            OR ("status" = ${RunStatus.QUEUED}::"RunStatus" AND "leaseExpiresAt" >= ${now})
          )
        GROUP BY "projectId"
      )
      SELECT r."id", r."organizationId", r."projectId" FROM "agent_runs" r
      JOIN "organizations" o ON o."id" = r."organizationId"
      LEFT JOIN "projects" p ON p."id" = r."projectId"
      LEFT JOIN live_by_project lp ON lp."projectId" = r."projectId"
      WHERE r."status" = ${RunStatus.QUEUED}::"RunStatus"
        AND (r."leaseExpiresAt" IS NULL OR r."leaseExpiresAt" < ${now})
        AND (
          o."maxConcurrentRuns" IS NULL
          OR (
            SELECT COUNT(*) FROM "agent_runs" live
            WHERE live."organizationId" = r."organizationId"
              AND (
                live."status" = 'RUNNING'::"RunStatus"
                OR (live."status" = ${RunStatus.QUEUED}::"RunStatus" AND live."leaseExpiresAt" >= ${now})
              )
          ) < o."maxConcurrentRuns"
        )
        AND (
          p."maxConcurrentRuns" IS NULL
          OR COALESCE(lp.live, 0) < p."maxConcurrentRuns"
        )
      ORDER BY COALESCE(lp.live, 0) ASC, r."priority" DESC, r."createdAt" ASC
      LIMIT 1
      FOR UPDATE OF r SKIP LOCKED
    `);
    const picked = rows[0];
    if (!picked) return null;

    /*
     * Caps are NOT enforced by the filter above under concurrency.
     *
     * `SKIP LOCKED` makes workers pick DIFFERENT rows, which is exactly what we
     * want for throughput — but it means they never contend, so nothing
     * serialises the live-count. Under READ COMMITTED every transaction in a
     * burst reads the same pre-burst count, all pass the cap filter, and all
     * commit. Measured: an org capped at 2 claimed 8 runs from 8 simultaneous
     * workers (`concurrencyRaces.real.test.ts`).
     *
     * The lock is taken on the ORG rather than globally, so claims for
     * different orgs still proceed in parallel — the cap is per-org, so that is
     * exactly the scope that needs serialising. It is transaction-scoped and
     * released on commit or rollback.
     *
     * Re-counting AFTER acquiring the lock is the part that matters: the second
     * worker blocks until the first commits, then sees the first's claim.
     */
    await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${picked.organizationId}))`);

    const [caps] = await tx.$queryRaw<{ overCap: boolean }[]>(Prisma.sql`
      SELECT (
        (o."maxConcurrentRuns" IS NOT NULL AND (
          SELECT COUNT(*) FROM "agent_runs" live
          WHERE live."organizationId" = ${picked.organizationId}
            AND (
              live."status" = 'RUNNING'::"RunStatus"
              OR (live."status" = ${RunStatus.QUEUED}::"RunStatus" AND live."leaseExpiresAt" >= ${now})
            )
        ) >= o."maxConcurrentRuns")
        OR
        (p."maxConcurrentRuns" IS NOT NULL AND (
          SELECT COUNT(*) FROM "agent_runs" live
          WHERE live."projectId" = ${picked.projectId}
            AND (
              live."status" = 'RUNNING'::"RunStatus"
              OR (live."status" = ${RunStatus.QUEUED}::"RunStatus" AND live."leaseExpiresAt" >= ${now})
            )
        ) >= p."maxConcurrentRuns")
      ) AS "overCap"
      FROM "organizations" o
      LEFT JOIN "projects" p ON p."id" = ${picked.projectId}
      WHERE o."id" = ${picked.organizationId}
    `);
    // Yield this pass rather than hunting for another row: the worker polls
    // again shortly, and a capped org should not spin the scan.
    if (caps?.overCap) return null;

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
        autonomyMode: true,
        task: { select: { title: true, description: true, acceptanceCriteria: true } },
      },
    });

    return {
      runId: run.id,
      taskId: run.taskId,
      agentId: run.agentId,
      adapterId: run.adapterId,
      attempts: run.attempts,
      autonomyMode: run.autonomyMode,
      task: {
        title: run.task.title,
        description: run.task.description,
        acceptanceCriteria: run.task.acceptanceCriteria,
      },
    };
  }));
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
 * Why a worker should stop a run it holds, or null to carry on. Checked on every
 * heartbeat, so it works across servers and however the change was made: a cancel
 * on another replica, the policy kill switch, or the account being deactivated.
 */
export async function runStopReason(runId: string): Promise<'ended' | 'agent-disabled' | null> {
  const run = await prisma.agentRun.findUnique({
    where: { id: runId },
    select: {
      status: true,
      agent: { select: { isActive: true, agentActive: true, agentPolicy: { select: { enabled: true } } } },
    },
  });
  if (!run || isTerminal(run.status)) return 'ended';
  const { agent } = run;
  if (!agent.isActive || !agent.agentActive || agent.agentPolicy?.enabled === false) return 'agent-disabled';
  return null;
}

/**
 * Put a run this process is walking away from back on the queue. The caller still
 * holds the lease, so nobody can claim it until {@link releaseRun}. Only a RUNNING
 * run moves: a QUEUED one is already there, and a parked one waits for its human.
 */
export async function requeueInterruptedRun(runId: string): Promise<void> {
  const run = await prisma.agentRun.findUnique({ where: { id: runId }, select: { status: true } });
  if (run?.status !== RunStatus.RUNNING) return;
  await closeInterruptedTranscript(runId);
  await transitionRun(runId, RunStatus.QUEUED, { summary: 'Server shutting down — re-queued to continue from its saved transcript.' });
  // A planned restart is not the run's fault, so it does not count towards the
  // crash-loop limit.
  await prisma.agentRun.update({ where: { id: runId }, data: { attempts: 0 } });
}

/**
 * Recovery — pick up runs a dead process abandoned. Runs at boot and then on a
 * timer, so a surviving replica takes over without waiting for a restart. What survives:
 *   - **PAUSED** — a human resume re-enqueues it (durable transcript).
 *   - **AWAITING_INPUT** with a PENDING question/approval — the human action
 *     re-enqueues it. One with NO pending row is an invisible dead end (the
 *     park or an answer crashed mid-way) and is failed honestly.
 *   - **QUEUED** — an *expired* lease is dropped so a worker re-claims it; a
 *     live lease belongs to another replica. A run that keeps crash-looping
 *     the claim/setup phase (attempts >= MAX_RUN_ATTEMPTS) is dead-lettered.
 *   - **RUNNING with an expired (or absent) lease** — its process died. It is
 *     re-queued to continue from its transcript; with no transcript, or after
 *     MAX_RUN_ATTEMPTS crashes, it is failed.
 * RUNNING with a live lease is healthy on another replica and left alone, and so
 * is anything else under a live lease. Returns the counts.
 */
/** A run that keeps crashing its worker is dead-lettered at this many claims. */
export const MAX_RUN_ATTEMPTS = 5;

export async function recoverInterruptedRuns(now: Date = new Date()): Promise<{ failed: number; requeued: number }> {
  const leaseFree = { OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lt: now } }] };

  // QUEUED survivors: drop only EXPIRED leases — a live lease means another
  // replica claimed the run moments ago and is setting it up; wiping that
  // lease would hand the same run to two workers.
  let { count: requeued } = await prisma.agentRun.updateMany({
    where: { status: RunStatus.QUEUED, NOT: { claimedBy: null }, leaseExpiresAt: { lt: now } },
    data: { claimedBy: null, claimedAt: null, leaseExpiresAt: null },
  });

  let failed = 0;

  // Dead-letter crash-loopers: a QUEUED run that keeps getting claimed and
  // never reaches RUNNING (e.g. its transcript rehydrate OOMs the process)
  // would otherwise be re-claimed forever.
  const crashLooping = await prisma.agentRun.findMany({
    where: { status: RunStatus.QUEUED, attempts: { gte: MAX_RUN_ATTEMPTS }, ...leaseFree },
    select: { id: true, attempts: true },
  });
  for (const run of crashLooping) {
    await transitionRun(run.id, RunStatus.FAILED, { error: `Run failed to start after ${run.attempts} attempts (crash loop) — see server logs.` }).catch(() => undefined);
    failed += 1;
  }

  // RUNNING runs: take only those whose lease has EXPIRED (their process is
  // gone). A RUNNING run with a live lease is healthy on another replica —
  // taking it out from under a heartbeating owner kills good work.
  const stale = await prisma.agentRun.findMany({
    where: {
      status: RunStatus.RUNNING,
      ...leaseFree,
    },
    select: { id: true, attempts: true },
  });
  for (const run of stale) {
    // Take the lease away first. If the owner is alive after all (a long database
    // stall), its next heartbeat fails and it stops, rather than two loops running.
    const { count } = await prisma.agentRun.updateMany({
      where: { id: run.id, status: RunStatus.RUNNING, ...leaseFree },
      data: { claimedBy: null, claimedAt: null, leaseExpiresAt: null },
    });
    if (count === 0) continue; // renewed or picked up since we looked
    try {
      if (run.attempts < MAX_RUN_ATTEMPTS && (await closeInterruptedTranscript(run.id))) {
        await transitionRun(run.id, RunStatus.QUEUED, { summary: 'Its server stopped — re-queued to continue from its saved transcript.' });
        requeued += 1;
        continue;
      }
    } catch (err) {
      logger.warn({ err, runId: run.id }, '[run-queue] could not re-queue an interrupted run; the next sweep retries');
      continue;
    }
    await transitionRun(run.id, RunStatus.FAILED, { error: 'Run interrupted by a server restart.' }).catch(() => undefined);
    await cancelOpenClarificationsForRun(run.id).catch(() => undefined);
    await cancelOpenApprovalsForRun(run.id).catch(() => undefined);
    failed += 1;
  }

  // Invisible dead ends: an AWAITING_INPUT run with no PENDING clarification
  // or approval has nothing in anyone's inbox and no way to ever re-enqueue
  // (the park crashed between the transition and the row creation, or an
  // answer crashed mid-way). Fail it honestly instead of leaving it stuck.
  const parked = await prisma.agentRun.findMany({
    // A live lease means the park may still be in progress: the status is written
    // just before the question is.
    where: { status: RunStatus.AWAITING_INPUT, ...leaseFree },
    select: { id: true },
  });
  for (const run of parked) {
    const [pendingClarification, pendingApproval] = await Promise.all([
      prisma.runClarificationRequest.findFirst({ where: { runId: run.id, status: 'PENDING' }, select: { id: true } }),
      prisma.runApprovalRequest.findFirst({ where: { runId: run.id, status: 'PENDING' }, select: { id: true } }),
    ]);
    if (pendingClarification || pendingApproval) continue; // a human can act on it — leave it
    await transitionRun(run.id, RunStatus.FAILED, { error: 'Run was awaiting input but no pending question/approval exists (interrupted park) — re-run the task.' }).catch(() => undefined);
    failed += 1;
  }

  if (failed > 0 || requeued > 0) {
    logger.warn({ failed, requeued }, '[run-queue] recovered interrupted runs');
  }
  return { failed, requeued };
}
