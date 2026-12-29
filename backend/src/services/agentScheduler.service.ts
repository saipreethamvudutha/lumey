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
 * drains it. Only agents a person made autonomous are considered, and each card gets a
 * small number of tries. Idempotent: safe to sweep on an interval.
 */
import { TaskStatus, RunStatus, UserType } from '@prisma/client';
import prisma from '../config/database';
import { logger } from '../lib/logger';
import { evaluateAgentReadiness } from '../lib/taskReadiness';
import { resolveEffectivePolicy } from './agentPolicy.service';
import { dailyTokensLeft } from './dailyTokens';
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

/** Tries an agent gets at one card by itself before a person has to step in. */
export const MAX_AUTONOMOUS_TRIES = 2;

/**
 * Without this, a card whose run fails would be started again at every sweep, for ever.
 * A person starting a run or moving the card resets the count; a run someone cancelled stays cancelled.
 */
export function triedEnough(runs: readonly { status: RunStatus; requestedById: string | null; createdAt: Date }[], touched?: Date): boolean {
  let tries = 0;
  for (const r of runs) {
    if (touched && r.createdAt < touched) break;
    if (r.status === RunStatus.CANCELLED) return true;
    if (r.requestedById) break;
    if (++tries >= MAX_AUTONOMOUS_TRIES) return true;
  }
  return false;
}

/**
 * The tasks the scheduler would start a run for right now, newest-priority first,
 * capped at `limit`. Pure read — no side effects.
 */
export async function findDispatchableTasks(limit: number): Promise<DispatchableTask[]> {
  const dispatchable: DispatchableTask[] = [];
  const room = new Map<string, boolean>();
  // Cards that are not ready must not hide the ready ones behind them, so read on until enough are found.
  for (let page = 0; page < MAX_PAGES && dispatchable.length < limit; page += 1) {
    const candidates = await candidatesPage(page);
    for (const t of candidates) {
      if (dispatchable.length >= limit) break;
      if (!t.assigneeId) continue; // narrowed by the query, but keep TS + logic honest
      if (!t.linksTo.every((l) => l.fromTask.status === TaskStatus.DONE)) continue;
      if (!evaluateAgentReadiness(t).ready) continue; // Definition of Ready
      if (triedEnough(t.agentRuns, t.statusHistory[0]?.changedAt)) continue;
      if (!room.has(t.assigneeId)) room.set(t.assigneeId, await hasRoom(t.assigneeId));
      if (!room.get(t.assigneeId)) continue;
      dispatchable.push({ taskId: t.id, agentId: t.assigneeId, taskNumber: t.taskNumber, title: t.title });
      // With a daily limit an agent takes one card at a time, so the limit can count what it used.
      if (t.assignee?.agentPolicy?.maxDailyTokens != null) room.set(t.assigneeId, false);
    }
    if (candidates.length < PAGE) break;
  }
  return dispatchable;
}

const PAGE = 100;
const MAX_PAGES = 20;

/** Under its daily limit, and, when it has one, not already busy with work it started itself. */
async function hasRoom(agentId: string): Promise<boolean> {
  const { maxDailyTokens } = await resolveEffectivePolicy(agentId);
  if (maxDailyTokens === null) return true;
  if (await prisma.agentRun.count({ where: { agentId, autonomous: true, status: { notIn: TERMINAL_RUN_STATUSES.concat(RunStatus.AWAITING_REVIEW) } } })) return false;
  return (await dailyTokensLeft(agentId, maxDailyTokens)) > 0;
}

function candidatesPage(page: number) {
  return prisma.task.findMany({
    where: {
      status: { in: ACTIONABLE_STATUSES },
      isBlocked: false,
      // Directly assigned to an active, live agent user (pool auto-claim is a
      // later slice — the pull picker still serves pools).
      // A person must have allowed this agent to start work by itself.
      assignee: { is: { userType: UserType.AGENT, agentActive: true, isActive: true, agentPolicy: { is: { autonomous: true, enabled: true } } } },
      // A team already has it.
      missions: { none: { status: { notIn: ['COMPLETED', 'CANCELLED'] } } },
      // No non-terminal run already exists for this task.
      agentRuns: { none: { status: { notIn: TERMINAL_RUN_STATUSES } } },
    },
    select: {
      id: true,
      taskNumber: true,
      title: true,
      assigneeId: true,
      assignee: { select: { agentPolicy: { select: { maxDailyTokens: true } } } },
      acceptanceCriteria: true,
      agentRuns: { select: { status: true, requestedById: true, createdAt: true }, orderBy: { createdAt: 'desc' }, take: 20 },
      statusHistory: { where: { actorType: UserType.HUMAN }, select: { changedAt: true }, orderBy: { changedAt: 'desc' }, take: 1 },
      // Incoming BLOCKS: this task is the toTask; every source must be DONE.
      linksTo: {
        where: { type: 'BLOCKS' },
        select: { fromTask: { select: { status: true } } },
      },
    },
    // P0 is the most urgent and comes first in the enum.
    orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
    skip: page * PAGE,
    take: PAGE,
  });
}

/**
 * Dispatch a run for each currently-dispatchable task (up to `limit`). Each
 * dispatch is independent: a `startRun` that a governance gate rejects (e.g. the
 * agent is disabled by policy, or it just got a run from another sweep) is caught
 * and counted as skipped, never failing the whole sweep. Returns the tally.
 */
export async function dispatchDueTasks(limit: number): Promise<{ dispatched: number; skipped: number }> {
  return prisma.$transaction(async (tx) => {
    const [{ mine }] = await tx.$queryRaw<{ mine: boolean }[]>`SELECT pg_try_advisory_xact_lock(${SWEEP_LOCK}::bigint) AS mine`;
    return mine ? sweep(limit) : { dispatched: 0, skipped: 0 };
  }, { timeout: 60_000 });
}

/** One sweep at a time, across every server on this database. Otherwise two could start the same card. */
const SWEEP_LOCK = 7_309_114;

async function sweep(limit: number): Promise<{ dispatched: number; skipped: number }> {
  const tasks = await findDispatchableTasks(limit);
  let dispatched = 0;
  let skipped = 0;
  for (const t of tasks) {
    // A person may have started it since the list was made.
    if (await prisma.agentRun.count({ where: { taskId: t.taskId, status: { notIn: TERMINAL_RUN_STATUSES } } })) continue;
    try {
      await startRun({ taskId: t.taskId, agentId: t.agentId, autonomous: true });
      dispatched += 1;
    } catch (err) {
      skipped += 1;
      logger.debug({ err, taskId: t.taskId, agentId: t.agentId }, '[scheduler] skipped auto-dispatch');
    }
  }
  if (dispatched > 0) logger.info({ dispatched, skipped }, '[scheduler] auto-dispatched agent runs');
  return { dispatched, skipped };
}
