/**
 * Agent task scheduler — the autonomous half of the agentic board. The pull model
 * (`getNextTaskForAgent`) answers "what should *I* work on?" for an agent that
 * asks; this is the push: it watches the board and **auto-dispatches a run** for
 * every task that is ready and assigned to an agent, so work starts without a
 * human clicking "Run with agent".
 *
 * A task is *dispatchable* when all of these hold:
 *   - actionable status (BACKLOG / TODO / IN_PROGRESS) and not blocked;
 *   - assigned to an **active agent** (a named `AGENT` user, `agentActive`);
 *   - its blocking dependencies are all DONE;
 *   - it meets the **Definition of Ready** (≥1 checkable acceptance criterion —
 *     the same gate the pull picker uses, so both agree on "ready");
 *   - it has **no run already in flight** (no non-terminal `AgentRun`), so we
 *     never double-dispatch or step on a paused/awaiting run.
 *
 * Dispatch itself goes through `startRun`, which enforces governance (agent-type,
 * the policy kill-switch) and enqueues onto the durable queue — the worker pool
 * drains it. Opt-in and idempotent: safe to sweep on an interval.
 */
import { TaskStatus, RunStatus, UserType } from '@prisma/client';
import prisma from '../config/database';
import { logger } from '../lib/logger';
import { evaluateAgentReadiness } from '../lib/taskReadiness';
import { startRun } from '../modules/agent-runtime/runOrchestrator';

/** Board columns an agent may pick work from (mirrors the pull picker). */
const ACTIONABLE_STATUSES: TaskStatus[] = [TaskStatus.BACKLOG, TaskStatus.TODO, TaskStatus.IN_PROGRESS];
/** A task with a run in any of these is "in flight" — don't dispatch another. */
const TERMINAL_RUN_STATUSES: RunStatus[] = [RunStatus.SUCCEEDED, RunStatus.FAILED, RunStatus.CANCELLED];

export interface DispatchableTask {
  readonly taskId: string;
  readonly agentId: string;
  readonly taskNumber: number;
  readonly title: string;
}

/**
 * The tasks the scheduler would start a run for right now, newest-priority first,
 * capped at `limit`. Pure read — no side effects.
 */
export async function findDispatchableTasks(limit: number): Promise<DispatchableTask[]> {
  const candidates = await prisma.task.findMany({
    where: {
      status: { in: ACTIONABLE_STATUSES },
      isBlocked: false,
      // Directly assigned to an active, live agent user (pool auto-claim is a
      // later slice — the pull picker still serves pools).
      assignee: { is: { userType: UserType.AGENT, agentActive: true, isActive: true } },
      // No non-terminal run already exists for this task.
      agentRuns: { none: { status: { notIn: TERMINAL_RUN_STATUSES } } },
    },
    select: {
      id: true,
      taskNumber: true,
      title: true,
      assigneeId: true,
      acceptanceCriteria: true,
      // Incoming BLOCKS: this task is the toTask; every source must be DONE.
      linksTo: {
        where: { type: 'BLOCKS' },
        select: { fromTask: { select: { status: true } } },
      },
    },
    orderBy: [{ priority: 'desc' }, { createdAt: 'asc' }],
    // Over-fetch a little; the in-memory readiness filter trims to `limit`.
    take: Math.max(limit * 4, limit),
  });

  const dispatchable: DispatchableTask[] = [];
  for (const t of candidates) {
    if (dispatchable.length >= limit) break;
    if (!t.assigneeId) continue; // narrowed by the query, but keep TS + logic honest
    const depsSatisfied = t.linksTo.every((l) => l.fromTask.status === TaskStatus.DONE);
    if (!depsSatisfied) continue;
    if (!evaluateAgentReadiness(t).ready) continue; // Definition of Ready
    dispatchable.push({ taskId: t.id, agentId: t.assigneeId, taskNumber: t.taskNumber, title: t.title });
  }
  return dispatchable;
}

/**
 * Dispatch a run for each currently-dispatchable task (up to `limit`). Each
 * dispatch is independent: a `startRun` that a governance gate rejects (e.g. the
 * agent is disabled by policy, or it just got a run from another sweep) is caught
 * and counted as skipped, never failing the whole sweep. Returns the tally.
 */
export async function dispatchDueTasks(limit: number): Promise<{ dispatched: number; skipped: number }> {
  const tasks = await findDispatchableTasks(limit);
  let dispatched = 0;
  let skipped = 0;
  for (const t of tasks) {
    try {
      await startRun({ taskId: t.taskId, agentId: t.agentId });
      dispatched += 1;
    } catch (err) {
      skipped += 1;
      logger.debug({ err, taskId: t.taskId, agentId: t.agentId }, '[scheduler] skipped auto-dispatch');
    }
  }
  if (dispatched > 0) logger.info({ dispatched, skipped }, '[scheduler] auto-dispatched agent runs');
  return { dispatched, skipped };
}
